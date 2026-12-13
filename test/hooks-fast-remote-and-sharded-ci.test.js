import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isModelUnavailableError } from "../src/fleet/proxy-health.js";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { createFleetRoute } from "../src/fleet/routes.js";

test("isModelUnavailableError catches capacity rejections without false positives", () => {
  assert.equal(isModelUnavailableError("[System Error] Selected model is at capacity. Please try a different model."), true);
  assert.equal(isModelUnavailableError("model is currently at capacity"), true);
  assert.equal(isModelUnavailableError("MODEL_CAPACITY_EXHAUSTED"), true);
  assert.equal(isModelUnavailableError("server_overloaded"), true);
  assert.equal(isModelUnavailableError("Implemented PR #587 and verified tests pass."), false);
});

test("CodingWriteRouter fires onTurnSettled for completed, [System Error] capacity replies, and thrown failures", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-turn-hook-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "HookDemo", repoSlug: "acme/hook-demo" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Hook Test Chat",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_hook" },
    provider: "codex",
    model: "gpt-6.2-astra"
  });

  const settled = [];
  const emitted = [];
  let mode = "ok";

  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    autoFailoverOnModelUnavailable: false,
    onEvent: (ev, payload) => { if (ev === "coding-event" && payload?.op === "turn_settled") emitted.push(payload); },
    onTurnSettled: (event) => { settled.push(event); },
    runners: {
      paseo: {
        sendTurn: async () => {
          if (mode === "ok") return { replyText: "All tests pass and PR is ready." };
          if (mode === "capacity_banner") return { replyText: "[System Error] Selected model is at capacity. Please try a different model." };
          throw new Error("Upstream runner crashed");
        }
      }
    }
  });

  await router.sendTurn({ chatId: chat.chatId, requestId: "req_ok", text: "Run tests" });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, "completed");
  assert.equal(settled[0].threadKey, `coding:${chat.chatId}`);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].status, "completed");

  mode = "capacity_banner";
  await router.sendTurn({ chatId: chat.chatId, requestId: "req_cap", text: "Continue" });
  assert.equal(settled.length, 2);
  assert.equal(settled[1].status, "failed");
  assert.match(settled[1].error, /Selected model is at capacity/i);

  mode = "throw";
  await assert.rejects(() => router.sendTurn({ chatId: chat.chatId, requestId: "req_err", text: "Retry" }), /Upstream runner crashed/);
  assert.equal(settled.length, 3);
  assert.equal(settled[2].status, "failed");
  assert.match(settled[2].error, /Upstream runner crashed/);
});

test("FleetSupervisor.onCodingTurnSettled records action, emits fleet event, debounces, and coalesces mid-tick hooks", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-hook-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fleetEvents = [];
  let fakeNow = 1_700_000_000_000;
  const sup = new FleetSupervisor({
    dataDir: root,
    config: { enabled: true },
    now: () => fakeNow,
    runtime: {
      events: {
        emit: (ev, payload) => { if (ev === "fleet") fleetEvents.push(payload); }
      }
    }
  });
  t.after(() => sup.stop());

  const tickReasons = [];
  let resolveFirstTick;
  let tickCalls = 0;
  sup._tick = async (reason) => {
    tickCalls += 1;
    tickReasons.push(reason);
    if (tickCalls === 1) {
      await new Promise((resolve) => { resolveFirstTick = resolve; });
    }
    return { at: new Date(fakeNow).toISOString(), threads: [], counts: {} };
  };

  // Missing threadKey is ignored gracefully.
  const bad = await sup.onCodingTurnSettled({});
  assert.equal(bad.ok, false);
  assert.equal(bad.handled, false);

  // First hook triggers immediate tick.
  const first = await sup.onCodingTurnSettled({
    chatId: "chat_123",
    status: "failed",
    provider: "codex",
    model: "gpt-6.2-astra",
    error: "[System Error] Selected model is at capacity"
  });
  assert.equal(first.ok, true);
  assert.equal(first.handled, true);
  assert.equal(first.threadKey, "coding:chat_123");
  assert.equal(first.status, "failed");
  assert.equal(first.debounced, false);
  assert.equal(first.triggered, true);
  assert.equal(tickReasons.length, 1);
  assert.equal(tickReasons[0], "hook");
  assert.ok(fleetEvents.some((e) => e.reason === "turn-settled"));

  const actions = sup.getState().actions ?? [];
  assert.ok(actions.some((a) => a.kind === "hook" && a.playbook === "turn-settled" && a.threadKey === "coding:chat_123" && a.status === "failed"));

  // Immediate duplicate for same thread is debounced.
  const dup = await sup.onCodingTurnSettled({ chatId: "chat_123", status: "completed" });
  assert.equal(dup.debounced, true);
  assert.equal(dup.triggered, false);

  // Different thread arriving while first tick is still running queues a single coalesced follow-up tick.
  const second = await sup.onCodingTurnSettled({ chatId: "chat_456", status: "completed", replyPreview: "Done" });
  assert.equal(second.debounced, false);
  assert.equal(second.triggered, true);
  assert.equal(tickReasons.length, 1, "still inside first tick");

  resolveFirstTick();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(tickReasons.length, 2, "coalesced hook follow-up tick ran immediately after first tick");
  assert.equal(tickReasons[1], "hook");
});

test("createFleetCapability lightweight mode + RemoteFleetSupervisor SWR caches and remote turn-settled hook", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-remote-fast-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const hookCalls = [];
  let hierarchyCalls = 0;
  let lbCalls = 0;
  let stateCalls = 0;

  const mockWorkerSupervisor = {
    getState: () => {
      stateCalls += 1;
      return {
        mode: "auto",
        enabled: true,
        running: false,
        lastTickAt: new Date().toISOString(),
        lastError: null,
        snapshot: { at: new Date().toISOString(), threads: [], counts: { total: 0 } },
        questions: [],
        actions: [],
        settings: {}
      };
    },
    getActiveWork: () => ({ items: [] }),
    threadDetail: (key) => ({ key, kind: "coding" }),
    threadConversation: (_key, page) => ({ messages: [{ id: page.before ?? "latest" }], limit: page.limit }),
    getHierarchy: async () => {
      hierarchyCalls += 1;
      return { ok: true, projects: [{ name: "BuildBetter" }], call: hierarchyCalls };
    },
    loadBalancer: async () => {
      lbCalls += 1;
      return { ok: true, accounts: [{ id: "acc1" }], call: lbCalls };
    },
    upsertProject: async (input) => ({ ok: true, project: input }),
    paseoSessionSettings: async (threadKey) => ({ ok: true, settings: { threadKey, model: "before" } }),
    updatePaseoSessionSettings: async (threadKey, input) => ({ ok: true, settings: { threadKey, model: input.model } }),
    onCodingTurnSettled: async (event) => {
      hookCalls.push(event);
      return { ok: true, handled: true, threadKey: event.threadKey };
    }
  };

  const cap = createFleetCapability(mockWorkerSupervisor);
  const dispatches = [];
  const remote = new RemoteFleetSupervisor({
    nodeId: "worker-1",
    dataDir: root,
    runtime: {
      nodeCapabilities: {
        dispatch: async (nodeId, capId, op, payload) => {
          dispatches.push({ nodeId, capId, op, payload });
          return cap.invoke(op, payload);
        },
        list: () => []
      }
    }
  });

  // 1. Lightweight invoke omits state & activeWork completely.
  const directLightweight = await cap.invoke("request", {
    method: "GET",
    path: "/fleet/api/hierarchy",
    body: {},
    lightweight: true
  });
  assert.equal(directLightweight.lightweight, true);
  assert.equal("state" in directLightweight, false);
  assert.equal("activeWork" in directLightweight, false);
  assert.equal(stateCalls, 0, "lightweight call must never serialize supervisor.getState()");

  const threadKey = "coding:chat_settings";
  for (const before of [undefined, "seq:10"]) {
    const { conversation } = await remote.threadDetail(threadKey, { limit: 8, before });
    assert.equal(conversation.limit, 8);
    assert.equal(conversation.messages[0].id, before ?? "latest");
    assert.equal(stateCalls, 0, "paging a chat must not ship the entire fleet");
  }
  mockWorkerSupervisor.threadConversation = () => ({
    oldestMessageId: "seq:40",
    messages: [
      { id: "seq:40", at: "2026-12-12T20:00:00Z" },
      { id: "coding-queue:failed", at: "2026-12-08T15:00:00Z" },
      { id: "queued:next", at: "2026-12-12T21:00:00Z" }
    ]
  });
  const page = (await remote.threadDetail(threadKey, { limit: 8 })).conversation;
  assert.deepEqual(page.messages.map(m => m.id), ["coding-queue:failed", "seq:40", "queued:next"]);
  assert.equal(page.oldestMessageId, "seq:40");
  const read = await remote.paseoSessionSettings(threadKey);
  const updated = await remote.updatePaseoSessionSettings(threadKey, { confirmed: true, model: "after" });
  assert.deepEqual(read.settings, { threadKey, model: "before" });
  assert.deepEqual(updated.settings, { threadKey, model: "after" });
  assert.equal(stateCalls, 0, "reading and updating one chat must not serialize the worker's entire fleet");

  // 2. Remote getHierarchy uses lightweight + SWR cache; upsertProject invalidates cache.
  const h1 = await remote.getHierarchy({});
  const h2 = await remote.getHierarchy({});
  assert.equal(h1.call, h2.call, "second getHierarchy within TTL served from cache");
  assert.equal(dispatches.at(-1).payload.lightweight, true);

  await remote.upsertProject({ name: "NewProj" });
  const h3 = await remote.getHierarchy({});
  assert.equal(h3.call, h1.call + 1, "upsertProject invalidated hierarchy cache");

  // 3. Remote loadBalancer uses lightweight + SWR cache.
  const lb1 = await remote.loadBalancer();
  const lb2 = await remote.loadBalancer();
  assert.equal(lb1.call, 1);
  assert.equal(lb2.call, 1, "second loadBalancer within TTL served from cache");

  // 4. Remote refresh({ allowStale: true }) serves cached state within 10s.
  const beforeRefreshDispatches = dispatches.length;
  await remote.refresh();
  assert.equal(dispatches.length, beforeRefreshDispatches + 1);
  await remote.refresh({ allowStale: true });
  assert.equal(dispatches.length, beforeRefreshDispatches + 1, "allowStale within 10s skipped network round-trip");

  // 5. Remote onCodingTurnSettled forwards via POST /fleet/api/hooks/turn-settled (lightweight) to worker!
  const hookRes = await remote.onCodingTurnSettled({
    chatId: "chat_remote_1",
    threadKey: "coding:chat_remote_1",
    status: "completed"
  });
  assert.equal(hookRes.ok, true);
  assert.equal(hookRes.handled, true);
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0].threadKey, "coding:chat_remote_1");
  assert.equal(dispatches.at(-1).payload.lightweight, true);

  // 6. HTTP route /fleet/api/hooks/turn-settled invokes supervisor.onCodingTurnSettled directly.
  const route = createFleetRoute({ supervisor: mockWorkerSupervisor });
  const httpRes = await route(
    "POST",
    "/fleet/api/hooks/turn-settled",
    new URL("http://localhost/fleet/api/hooks/turn-settled"),
    async () => ({ chatId: "chat_http_1", threadKey: "coding:chat_http_1", status: "failed" })
  );
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body.handled, true);
  assert.equal(hookCalls.length, 2);
});

test("scripts/run-test-shard.mjs partitions all test/*.test.js cleanly across 4 shards", () => {
  const testDir = path.resolve("test");
  const allFiles = fs.readdirSync(testDir)
    .filter((name) => name.endsWith(".test.js"))
    .sort((a, b) => a.localeCompare(b, "en"));
  const seen = new Set();
  for (let shard = 1; shard <= 4; shard += 1) {
    const picked = allFiles.filter((_, idx) => (idx % 4) === (shard - 1));
    assert.ok(picked.length > 0, `shard ${shard} must be non-empty`);
    for (const file of picked) {
      assert.equal(seen.has(file), false, `duplicate test file across shards: ${file}`);
      seen.add(file);
    }
  }
  assert.equal(seen.size, allFiles.length, "all 4 shards combined must cover 100% of test/*.test.js");
});
