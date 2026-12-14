import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("worker state hands off individual live commands and forgets settled or disconnected callbacks", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-handoff-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const dir = path.join(dataDir, "approvals");
  const store = new CodingApprovalStore({ dir });
  const calls = [];
  const raise = command => store.raise({ chatId: "sample", sourceKind: "direct:codex",
    kind: "command", command, title: "Run the relevant check", onResolve: e => calls.push(e) });
  const a = raise("npm test"), b = raise("git status");
  const runtime = { codingDirectRunner: { approvalStore: store },
    codingStore: { getChat: id => ({ chatId: id, title: "Investigate failing checkout" }) } };
  const sup = new FleetSupervisor({ runtime, dataDir, config: { paseo: { enabled: false } } });
  const read = () => sup.getState().questions.filter(q => q.kind === "native-command-handoff");
  const first = read();
  assert.equal(first.length, 2);
  assert.deepEqual(read().map(q => q.id), first.map(q => q.id));
  const q = first.find(q => q.meta.approvalId === a.approvalId);
  assert.equal(q.openChat.chatId, "sample");
  assert.match(q.title, /Investigate failing checkout/);
  assert.match(q.body, /npm test/);
  assert.equal(q.meta.priority, "quiet");
  for (const [urgency, expected] of [["high", "P1"], ["asap", "P0"]]) {
    sup.activeWork.findActiveGoalForThread = () => ({ urgency });
    const cards = sup.getState().cards.filter(c => first.some(f => f.id === c.questionId));
    assert.equal(cards.length, 2);
    for (const c of cards) {
      assert.equal(c.needsYou, true);
      assert.match(c.kindLabel, new RegExp(expected));
      assert.equal(c.primaryAction.op, "open_chat");
      assert.deepEqual(c.extraActions, []);
    }
  }
  assert.equal(q.canReply, false);
  assert.equal(q.answerIn, "agent app");
  assert.equal(await sup.answerQuestion(q.id, "approve"), null);
  assert.equal(calls.length, 0);
  await store.resolve(a.approvalId, { decision: "deny", expectedRevision: 1 });
  assert.deepEqual(calls.map(c => [c.approvalId, c.decision]), [[a.approvalId, "deny"]]);
  assert.deepEqual(read().map(q => q.meta.approvalId), [b.approvalId]);
  runtime.codingDirectRunner.approvalStore = new CodingApprovalStore({ dir });
  assert.equal(runtime.codingDirectRunner.approvalStore.get(b.approvalId).status, "pending");
  assert.deepEqual(read(), []);
});

test("a saved Codex command is expired in the UI after restart and cannot be rebound or replayed", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-callback-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = new CodingApprovalStore({ dir });
  let calls = 0;
  const request = { chatId: "sample", sourceKind: "direct:codex", kind: "command", onResolve: () => { calls += 1; } };
  const card = before.raise(request);
  const bytes = fs.readFileSync(before.filePath, "utf8");
  const restored = new CodingApprovalStore({ dir });
  restored.raise({ ...request, approvalId: card.approvalId });
  assert.deepEqual(restored.list({ status: "pending", projectCommandCallbacks: true }), []);
  const [expired] = restored.list({ status: "expired", projectCommandCallbacks: true });
  assert.equal(expired.approvalId, card.approvalId);
  assert.equal(expired.callbackState, "expired");
  assert.equal(expired.revision, card.revision);
  const result = await restored.resolve(card.approvalId, { decision: "approve" });
  assert.equal(result.error, "approval_handler_unavailable");
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(before.filePath, "utf8"), bytes);

  const { promise, resolve } = Promise.withResolvers();
  const fresh = restored.raise({ ...request, onResolve: () => { calls += 1; return promise; } });
  const first = restored.resolve(fresh.approvalId, { decision: "deny" });
  const duplicate = restored.resolve(fresh.approvalId, { decision: "deny" });
  assert.equal(restored.commandCallbacks().find(row => row.approvalId === fresh.approvalId).state, "resolving");
  assert.deepEqual(restored.liveCodexCommands(), []);
  resolve();
  assert.equal((await first).card.status, "denied");
  assert.equal((await duplicate).alreadyResolved, true);
  assert.equal(calls, 1);
  assert.deepEqual(restored.commandCallbacks().map(row => row.state), ["expired"]);
});
