import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { DEFAULT_MAX_GOAL_CONTINUATIONS } from "../src/fleet/goal-contract.js";

test("a mirrored idle chat cannot ask to resume while its original turn is running", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-live-goal-"));
  const home = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = home;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, "agents"));
  const file = path.join(root, "agents", "source.json");
  const start = Date.now();
  fs.writeFileSync(file, JSON.stringify({ id: "source", lastStatus: "running", lastActivityAt: new Date(start).toISOString() }));
  const chat = {
    chatId: "one", status: "idle", executionState: "direct_owned",
    executionBinding: { transferredFrom: "paseo", transferredExternalRef: "local.source" },
    provenance: [{ sourceKind: "paseo", role: "transcript_backfill", externalId: "local.source", sourcePath: file }]
  };
  const sup = new FleetSupervisor({ dataDir: root, runtime: { codingStore: { getChat: () => chat } } });
  const thread = {
    key: "coding:one", id: "one", kind: "coding", title: "Training benchmark E3", agentStatus: "idle",
    lastUserAt: new Date(start - 7200000).toISOString(), lastAgentAt: new Date(start - 3600000).toISOString(),
    lastUserText: "Complete training benchmark E3.", lastAgentText: "- **E3:** pending.", meta: { chatId: "one" }
  };
  sup.knownThreads.set(thread.key, thread);
  sup.trackWork({ project: "train", goal: thread.lastUserText, threadKey: thread.key, permittedNudges: "resume_owner" });
  sup.goalContracts.syncThread(thread, { activeGoal: sup.activeWork.state.items[0] });
  for (let i = 0; i < DEFAULT_MAX_GOAL_CONTINUATIONS; i++) sup.goalContracts.recordContinuation(thread.key, { nextStage: "train_and_eval", at: start });
  const check = started => {
    const asks = [];
    sup.processGoalCompletionContracts({ items: [{ thread, classified: { state: "idle" } }], asks, started });
    return asks.length;
  };
  assert.equal(check(start), 0);
  assert.equal(sup.goalContracts.get(thread.key).continuationCount, DEFAULT_MAX_GOAL_CONTINUATIONS);
  assert.equal(check(start + 31 * 60000), 1, "stale activity cannot suppress a later review");
});

test("a transferred chat cannot switch or fork a writer while its original agent is active", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-source-"));
  const home = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = home;
    fs.rmSync(root, { force: true, recursive: true });
  });
  fs.mkdirSync(path.join(root, "agents"));
  const file = path.join(root, "agents", "agent.json");
  const save = (lastStatus, sessionId) => fs.writeFileSync(file, JSON.stringify({
    id: "agent", provider: "codex", lastStatus, lastActivityAt: new Date().toISOString(), persistence: { sessionId }
  }));
  const chat = {
    chatId: "one", status: "idle", executionState: "direct_owned",
    executionBinding: { runner: "direct", provider: "codex", nativeSessionId: "ours" },
    provenance: [{ sourceKind: "paseo", role: "primary_writer", externalId: "local.agent", sourcePath: file }]
  };
  const store = { getChat: () => chat };
  const sup = new FleetSupervisor({ dataDir: root, runtime: { codingStore: store } });
  const router = new CodingWriteRouter({ store, leaseManager: {}, runners: { direct: { sendTurn: () => assert.fail("no dispatch") } } });
  save("running", "other");
  assert.equal((await sup.paseoSessionSettings("coding:one")).settings.status, "busy");
  assert.equal((await sup.switchPaseoProvider("coding:one", { preferredProviders: ["codex"] })).status, "busy");
  await assert.rejects(router.preflight(chat), e => e.code === "writer_locked");
  save("running", "ours");
  await assert.rejects(router.preflight(chat), e => e.code === "source_turn_active");
  const sent = [];
  const queue = new CodingChatQueue({
    dir: path.join(root, "queues"),
    writeRouter: {
      sendTurn: async ({ text }) => { await router.preflight(chat); sent.push(text); }
    }
  });
  t.after(() => queue.close());
  queue.enqueue("one", { requestId: "phone", text: "One" });
  queue.enqueue("one", { requestId: "desktop", text: "Two" });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(queue.list("one").map(v => v.status), ["queued", "queued"]);
  assert.deepEqual(sent, []);
  save("idle", "ours");
  await queue.drain("one");
  assert.deepEqual(sent, ["One", "Two"]);
  assert.equal((await sup.paseoSessionSettings("coding:one")).settings.status, "ready");
  assert.equal((await router.preflight(chat)).runnerKey, "direct");
  // Re-import relabels the original. The stored transfer reference, not
  // an unrelated primary or the current role, identifies the source.
  chat.provenance[0].role = "transcript_backfill";
  Object.assign(chat.executionBinding, {
    transferredFrom: "paseo", transferredExternalRef: "local.agent",
    provider: "antigravity", nativeSessionId: "native-thread"
  });
  fs.writeFileSync(file, JSON.stringify({
    id: "agent", provider: "agy", lastStatus: "running", lastActivityAt: new Date().toISOString(),
    persistence: { sessionId: "plugin:" + JSON.stringify({ data: { conversationId: "native-thread" } }) }
  }));
  assert.equal((await sup.paseoSessionSettings("coding:one")).settings.status, "busy");
  await assert.rejects(router.preflight(chat), e => e.code === "source_turn_active");
  chat.executionBinding.transferredExternalRef = "local.unrelated";
  assert.equal((await router.preflight(chat)).runnerKey, "direct");
});
