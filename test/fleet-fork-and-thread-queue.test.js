import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { fleetThread } from "../src/fleet/tools.js";
import { forkSession } from "../src/fleet/coordinator.js";
import { CodingStore } from "../src/coding/store.js";
import { CodingChatQueue } from "../src/coding/queue.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePaseoFactory({ parentEntries = [], capturedCreates = [] } = {}) {
  const api = {
    connect: async () => {},
    disconnect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_1", label: "buildbot3" }, hosts: [] }),
      client: () => api
    },
    agents: {
      list: async () => [],
      ref: (id) => ({
        current: () => ({
          id,
          cwd: "/home/dev/repo",
          title: "Parent session",
          provider: "claude",
          model: "claude-opus-5-5",
          thinkingOptionId: "high",
          status: "running"
        }),
        refresh: async () => {},
        timeline: {
          refetch: async () => ({
            agent: {
              id,
              cwd: "/home/dev/repo",
              title: "Parent session",
              provider: "claude",
              model: "claude-opus-5-5",
              thinkingOptionId: "high",
              status: "running"
            },
            entries: parentEntries
          })
        },
        send: async () => ({}),
        updateSettings: async () => ({})
      }),
      create: async (payload) => {
        capturedCreates.push(payload);
        const newId = `forked_${capturedCreates.length}`;
        return {
          id: newId,
          current: () => ({
            id: newId,
            cwd: payload.cwd,
            title: payload.title,
            provider: payload.config?.provider?.split("/")[0] ?? "claude",
            model: payload.config?.model ?? null,
            thinkingOptionId: payload.config?.thinkingOptionId ?? null,
            labels: payload.labels,
            status: "running"
          }),
          setMode: async () => {},
          setThinkingOption: async () => {},
          setModel: async () => {}
        };
      }
    },
    models: {
      list: async () => [{ id: "claude-opus-5-5", provider: "claude" }]
    },
    workspaces: {
      list: async () => [{ id: "ws1", cwd: "/home/dev/repo", name: "repo" }]
    },
    providers: {
      list: async () => [{ id: "claude", enabled: true, ready: true, models: [{ id: "claude-opus-5-5" }] }]
    }
  };
  return () => api;
}

test("forkSession on a Paseo thread carries redacted context, inherits settings, sets label, and never collapses into parent", async (t) => {
  const dir = tmpDir("openagi-fork-paseo-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const capturedCreates = [];
  const parentEntries = [
    { item: { type: "user_message", text: "Fix the Regent form and keep API key sk-proj-SECRETVALUE1234567890 out of logs" }, timestamp: "2026-12-20T18:00:00.000Z" },
    { item: { type: "assistant_message", text: "Found the validation bug in src/contact-form.ts line 42." }, timestamp: "2026-12-20T18:01:00.000Z" }
  ];
  const factory = makeFakePaseoFactory({ parentEntries, capturedCreates });

  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { paseo: { enabled: true, defaultServerId: "srv_1", timeoutMs: 5000 } },
    deps: { paseoFactory: factory }
  });
  const parentKey = "paseo:srv_1.parent_1";
  sup.knownThreads.set(parentKey, {
    key: parentKey,
    kind: "paseo",
    id: "parent_1",
    title: "Regent contact form",
    workspace: "strictly",
    repo: "Spshulem/strictly",
    branch: "fix/contact-form",
    cwd: "/home/dev/repo",
    prRefs: ["Spshulem/strictly#1"],
    agentStatus: "running",
    live: true,
    lastUserText: "Fix the Regent form",
    lastAgentText: "Found the validation bug in src/contact-form.ts line 42.",
    meta: { serverId: "srv_1", paseoCwd: "/home/dev/repo", provider: "claude", model: "claude-opus-5-5", effort: "high" }
  });

  const res = await forkSession(sup, parentKey, {
    location: "paseo",
    prompt: "Investigate why the lead had no cell number in parallel."
  });

  assert.equal(res.ok, true);
  assert.equal(res.created, true);
  assert.equal(res.forked, true);
  assert.equal(res.forkedFrom.threadKey, parentKey);
  assert.equal(res.forkedFrom.branch, "fix/contact-form");
  assert.equal(res.forkedFrom.carriedTurns, 2);
  assert.notEqual(res.threadKey, parentKey);
  assert.equal(capturedCreates.length, 1);

  const created = capturedCreates[0];
  assert.equal(created.labels["openagi.forked_from"], parentKey);
  assert.equal(created.cwd, "/home/dev/repo");
  assert.match(created.title, /^Fork: Regent contact form/);
  assert.match(created.prompt, /\[Forked from session "Regent contact form" \(paseo:srv_1\.parent_1\)\]/);
  assert.match(created.prompt, /repo=spshulem\/strictly, branch=fix\/contact-form, PRs=Spshulem\/strictly#1/i);
  assert.match(created.prompt, /src\/contact-form\.ts line 42/);
  assert.match(created.prompt, /Investigate why the lead had no cell number in parallel\./);
  assert.doesNotMatch(created.prompt, /sk-proj-SECRETVALUE1234567890/, "fork context must redact secrets");
});

test("forkSession into native coding chat creates isolated worktree by default, falls back cleanly on worktree failure, and persists forkedFrom", async (t) => {
  const dir = tmpDir("openagi-fork-native-");
  const repoDir = tmpDir("openagi-fork-repo-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const codingStore = new CodingStore({ dataDir: dir });
  const enqueued = [];
  const codingChatQueue = {
    enqueue: (chatId, payload) => {
      enqueued.push({ chatId, payload });
      return { receipt: { requestId: payload.requestId, status: "queued" } };
    },
    drain: async () => {},
    list: (chatId) => enqueued.filter((e) => e.chatId === chatId).map((e) => ({
      requestId: e.payload.requestId,
      text: e.payload.text,
      status: "queued",
      createdAt: "2026-12-20T20:00:00.000Z"
    }))
  };
  let startChatCalls = 0;
  const codingDirectRunner = {
    isNodeAllowed: () => true,
    startChat: async () => {
      startChatCalls += 1;
      throw new Error("not a git repository");
    }
  };

  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { paseo: { enabled: false } },
    runtime: { codingStore, codingChatQueue, codingDirectRunner }
  });

  const parentChat = codingStore.createChat({
    chatId: "chat_parent_1",
    projectId: "proj_1",
    workspaceId: "ws_1",
    hostNodeId: "local",
    title: "Checkout refactor",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", provider: "codex", model: "gpt-6.3-astra", effort: "high", cwd: repoDir, hostNodeId: "local" },
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "running",
    metadata: { cwd: repoDir, thinkingOptionId: "high" }
  });
  codingStore.appendEvent(parentChat.chatId, {
    type: "message",
    role: "user",
    text: "Refactor the checkout tax calculator."
  });
  codingStore.appendEvent(parentChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Split tax rules into src/tax.js and verified subtotal edge cases."
  });

  const parentKey = `coding:${parentChat.chatId}`;
  sup.knownThreads.set(parentKey, {
    key: parentKey,
    kind: "coding",
    id: parentChat.chatId,
    title: parentChat.title,
    cwd: repoDir,
    agentStatus: "running",
    live: true,
    lastUserText: "Refactor the checkout tax calculator.",
    lastAgentText: "Split tax rules into src/tax.js and verified subtotal edge cases.",
    meta: { chatId: parentChat.chatId, hostNodeId: "local", provider: "codex", model: "gpt-6.3-astra", effort: "high", cwd: repoDir }
  });

  const res = await forkSession(sup, parentKey, {
    location: "openagi",
    prompt: "Add unit tests for California county tax overrides in parallel."
  });

  assert.equal(res.ok, true);
  assert.equal(res.created, true);
  assert.equal(res.forked, true);
  assert.equal(startChatCalls, 1, "fork defaults to isolatedWorktree=true");
  assert.equal(res.isolatedWorktree, false, "falls back cleanly when worktree creation fails");
  assert.match(res.worktreeFallbackReason, /not a git repository/i);
  assert.notEqual(res.threadKey, parentKey);

  const childChat = codingStore.getChat(res.chatId);
  assert.ok(childChat);
  assert.equal(childChat.metadata?.forkedFrom?.threadKey, parentKey);
  assert.ok(childChat.provenance?.some((p) => p.sourceKind === "fork" && p.externalId === parentKey));
  assert.equal(enqueued.length, 1);
  assert.match(enqueued[0].payload.text, /Split tax rules into src\/tax\.js/);
  assert.match(enqueued[0].payload.text, /California county tax overrides/);
});

test("fork: true without fromThreadKey rejects cleanly and POST /fleet/api/threads/:key/fork validates prompt", async (t) => {
  const dir = tmpDir("openagi-fork-route-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } } });
  await assert.rejects(
    () => sup.startSession({ fork: true, location: "openagi", prompt: "Do parallel work" }),
    /fromThreadKey is required/i
  );

  const calls = [];
  sup.forkThread = async (threadKey, opts) => {
    calls.push({ threadKey, opts });
    return { ok: true, forked: true, threadKey: "coding:child_1" };
  };
  const route = createFleetRoute({ supervisor: sup, dataDir: dir });

  const bad = await route("POST", "/fleet/api/threads/coding%3Ap1/fork", new URL("http://127.0.0.1/fleet/api/threads/coding%3Ap1/fork"), async () => ({ prompt: "" }));
  assert.equal(bad.status, 400);

  const good = await route("POST", "/fleet/api/threads/coding%3Ap1/fork", new URL("http://127.0.0.1/fleet/api/threads/coding%3Ap1/fork"), async () => ({
    prompt: "Check edge cases",
    title: "Edge cases",
    isolatedWorktree: true,
    forkContextTurns: 6
  }));
  assert.equal(good.status, 200);
  assert.equal(good.body.result.forked, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadKey, "coding:p1");
  assert.equal(calls[0].opts.forkContextTurns, 6);
});

test("busy coding:* chat queues multiple same-thread messages in FIFO order and exposes queuedMessages in fleetThread", async (t) => {
  const dir = tmpDir("openagi-coding-queue-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dataDir: dir });
  const chat = codingStore.createChat({
    chatId: "chat_busy_1",
    projectId: "proj_q",
    workspaceId: "ws_q",
    hostNodeId: "local",
    title: "Busy coding thread",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", provider: "codex", model: "gpt-6.3-astra", cwd: dir, hostNodeId: "local" },
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "running"
  });

  let releaseFirst;
  const firstInFlight = new Promise((resolve) => { releaseFirst = resolve; });
  let turnCalls = 0;
  const chatQueue = new CodingChatQueue({
    dir: path.join(dir, "queues"),
    holdMs: 0,
    writeRouter: {
      sendTurn: async () => {
        turnCalls += 1;
        if (turnCalls === 1) await firstInFlight;
        return { ok: true, status: "completed" };
      }
    }
  });
  t.after(() => releaseFirst());
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { paseo: { enabled: false } },
    runtime: { codingStore, codingChatQueue: chatQueue }
  });
  const threadKey = `coding:${chat.chatId}`;
  const thread = {
    key: threadKey,
    kind: "coding",
    id: chat.chatId,
    title: chat.title,
    agentStatus: "running",
    live: true,
    meta: { chatId: chat.chatId, hostNodeId: "local" }
  };
  sup.knownThreads.set(threadKey, thread);
  sup.store.state.snapshot = { at: new Date().toISOString(), threads: [thread], sourceErrors: {} };

  // Kick off turn 1 so the chat is actively running, then queue 2 follow-ups behind it.
  await sup.sendOwnerMessage(threadKey, "Initial active turn", { queue: false });
  const r1 = await sup.sendOwnerMessage(threadKey, "First queued follow-up", { queue: true });
  const r2 = await sup.sendOwnerMessage(threadKey, "Second queued follow-up", { queue: true });

  assert.equal(r1.delivery.status, "queued");
  assert.equal(r1.delivery.queued, true);
  assert.equal(r1.delivery.route, "coding-queue");
  assert.equal(r2.delivery.status, "queued");
  assert.equal(r2.delivery.queued, true);
  assert.equal(r2.delivery.route, "coding-queue");

  const detail = fleetThread(sup, { key: threadKey });
  assert.ok(Array.isArray(detail.queuedMessages));
  assert.equal(detail.queuedMessages.length, 2);
  assert.match(detail.queuedMessages[0].preview, /First queued follow-up/);
  assert.match(detail.queuedMessages[1].preview, /Second queued follow-up/);
});
