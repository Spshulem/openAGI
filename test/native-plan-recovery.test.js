import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { remediationStatusForBlocker } from "../src/fleet/portfolio.js";
import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";

const task = "Fix the clipping on the local settings screen and run unit tests.";
const authError = "API Error: 503 auth_unavailable: no auth available (providers=claude, model=test; last upstream error: private)";
function setup(t, sendTurn) {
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
  const router = new CodingWriteRouter({ store, env, readClaudeLivePeers: () => peers,
    leaseManager: new WriterLeaseManager({ dir: path.join(dir, "leases") }),
    fetchImpl: () => assert.fail("no proxy"), runners: { direct: { sendTurn } } });
  const queue = new CodingChatQueue({ dir: path.join(dir, "queue"), writeRouter: router });
  t.after(() => { queue.close(); store.close(); fs.rmSync(dir, { force: true, recursive: true }); });
  return { store, router, queue, id: chat.chatId, peers, dir, env };
}

test("a native peer blocks dispatch without losing messages or reordering the queue", async t => {
  const sent = [];
  const { queue, peers, id } = setup(t, async ({ text }) => { sent.push(text); return { replyText: "received" }; });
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

test("a delayed writer cannot redirect an unsent message to another native session", async t => {
  const sent = [];
  const { queue, peers, id, store } = setup(t, async args => { sent.push(args.text); });
  peers.set("original", true);
  queue.enqueue(id, { requestId: "original-send", text: "Check this workspace" });
  await queue.drain(id);
  assert.match(queue.list(id)[0].error, /External Claude process active/);
  const chat = store.getChat(id);
  store.updateChat(id, { executionBinding: { ...chat.executionBinding, nativeSessionId: "different" } });
  peers.clear();
  await queue.drain(id);
  assert.deepEqual(sent, []);
  assert.equal(queue.list(id)[0].status, "failed_recoverable");
  assert.match(queue.list(id)[0].error, /destination changed/);
});

test("only a fresh direct rejection and exact, unblocked assignment prepare local ChatGPT", async t => {
  const { queue, peers, id, router, store, dir, env } = setup(t, async () => { throw new Error(authError); });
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
  const { router, id, store } = setup(t, async ({ onDelta }) => {
    onDelta("Edited settings.");
    throw new Error(authError);
  });
  await assert.rejects(router.sendTurn({ chatId: id, requestId: "a", text: task }), /auth_unavailable/);
  assert.equal(listCodingFleetThreads(store)[0].error?.rejectedSeq, undefined);
});
