import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sortPaseoTimelineRows } from "../src/coding/importers/paseo.js";
import { PaseoStreamBridge, summarizePaseoToolStep } from "../src/coding/paseo-stream.js";
import { readThreadConversation } from "../src/fleet/conversation.js";
import {
  applyPaseoSessionSettings,
  clearPaseoProviderCatalogCache,
  readPaseoSessionSettings
} from "../src/fleet/paseo-settings.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { TaskStore } from "../src/task-store.js";
import { classifyUserTaskDeterministic, classifyUserTasks } from "../src/task-triage.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const dayAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();

function makeDir(t, prefix = "openagi-pr3a-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakePaseoFactory({
  cwd = "/work/acme/app",
  provider = "codex",
  models = [{ id: "gpt-6-sol", label: "GPT-6 Sol", thinkingOptions: [{ id: "medium", label: "Medium" }] }],
  throwOnSnapshot = null,
  throwOnApply = null
} = {}) {
  let snapshotCalls = 0;
  let applyCalls = 0;
  const state = {
    id: "agent-1",
    provider,
    cwd,
    model: models[0]?.id ?? "gpt-6-sol",
    thinkingOptionId: "medium",
    effectiveThinkingOptionId: "medium",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    updatedAt: "2026-12-26T11:00:00Z",
    features: []
  };
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: { ...state } })
  };
  const api = {
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: {
      snapshot: async () => {
        snapshotCalls += 1;
        if (throwOnSnapshot) throw throwOnSnapshot;
        return {
          entries: models.length ? [{ provider, status: "ready", models }] : []
        };
      }
    },
    agents: {
      ref: () => ref,
      applyConfig: async (_agentId, patch) => {
        applyCalls += 1;
        if (throwOnApply) throw throwOnApply;
        if (patch.modelId) state.model = patch.modelId;
        state.updatedAt = "2026-12-26T11:05:00Z";
      }
    },
    connect: async () => {},
    close: async () => {}
  };
  return {
    factory: () => api,
    state,
    get snapshotCalls() { return snapshotCalls; },
    get applyCalls() { return applyCalls; },
    setModels(next) { models = next; },
    setThrowOnSnapshot(err) { throwOnSnapshot = err; },
    setThrowOnApply(err) { throwOnApply = err; }
  };
}

test("_filterFastRequests keeps aged open/stalled asks visible, hides not_a_request, and separates closed_without_proof", () => {
  const result = {
    items: [
      { id: "r_open_10", stage: "moving_forward", status: "moving_forward", project: "acme/app", createdAt: dayAgo(10), updatedAt: dayAgo(10) },
      { id: "r_stalled_30", stage: "stalled", status: "stalled", project: "sales-svc", createdAt: dayAgo(30), updatedAt: dayAgo(30) },
      { id: "r_blocked_15", stage: "waiting_on_you", status: "blocked", project: "worker-svc", createdAt: dayAgo(15), updatedAt: dayAgo(15) },
      { id: "r_not_req", stage: "not_a_request", status: "not_a_request", project: "acme/app", createdAt: dayAgo(1), updatedAt: dayAgo(1) },
      { id: "r_done_old", stage: "done", status: "done", project: "acme/app", createdAt: dayAgo(20), updatedAt: dayAgo(20) },
      { id: "r_done_new", stage: "done", status: "done", project: "acme/app", createdAt: dayAgo(2), updatedAt: dayAgo(2) },
      { id: "r_cwp_old", stage: "closed_without_proof", status: "closed_without_proof", project: "sales-svc", createdAt: dayAgo(18), updatedAt: dayAgo(18) },
      { id: "r_cwp_new", stage: "closed_without_proof", status: "closed_without_proof", project: "sales-svc", createdAt: dayAgo(3), updatedAt: dayAgo(3) }
    ]
  };

  const filtered = FleetSupervisor.prototype._filterFastRequests.call(
    { now: () => NOW },
    result,
    { windowDays: 7, filterByWindow: true, now: NOW }
  );
  const ids = filtered.items.map((r) => r.id);
  assert.deepEqual(ids, ["r_open_10", "r_stalled_30", "r_blocked_15", "r_done_new", "r_cwp_new"]);
  assert.equal(filtered.counts.open, 3);
  assert.equal(filtered.counts.stalled, 1);
  assert.equal(filtered.counts.waitingOnYou, 1);
  assert.equal(filtered.counts.blocked, 1);
  assert.equal(filtered.counts.done, 1);
  assert.equal(filtered.counts.closedWithoutProof, 1);

  const doneOnly = FleetSupervisor.prototype._filterFastRequests.call(
    { now: () => NOW },
    result,
    { status: "done", windowDays: 7, filterByWindow: true, now: NOW }
  );
  assert.deepEqual(doneOnly.items.map((r) => r.id), ["r_done_new", "r_cwp_new"]);

  const notReqOnly = FleetSupervisor.prototype._filterFastRequests.call(
    { now: () => NOW },
    result,
    { status: "not_a_request", windowDays: 7, filterByWindow: true, now: NOW }
  );
  assert.deepEqual(notReqOnly.items.map((r) => r.id), ["r_not_req"]);
});

test("paseo provider catalog cache hits on repeat (serverId, cwd, provider), misses on changes, skips errors/empty, and never caches live state", async () => {
  clearPaseoProviderCatalogCache();
  const config = { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws" } };

  const fakeA = makeFakePaseoFactory({ cwd: "/work/acme/app", provider: "codex" });
  const r1 = await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeA.factory });
  assert.equal(r1.ok, true);
  assert.equal(fakeA.snapshotCalls, 1);
  const fp1 = r1.settings.targetFingerprint;

  // Mutate live state: cache hit must still return fresh current model, status, and targetFingerprint.
  fakeA.state.model = "gpt-6-luna";
  fakeA.state.status = "running";
  fakeA.state.updatedAt = "2026-12-26T11:10:00Z";
  const r2 = await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeA.factory });
  assert.equal(r2.ok, true);
  assert.equal(fakeA.snapshotCalls, 1, "provider snapshot should be served from 5-min cache");
  assert.equal(r2.settings.current.model, "gpt-6-luna");
  assert.equal(r2.settings.status, "busy");
  assert.notEqual(r2.settings.targetFingerprint, fp1);

  // Different cwd misses cache.
  const fakeB = makeFakePaseoFactory({ cwd: "/work/sales-svc", provider: "codex" });
  await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeB.factory });
  assert.equal(fakeB.snapshotCalls, 1);

  // Different provider misses cache.
  const fakeC = makeFakePaseoFactory({ cwd: "/work/acme/app", provider: "claude", models: [{ id: "claude-opus-5-6", label: "Opus 5.6" }] });
  await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeC.factory });
  assert.equal(fakeC.snapshotCalls, 1);

  // Failed/empty snapshots are never cached.
  clearPaseoProviderCatalogCache();
  const fakeErr = makeFakePaseoFactory({ cwd: "/work/worker-svc", throwOnSnapshot: new Error("boom") });
  await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeErr.factory });
  fakeErr.setThrowOnSnapshot(null);
  fakeErr.setModels([]);
  await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeErr.factory });
  assert.equal(fakeErr.snapshotCalls, 2);
  fakeErr.setModels([{ id: "gpt-6-sol", label: "GPT-6 Sol" }]);
  await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeErr.factory });
  assert.equal(fakeErr.snapshotCalls, 3, "neither error nor empty snapshot may be cached");

  // Failed mutation invalidates cache for that key.
  fakeErr.state.model = "gpt-6-sol";
  fakeErr.state.status = "idle";
  fakeErr.setThrowOnApply(new Error("rejected"));
  const applyRes = await applyPaseoSessionSettings(config, {
    serverId: "host-1",
    agentId: "agent-1",
    body: { confirmed: true, model: "gpt-6-sol" },
    factory: fakeErr.factory
  });
  assert.equal(applyRes.status, "unchanged");
  // Force an actual unsupported patch to trigger cache invalidation.
  const badRes = await applyPaseoSessionSettings(config, {
    serverId: "host-1",
    agentId: "agent-1",
    body: { confirmed: true, model: "nonexistent-model" },
    factory: fakeErr.factory
  });
  assert.equal(badRes.status, "unsupported");
  await readPaseoSessionSettings(config, { serverId: "host-1", agentId: "agent-1", factory: fakeErr.factory });
  assert.equal(fakeErr.snapshotCalls, 4, "unsupported mutation must invalidate catalog cache");
  clearPaseoProviderCatalogCache();
});

test("summarizePaseoToolStep and PaseoStreamBridge emit redacted tool_step with threadKey and externalId", async () => {
  const summary = summarizePaseoToolStep({
    type: "tool_call",
    name: "fetch_url",
    id: "call_1",
    url: "https://user:pass@api.acme.example/v1/deploy?token=secret123&foo=bar",
    stdout: "NEVER_LEAK_STDOUT",
    stderr: "NEVER_LEAK_STDERR",
    status: "completed"
  });
  assert.equal(summary.toolName, "fetch_url");
  assert.equal(summary.target, "https://api.acme.example/v1/deploy");
  assert.equal(summary.status, "completed");
  assert.equal(summary.callId, "call_1");
  assert.equal("stdout" in summary, false);
  assert.equal("stderr" in summary, false);

  const secretSummary = summarizePaseoToolStep({
    type: "command_execution",
    command: "curl -H 'Authorization: Bearer sk-1234567890abcdefghijklmnop' https://acme.example/health"
  });
  assert.equal(secretSummary.target.includes("sk-1234567890abcdefghijklmnop"), false);
  assert.equal(secretSummary.status, "running");

  const emitted = [];
  const bridge = new PaseoStreamBridge({
    store: {
      resolveProvenance: (source, host, ext) => (source === "paseo" && host === "local" && ext === "srv1.ag_1" ? "chat_abc" : null),
      appendEvent: (_chatId, ev) => ({ event: { seq: 7, ...ev } })
    },
    hostNodeId: "local",
    serverId: "srv1",
    onEvent: (name, payload) => emitted.push({ name, payload })
  });

  await bridge.handleStreamFrame({ agentId: "ag_1", type: "delta", text: "Checking every module in the repository before running the final test suite. " });
  await bridge.handleStreamFrame({
    agentId: "ag_1",
    type: "tool_step",
    toolName: "read_file",
    target: "src/app.js",
    status: "running",
    callId: "c1"
  });

  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].name, "coding-event");
  assert.equal(emitted[0].payload.threadKey, "coding:chat_abc");
  assert.equal(emitted[0].payload.externalId, "srv1.ag_1");
  assert.equal(emitted[0].payload.type, "delta");
  assert.equal(emitted[1].payload.threadKey, "coding:chat_abc");
  assert.equal(emitted[1].payload.externalId, "srv1.ag_1");
  assert.equal(emitted[1].payload.type, "tool_step");
  assert.equal(emitted[1].payload.toolName, "read_file");
  assert.equal(emitted[1].payload.target, "src/app.js");
});

test("sortPaseoTimelineRows and readThreadConversation keep ascending seq and dedupe duplicates within 60s", async () => {
  const unsorted = [
    { seqStart: 3, timestamp: "2026-12-26T23:39:05Z", text: "third" },
    { seqStart: 1, timestamp: "2026-12-26T23:39:00Z", text: "first" },
    { seqStart: 2, timestamp: "2026-12-26T23:23:00Z", text: "second" }
  ];
  assert.deepEqual(sortPaseoTimelineRows(unsorted).map((r) => r.text), ["first", "second", "third"]);

  const fakeStore = {
    readEvents: () => ({
      hasMore: false,
      events: [
        { seq: 3, role: "assistant", text: "Done checking worker-svc", ts: "2026-12-26T23:39:10Z", type: "message" },
        { seq: 1, role: "user", text: "Check worker-svc", ts: "2026-12-26T23:39:00Z", type: "message", sourceEventKey: "k1" },
        { seq: 2, role: "user", text: "Check  worker-svc", ts: "2026-12-26T23:39:25Z", type: "message", sourceEventKey: "k2" },
        { seq: 4, role: "assistant", text: "Done checking worker-svc", ts: "2026-12-26T23:41:30Z", type: "message" }
      ]
    }),
    getChat: () => ({ id: "chat_11111111-1111-1111-1111-111111111111", title: "worker-svc", status: "idle" })
  };

  const conv = await readThreadConversation(
    { key: "coding:chat_11111111-1111-1111-1111-111111111111", kind: "coding", rawId: "chat_11111111-1111-1111-1111-111111111111" },
    {},
    { codingStore: fakeStore, limit: 40 }
  );
  assert.deepEqual(conv.messages.map((m) => m.seq), [1, 3, 4], "must sort by seq and dedupe identical text within 60s only");
});

test("GET /fleet/api/threads/:key/live streams snapshot, delta, tool_step, message, state, honors afterSeq, and cleans up on close", async (t) => {
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/threads/coding:chat_1/live"), true);
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/threads/paseo:srv1.ag_1/live"), true);
  assert.equal(isMobileRouteAllowed("GET", "/tasks/agent-cleanup"), true);
  assert.equal(isMobileRouteAllowed("POST", "/tasks/agent-cleanup"), true);
  assert.equal(isMobileRouteAllowed("GET", "/tasks/agent-cleanup/extra"), false);

  const dataDir = makeDir(t);
  const events = new EventEmitter();
  const chatId = "chat_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const threadKey = `coding:${chatId}`;

  const runtime = {
    dataDir,
    events,
    fleetSupervisor: {
      isRemote: false,
      threadDetail: async () => ({
        status: "running",
        activeTurn: { id: "t1" },
        conversation: {
          hasOlder: false,
          oldestMessageId: "seq:1",
          messages: [
            { id: "seq:1", seq: 1, role: "user", text: "Start sales-svc audit", at: "2026-12-26T10:00:00Z" },
            { id: "seq:2", seq: 2, role: "assistant", text: "Starting audit", at: "2026-12-26T10:00:05Z" }
          ]
        }
      })
    },
    codingStore: {
      getChat: (id) => (id === chatId ? { id, executionBinding: { externalRef: "srv1.ag_99" } } : null)
    }
  };

  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir, authToken: "test-token" });
  const listened = await app.listen();
  t.after(() => app.close());
  const port = listened.port;

  const openSse = (qs = "") => new Promise((resolve, reject) => {
    const received = [];
    let buffer = "";
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: `/fleet/api/threads/${encodeURIComponent(threadKey)}/live${qs}`,
      method: "GET",
      headers: { Authorization: "Bearer test-token" }
    }, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        while (buffer.includes("\n\n")) {
          const idx = buffer.indexOf("\n\n");
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const evLine = block.split("\n").find((l) => l.startsWith("event: "));
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (evLine && dataLine) {
            received.push({ event: evLine.slice(7), data: JSON.parse(dataLine.slice(6)) });
          }
        }
      });
      resolve({ req, res, received });
    });
    req.on("error", reject);
    req.end();
  });

  const waitFor = async (predicate, timeoutMs = 1500) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for SSE event");
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // Reconnect with afterSeq=1: snapshot includes only seq 2.
  const conn = await openSse("?afterSeq=1");
  await waitFor(() => conn.received.length >= 1);
  assert.equal(conn.received[0].event, "snapshot");
  assert.deepEqual(conn.received[0].data.messages.map((m) => m.seq), [2]);
  assert.equal(events.listenerCount("coding-event"), 1);

  events.emit("coding-event", { chatId, threadKey, type: "delta", text: "Halfway " });
  events.emit("coding-event", { chatId, threadKey, type: "tool_step", toolName: "read_file", target: "src/index.js", status: "running", callId: "t1" });
  // Duplicate seq 2 must be suppressed.
  events.emit("coding-event", { chatId, threadKey, type: "message", event: { seq: 2, role: "assistant", text: "dup", ts: "2026-12-26T10:00:05Z" } });
  // New seq 3 must pass through via externalId alias.
  events.emit("coding-event", { externalId: "srv1.ag_99", type: "message", event: { seq: 3, role: "assistant", text: "Done", ts: "2026-12-26T10:00:10Z" } });
  events.emit("coding-event", { chatId, threadKey, op: "turn_settled", status: "idle" });

  await waitFor(() => conn.received.length >= 5);
  assert.deepEqual(conn.received.map((e) => e.event), ["snapshot", "delta", "tool_step", "message", "state"]);
  assert.equal(conn.received[3].data.message.seq, 3);
  assert.equal(conn.received[4].data.status, "idle");

  conn.req.destroy();
  await waitFor(() => events.listenerCount("coding-event") === 0);
});

test("task-triage enforces Inbox invariant and /tasks/agent-cleanup protects leased tasks and requires confirmation", async (t) => {
  assert.equal(
    classifyUserTaskDeterministic({ id: "t1", title: "Decide whether to answer a marketer", status: "pending" }, { now: NOW }).triageCategory,
    "today_decide"
  );
  assert.equal(
    classifyUserTaskDeterministic({ id: "t2", title: "Pick up groceries", status: "pending" }, { now: NOW }).triageCategory,
    "today_errand"
  );
  assert.equal(
    classifyUserTaskDeterministic({ id: "t3", title: "Blocked: approve worker-svc access", status: "blocked" }, { now: NOW }).triageCategory,
    "inbox"
  );
  assert.equal(
    classifyUserTaskDeterministic({ id: "t4", title: "Decide on acme/app release scope", status: "pending", dueDate: "2026-12-26" }, { now: NOW }).triageCategory,
    "inbox"
  );

  // Model cannot promote an undated, unblocked task into "inbox".
  const triaged = await classifyUserTasks(
    [{ id: "t_undated", title: "Decide whether to answer a marketer", status: "pending" }],
    {
      now: NOW,
      runModel: async () => ({
        items: [{ id: "t_undated", category: "inbox", reason: "Over-eager model" }]
      })
    }
  );
  assert.equal(triaged[0].triageCategory, "today_decide");

  const dataDir = makeDir(t);
  let clock = NOW;
  const store = new TaskStore({ dataDir, clock: () => clock });
  const stale = store.add({ title: "Old stale agent task", bucket: "someday", priority: 10 }, { queue: "agent" });
  const leased = store.add({ title: "Active leased agent task", bucket: "today", priority: 90 }, { queue: "agent" });
  const userTask = store.add({ title: "Personal task", bucket: "today" }, { queue: "user" });

  // Advance clock 10 days; lease the second agent task so it stays protected.
  clock = NOW + 10 * 86_400_000;
  const claimed = store.agentClaimNext({ now: clock });
  assert.equal(claimed?.id, leased.id);

  const candidates = store.staleAgentTasks({ maxAgeDays: 7, now: clock });
  assert.deepEqual(candidates.map((x) => x.id), [stale.id]);

  // Refuses user task and live-leased task.
  const clearResult = store.clearAgentTasks([stale.id, leased.id, userTask.id], { now: clock });
  assert.deepEqual(clearResult.clearedIds, [stale.id]);
  assert.deepEqual(clearResult.skippedIds.sort(), [leased.id, userTask.id].sort());
  assert.equal(store.get(stale.id).status, "cancelled");
  assert.equal(store.get(leased.id).status, "in_progress");
  assert.equal(store.get(userTask.id).status, "pending");

  // HTTP route requires confirmed: true.
  const app = createHostedInterface({ dataDir, tasks: store }, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir, authToken: "test-token" });
  const listened = await app.listen();
  t.after(() => app.close());
  const port = listened.port;

  const reqJson = (method, p, body) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : "";
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: p,
      method,
      headers: {
        Authorization: "Bearer test-token",
        ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw || "{}") }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

  const unconfirmed = await reqJson("POST", "/tasks/agent-cleanup", { ids: [stale.id] });
  assert.equal(unconfirmed.status, 403);

  const caps = await reqJson("GET", "/mobile/capabilities");
  assert.equal(caps.status, 200);
  assert.equal(caps.body.threadLiveStream, true);

  const listRes = await reqJson("GET", "/tasks?queue=user");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.tasks[0].triageCategory, "today_errand");
});
