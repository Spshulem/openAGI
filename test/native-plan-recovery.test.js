import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { DirectRunnerManager } from "../src/coding/direct-runner/index.js";
import { ClaudeDirectDriver } from "../src/coding/direct-runner/claude-direct.js";
import { sandboxReadiness } from "../src/coding/direct-runner/codex-sandbox.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { remediationStatusForBlocker } from "../src/fleet/portfolio.js";
import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";

const task = "Fix the clipping on the local settings screen and run unit tests.";
const authError = "API Error: 503 auth_unavailable: no auth available (providers=claude, model=test; last upstream error: private)";
function setup(t, { sendTurn, claudeDriver, codexDriver, onEvent } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-plan-"));
  const env = { OPENAGI_DIRECT_CODEX_CHATGPT_ONLY: "1" };
  const store = new CodingStore({ dataDir: dir });
  const project = store.upsertProject({ name: "Test" });
  const ws = store.upsertWorkspace({ projectId: project.projectId, hostNodeId: "local", cwd: dir });
  const chat = store.createChat({
    projectId: project.projectId, workspaceId: ws.workspaceId, provider: "claude", status: "idle",
    executionState: "direct_owned", hostNodeId: "local", title: "Settings",
    executionBinding: { provider: "claude", runner: "direct", mode: "direct_owned", hostNodeId: "local", nativeSessionId: "original", cwd: dir }
  });
  const peers = new Map();
  const manager = (claudeDriver || codexDriver) && new DirectRunnerManager({
    store, dataDir: dir, claudeDriver, codexDriver, getAllowedNodes: () => new Set(["local"])
  });
  const router = new CodingWriteRouter({ store, env, onEvent, readClaudeLivePeers: () => peers,
    leaseManager: new WriterLeaseManager({ dir: path.join(dir, "leases") }),
    fetchImpl: () => assert.fail("no proxy"), runners: { direct: manager?.asWriteRunner() ?? { sendTurn } } });
  const queue = new CodingChatQueue({ dir: path.join(dir, "queue"), writeRouter: router });
  t.after(async () => { await queue.close(); await manager?.close(); store.close(); fs.rmSync(dir, { force: true, recursive: true }); });
  return { store, router, queue, id: chat.chatId, peers, dir, env };
}

test("one service sandbox failure holds unsent work until the original worker is ready", async t => {
  for (const scenario of ["rebound chat", "recovered sandbox", "first session", "moved during first turn"]) {
    await t.test(scenario, async t => {
      const changed = scenario === "rebound chat";
      const moved = scenario === "moved during first turn";
      const fresh = scenario === "first session" || moved;
      const sent = [];
      let clock = 100, probes = 0;
      const sandbox = sandboxReadiness(async () => ++probes === 1 ? "sandbox_denied" : "ready", () => clock);
      const codexDriver = { sandbox, runTurn: async ({ text, threadId }) => {
        assert.equal(threadId ?? null, fresh && !sent.length ? null : "original");
        sent.push(text);
        if (moved) store.upsertWorkspace({ workspaceId: store.getChat(id).workspaceId, cwd: os.tmpdir() });
        return { text: "Done", nativeSessionId: "original", promptSubmitted: true };
      } };
      const { store, id, queue } = setup(t, { codexDriver });
      const binding = { ...store.getChat(id).executionBinding, provider: "codex", nativeSessionId: fresh ? null : "original" };
      store.updateChat(id, { provider: "codex", executionBinding: binding });
      queue.enqueue(id, { requestId: "first", text: "First" });
      queue.enqueue(id, { requestId: "second", text: "Second" });
      await queue.drain(id);
      await queue.drain(id);
      assert.deepEqual(queue.list(id).map(i => i.status), ["waiting_for_host", "queued"]);
      assert.match(queue.list(id)[0].error, /sandbox.*No prompt sent/);
      assert.ok(queue.list(id).every(i => i.deferredTarget));
      assert.equal(probes, 1);
      assert.deepEqual(sent, []);
      if (changed) store.updateChat(id, { executionBinding: { ...binding, nativeSessionId: "new" } });
      clock += 60_000;
      await queue.drain(id);
      assert.deepEqual(sent, changed ? [] : moved ? ["First"] : ["First", "Second"]);
      assert.deepEqual(queue.list(id).map(i => i.status), moved ? ["completed", "failed_recoverable"]
        : Array(2).fill(changed ? "failed_recoverable" : "completed"));
    });
  }
});

test("a native peer blocks dispatch without losing messages or reordering the queue", async t => {
  const sent = [];
  const { queue, peers, id } = setup(t, { sendTurn: async ({ text }) => { sent.push(text); return { replyText: "received" }; } });
  peers.set("original", true);
  queue.enqueue(id, { requestId: "a", text: "First" });
  queue.enqueue(id, { requestId: "b", text: "Second" });
  await queue.drain(id);
  assert.match(queue.list(id)[0].error, /External Claude process active/);
  assert.deepEqual(queue.list(id).map(x => x.status), ["queued", "queued"]);
  assert.deepEqual(sent, []);
  peers.clear();
  await queue.drain(id);
  assert.deepEqual(sent, ["First", "Second"]);
});

test("a delayed writer cannot redirect any queued messages to another native session", async t => {
  const sent = [];
  const { queue, peers, id, store, dir, router } = setup(t, { sendTurn: async args => { sent.push(args.text); } });
  peers.set("original", true);
  queue.enqueue(id, { requestId: "first", text: "Check this workspace" });
  queue.enqueue(id, { requestId: "second", text: "Check the logs" });
  await queue.drain(id);
  assert.match(queue.list(id)[0].error, /External Claude process active/);
  queue.enqueue(id, { requestId: "later", text: "Check the tests too" });
  const [head, ...tail] = queue.list(id);
  assert.ok(head.deferredTarget);
  for (const item of tail) assert.equal(item.deferredTarget, head.deferredTarget);
  await queue.close();
  const restored = new CodingChatQueue({ dir: path.join(dir, "queue"), writeRouter: router });
  t.after(() => restored.close());
  const chat = store.getChat(id);
  store.updateChat(id, { executionBinding: { ...chat.executionBinding, nativeSessionId: "different" } });
  peers.clear();
  await restored.drain(id);
  assert.deepEqual(sent, []);
  assert.deepEqual(restored.list(id).map(item => item.status), Array(3).fill("failed_recoverable"));
  for (const item of restored.list(id)) assert.match(item.error, /destination changed/);
});

test("deferred turns refuse a changed effective workspace directory", async t => {
  for (const phase of ["before retry", "during preflight", "before dispatch"]) {
    await t.test(phase, async t => {
      const sent = [];
      const { queue, peers, id, store, dir, router } = setup(t, {
        sendTurn: async ({ workspace }) => { sent.push(workspace.cwd); }
      });
      const { workspaceId, executionBinding } = store.getChat(id);
      const originalCwd = fs.mkdtempSync(path.join(dir, "original-"));
      const differentCwd = fs.mkdtempSync(path.join(dir, "different-"));
      store.upsertWorkspace({ workspaceId, cwd: originalCwd });
      peers.set("original", true);
      queue.enqueue(id, { requestId: "first", text: "Check this workspace" });
      queue.enqueue(id, { requestId: "second", text: "Run its tests" });
      await queue.drain(id);
      assert.match(queue.list(id)[0].error, /External Claude process active/);

      const changeDirectory = () => {
        store.upsertWorkspace({ workspaceId, cwd: differentCwd });
        assert.deepEqual(store.getChat(id).executionBinding, executionBinding);
      };
      peers.clear();
      if (phase === "before retry") {
        changeDirectory();
      } else if (phase === "during preflight") {
        router.readClaudeLivePeers = async () => {
          changeDirectory();
          return peers;
        };
      } else {
        const appendEvent = store.appendEvent.bind(store);
        store.appendEvent = async (...args) => {
          const result = await appendEvent(...args);
          changeDirectory();
          return result;
        };
      }

      await queue.drain(id);
      assert.deepEqual(sent, []);
      for (const item of queue.list(id)) {
        assert.equal(item.status, "failed_recoverable");
        assert.match(item.error, /destination changed/);
      }
    });
  }
});

function claudeAuthDriver(frames = []) {
  return new ClaudeDirectDriver({
    transportFactory: async () => ({
      onMessage(fn) {
        queueMicrotask(() => {
          for (const frame of frames) fn({ session_id: "original", ...frame });
          fn({ type: "result", session_id: "original", is_error: true, result: authError });
        });
        return () => {};
      }
    })
  });
}

test("only a fresh direct rejection and exact, unblocked assignment prepare local ChatGPT", async t => {
  const { queue, peers, id, router, store, dir, env } = setup(t, { claudeDriver: claudeAuthDriver([
    { type: "assistant", message: { content: [{ type: "text", text: authError }] } }
  ]) });
  await assert.rejects(router.sendTurn({ chatId: id, requestId: "a", text: task }), /auth_unavailable/);
  const [thread] = listCodingFleetThreads(store);
  assert.equal(thread.error?.kind, "provider-auth");
  assert.ok(thread.error.rejectedSeq);
  assert.doesNotMatch(thread.error.text, /private/);
  assert.equal(remediationStatusForBlocker({ ...thread, remediation: { status: "held" } }, { mode: "auto" }), "held");
  const pending = [];
  let loggedIn = false;
  const sent = [];
  const sup = new FleetSupervisor({ dataDir: dir, forceMode: "auto", executor: {
    inFlight: () => [], deliver: async args => { sent.push(args); return { status: "queued" }; }
  }, runtime: {
    codingStore: store, codingWriteRouter: router, codingChatQueue: queue,
    codingDirectRunner: { status: () => ({ activeTurnChatIds: [] }), approvalStore: { list: () => pending } }
  }, deps: { env, verifyCodexCliStatus: () => ({ available: loggedIn, signedIn: loggedIn }) } });
  const goal = { owner: { threadKey: thread.key }, goal: task, state: "active", permittedNudges: "resume_owner" };
  const contract = { threadKey: thread.key, status: "active", autoContinue: true, rawGoal: task, checkpoint: "finish_in_scope" };
  sup._activeWork = { state: { items: [goal] }, findActiveGoalForThread: () => goal, getActiveWork: () => ({items: [goal]}) };
  sup._goalContracts = { get: () => contract };
  const recover = () => sup.preparePlanRecovery(thread);
  assert.equal((await sup.preparePlanRecovery({ ...thread, error: { ...thread.error, rejectedSeq: null } })).ok, false);
  assert.equal((await recover()).ok, false);
  loggedIn = true;
  pending.push("existing");
  assert.equal((await recover()).ok, false);
  pending.pop();
  assert.equal((await sup.preparePlanRecovery({ ...thread, lastUserText: "ok", meta: { ...thread.meta, initialOwnerPrompt: null } })).ok, false);
  peers.set("original", true);
  await assert.rejects(recover(), e => e.code === "writer_locked");
  peers.clear();
  for (const patch of [{ ownerStoppedContinuation: true }, { missingOwnerGoal: true }, { rawGoal: "Unrelated assignment" }, { checkpoint: "review_first" }]) {
    sup._goalContracts.get = () => ({ ...contract, ...patch });
    assert.equal((await recover()).ok, false);
  }
  sup._goalContracts.get = () => contract;
  goal.permittedNudges = "propose_only";
  assert.equal((await recover()).ok, false);
  goal.permittedNudges = "resume_owner";
  assert.equal(store.getChat(id).provider, "claude");
  const now = Date.now();
  const classified = classifyThread(thread, { now });
  const decision = decideThread(classified, thread, { ledger: sup.store.ledgerFor(thread.key), now, mode: "auto" });
  await sup.act([decision], { mode: "auto", byKey: new Map([[thread.key, thread]]), manager: null, started: now,
    config: sup.config, items: [{ thread, classified, pr: null, prUnreadable: false }], skipReview: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].route, "coding-send");
  assert.ok(sent[0].message.includes(task));
  assert.equal(store.getChat(id).executionBinding.provider, "codex");
  assert.equal((await recover()).ok, false);
  assert.equal(queue.list(id).length, 0);
});

test("a provider error after partial work cannot authorize automatic handoff", async t => {
  const { router, id, store } = setup(t, { claudeDriver: claudeAuthDriver([
    { type: "assistant", message: { content: [{ type: "text", text: "Edited settings." }] } }
  ]) });
  await assert.rejects(router.sendTurn({ chatId: id, requestId: "a", text: task }), /auth_unavailable/);
  assert.equal(listCodingFleetThreads(store)[0].error?.rejectedSeq, undefined);
});

test("Claude tool activity without text prevents automatic handoff after an auth error", async t => {
  const toolUse = { type: "tool_use", id: "tool-1", name: "Edit", input: {} };
  for (const [kind, frame] of [
    ["assistant tool call", { type: "assistant", message: { content: [toolUse] } }],
    ["streamed tool call", { type: "stream_event", event: { type: "content_block_start", content_block: toolUse } }],
    ["tool result", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] } }]
  ]) {
    await t.test(kind, async t => {
      const deltas = [];
      const { router, id, store } = setup(t, {
        claudeDriver: claudeAuthDriver([frame]),
        onEvent: (_event, payload) => { if (payload.op === "delta") deltas.push(payload.delta); }
      });
      await assert.rejects(router.sendTurn({ chatId: id, requestId: "tool-auth", text: task }), /auth_unavailable/);
      assert.deepEqual(deltas, []);
      assert.equal(listCodingFleetThreads(store)[0].error?.rejectedSeq, undefined);
      assert.ok(!store.readAllEvents(id).some(ev => ev.executedBy === "openagi:direct-auth"));
    });
  }
});

test("an auth error with unknown tool activity is not a verified rejection", async t => {
  const { router, id, store } = setup(t, { sendTurn: async () => { throw new Error(authError); } });
  await assert.rejects(router.sendTurn({ chatId: id, requestId: "unknown-auth", text: task }), /auth_unavailable/);
  assert.ok(!store.readAllEvents(id).some(ev => ev.executedBy === "openagi:direct-auth"));
});
