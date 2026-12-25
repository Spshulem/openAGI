import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { executeApprovedAction } from "../src/approval-executor.js";

function setup(t, { now }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "approval-validity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [{ key: "paseo:s.a", workspace: "amman", title: "Fix billing", lastOwnerAt: null }];
  const sent = [];
  const actions = [];
  const lastThreads = new Map();
  const supervisor = {
    lastThreads,
    getState: () => ({ mode: "auto", enabled: true, questions: [], actions, snapshot: { threads: rows } }),
    sendOwnerMessage: async (key, message) => { sent.push({ key, message }); return { delivery: { status: "sent", route: "paseo", detail: "ok" } }; }
  };
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending"), now: () => now.value });
  const tools = new ToolRegistry();
  tools.bindPendingActions(pendingActions);
  registerFleetTools(tools, supervisor);
  return { rows, sent, actions, lastThreads, pendingActions, runtime: { pendingActions, tools } };
}

test("an unanswered send approval lasts while its chat does, not a fixed ten minutes", async (t) => {
  const now = { value: Date.parse("2026-11-21T10:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Ship it" }, { sessionId: "s1" });
  assert.equal(queued.result.status, "awaiting_confirmation");
  now.value += 3 * 60 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 200);
  assert.deepEqual(h.sent, [{ key: "paseo:s.a", message: "Ship it" }]);
});

test("an approval whose chat is gone or that the owner moved past is retired, not run", async (t) => {
  const now = { value: Date.parse("2026-11-21T10:00:00.000Z") };
  const h = setup(t, { now });
  const first = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Ship it" }, { sessionId: "s1" });
  h.rows[0].lastOwnerAt = new Date(now.value + 60_000).toISOString();
  now.value += 5 * 60_000;
  const moved = await executeApprovedAction(h.runtime, first.result.actionId);
  assert.equal(moved.status, 410);
  assert.match(moved.body.error, /Fix billing has new messages from you since this was asked/);
  assert.equal(h.pendingActions.get(first.result.actionId).status, "expired");

  const second = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Merge it" }, { sessionId: "s1" });
  h.rows.length = 0;
  const gone = await executeApprovedAction(h.runtime, second.result.actionId);
  assert.equal(gone.status, 410);
  assert.match(gone.body.error, /No fleet thread/);
  assert.equal(h.sent.length, 0);
});

// Incident tw_d9544149a037e8c1: the Supervisor's own goal nudge landed in a
// coding agent's chat after the owner's handoff card was raised. Paseo reports that
// nudge as the chat's latest user message (the owner's own turn had scrolled
// out of the read window, so its text is empty), and the approved handoff was
// retired as "the thread changed" and silently dropped.
test("the supervisor's own nudge in the chat does not retire an approved handoff", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration in #outbound" }, { sessionId: "s1" });
  const nudgeAt = new Date(now.value + 11 * 60_000).toISOString();
  h.rows[0].lastOwnerAt = nudgeAt;
  h.rows[0].lastOwnerText = "";
  h.rows[0].meta = { lastSupervisorAt: new Date(Date.parse(nudgeAt) + 800).toISOString() };
  now.value += 60 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 200);
  assert.deepEqual(h.sent, [{ key: "paseo:s.a", message: "Investigate the missing integration in #outbound" }]);
});

test("a supervisor delivery receipt in the journal also counts as the supervisor's write", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  const landedAt = now.value + 11 * 60_000;
  // The reader's own view of the chat (local): its window held no owner turn.
  h.lastThreads.set("paseo:s.a", { key: "paseo:s.a", lastUserAt: new Date(landedAt).toISOString(), lastUserText: "", meta: {} });
  h.actions.push({ threadKey: "paseo:s.a", playbook: "goal-continuation", status: "sent", route: "paseo-send", finishedAt: new Date(landedAt + 3_000).toISOString() });
  now.value += 30 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.sent.length, 1);
});

test("owner words in the chat since the card retire it, raise one fresh card, and say nothing was sent", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const first = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  h.rows[0].lastOwnerAt = new Date(now.value + 60_000).toISOString();
  h.rows[0].lastOwnerText = "actually start with the other vendor";
  // A supervisor stamp at the same moment does not hide the owner's own text.
  h.rows[0].meta = { lastSupervisorAt: h.rows[0].lastOwnerAt };
  now.value += 5 * 60_000;
  const moved = await executeApprovedAction(h.runtime, first.result.actionId);
  assert.equal(moved.status, 410);
  assert.equal(moved.body.notRun, true);
  assert.match(moved.body.error, /Nothing was sent or started/);
  assert.equal(h.sent.length, 0);
  assert.equal(h.pendingActions.get(first.result.actionId).status, "expired");
  const fresh = h.pendingActions.get(moved.body.reraised.actionId);
  assert.equal(fresh.status, "pending");
  assert.notEqual(fresh.id, first.result.actionId);
  assert.deepEqual(fresh.args, h.pendingActions.get(first.result.actionId).args);
  assert.match(moved.body.error, new RegExp(`code ${fresh.confirmCode}`));
  // Durable: a restarted store still holds the fresh card.
  const reloaded = new PendingActionStore({ dir: h.pendingActions.dir, now: () => now.value });
  assert.equal(reloaded.get(fresh.id)?.status, "pending");
  // The fresh yes runs it exactly once; the retired card can never run.
  const ran = await executeApprovedAction(h.runtime, fresh.id);
  assert.equal(ran.status, 200);
  assert.equal(h.sent.length, 1);
  const again = await executeApprovedAction(h.runtime, first.result.actionId);
  assert.equal(again.status, 410);
  assert.equal(h.sent.length, 1);
  assert.equal(h.pendingActions.list({ status: "pending" }).length, 0, "no duplicate card left behind");
});

test("a card whose chat is gone is retired without raising another", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  h.rows.length = 0;
  const gone = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(gone.status, 410);
  assert.equal(gone.body.reraised, undefined);
  assert.equal(h.pendingActions.list({ status: "pending" }).length, 0);
});

// Review fix (#350): a remote snapshot row carries no owner text, so a
// supervisor delivery receipt near an owner turn must not hide that turn.
test("on a remote row, a nearby delivery receipt does not hide the owner's turn", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  const ownerAt = now.value + 10 * 60_000;
  h.rows[0].lastOwnerAt = new Date(ownerAt).toISOString();
  h.actions.push({ threadKey: "paseo:s.a", playbook: "goal-continuation", status: "sent", route: "paseo-send", finishedAt: new Date(ownerAt + 30_000).toISOString() });
  now.value += 30 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 410, "fails closed: a fresh yes is needed");
  assert.equal(h.sent.length, 0);
});

test("on a remote row, the reader's own supervisor stamp still identifies the supervisor's write", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  const nudgeAt = now.value + 10 * 60_000;
  h.rows[0].lastOwnerAt = new Date(nudgeAt).toISOString();
  // Its reader had no owner text for that turn.
  h.rows[0].lastOwnerBy = "unattributed";
  h.rows[0].lastSupervisorAt = new Date(nudgeAt + 600).toISOString();
  now.value += 30 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.sent.length, 1);
});

// Review fix (#350): approval raised at 18:00, a supervisor nudge at
// 18:01:00, the owner's correction at 18:01:02. The stamp is two seconds
// from the owner's turn, but the reader saw the owner write it.
test("on a remote row, an owner turn just after a supervisor nudge still needs a fresh yes", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  h.rows[0].lastSupervisorAt = new Date(now.value + 60_000).toISOString();
  h.rows[0].lastOwnerAt = new Date(now.value + 62_000).toISOString();
  h.rows[0].lastOwnerBy = "owner";
  now.value += 5 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 410);
  assert.equal(ran.body.notRun, true);
  assert.equal(h.sent.length, 0);
  assert.equal(h.pendingActions.get(ran.body.reraised.actionId)?.status, "pending");
});

test("a remote row with no attribution (an older computer) is presumed the owner's, even beside a stamp", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  const at = now.value + 10 * 60_000;
  h.rows[0].lastOwnerAt = new Date(at).toISOString();
  h.rows[0].lastSupervisorAt = new Date(at + 600).toISOString();
  now.value += 30 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 410, "fails closed: asked again, never sent past it");
  assert.equal(h.sent.length, 0);
});

// Review fix (#350): the local reader saw an empty-text turn that a journal
// receipt shows is the supervisor's; the snapshot row repeats that turn's
// time without text. The row is the same turn, so it does not re-raise.
test("the snapshot row for the reader's own turn does not overrule the reader's receipt attribution", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate the missing integration" }, { sessionId: "s1" });
  const landedAt = new Date(now.value + 11 * 60_000).toISOString();
  h.lastThreads.set("paseo:s.a", { key: "paseo:s.a", lastUserAt: landedAt, lastUserText: "", meta: {} });
  h.rows[0].lastOwnerAt = landedAt;
  h.actions.push({ threadKey: "paseo:s.a", playbook: "goal-continuation", status: "sent", route: "paseo-send", finishedAt: new Date(Date.parse(landedAt) + 3_000).toISOString() });
  now.value += 30 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.sent.length, 1);
});

// Review fix (#350): a card denied on another surface while its check runs
// is not raised again.
test("a card denied elsewhere during the validity check is not raised again", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.a", message: "Investigate" }, { sessionId: "s1" });
  h.rows[0].lastOwnerAt = new Date(now.value + 60_000).toISOString();
  h.rows[0].lastOwnerText = "never mind";
  const check = h.runtime.tools.approvalVerdict.bind(h.runtime.tools);
  h.runtime.tools.approvalVerdict = async (action) => {
    h.pendingActions.decide(action.id, { decision: "deny", decidedBy: "owner:dashboard" });
    return check(action);
  };
  now.value += 5 * 60_000;
  const ran = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(ran.status, 410);
  assert.equal(ran.body.reraised, undefined);
  assert.equal(h.pendingActions.get(queued.result.actionId).status, "denied");
  assert.equal(h.pendingActions.list({ status: "pending" }).length, 0);
  assert.equal(h.sent.length, 0);
});

// Review fix (#350): a chat card raised again keeps the owner's instruction,
// so approving the fresh code still carries the rest of the request.
test("a re-raised chat card keeps the owner's instruction", async (t) => {
  const now = { value: Date.parse("2026-11-22T18:00:00.000Z") };
  const h = setup(t, { now });
  const card = h.pendingActions.enqueue({ toolName: "fleet_send_message", args: { key: "paseo:s.a", name: "amman", message: "Send plan A" }, context: { sessionId: "s1" },
    summary: "Send plan A", mode: "chat", ownerIntent: "Send the plan to amman, then to the iOS chat" });
  h.rows[0].lastOwnerAt = new Date(now.value + 60_000).toISOString();
  h.rows[0].lastOwnerText = "also mention the deadline";
  now.value += 5 * 60_000;
  const moved = await executeApprovedAction(h.runtime, card.id);
  assert.equal(moved.status, 410);
  assert.equal(h.pendingActions.ownerIntentFor(moved.body.reraised.actionId), "Send the plan to amman, then to the iOS chat");
});

function setupRichFleet(t, { now }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "approval-state-valid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [{
    key: "paseo:s.sales",
    workspace: "sales",
    title: "Sales v2.1 recut",
    lastOwnerAt: null,
    lastAgentAt: new Date(now.value - 60_000).toISOString(),
    prompt: { stateId: "0123456789abcdef" },
    pr: { ref: "buildbetter-app/bb-website#366", state: "OPEN", head: "aaaaaaa1111111" }
  }];
  const questions = [{
    id: "fq_sales",
    status: "open",
    kind: "agent-ask",
    threadKey: "paseo:s.sales",
    title: "Sales v2.1 recut choices",
    options: ["drop BoB", "keep BoB"]
  }, {
    id: "fq_merge",
    status: "open",
    kind: "ready",
    threadKey: "paseo:s.sales",
    prRef: "buildbetter-app/bb-website#366",
    prHead: "aaaaaaa1111111",
    title: "bb-website #366 ready"
  }];
  const cards = [
    {
      id: "fq_sales",
      questionId: "fq_sales",
      threadKey: "paseo:s.sales",
      headline: "Sales v2.1 recut choices",
      primaryAction: { op: "answer", label: "drop BoB", value: "drop BoB" }
    },
    {
      id: "fq_merge",
      questionId: "fq_merge",
      threadKey: "paseo:s.sales",
      prRef: "buildbetter-app/bb-website#366",
      prHead: "aaaaaaa1111111",
      headline: "bb-website #366 ready",
      primaryAction: { op: "merge", label: "Merge #366", value: "buildbetter-app/bb-website#366" }
    }
  ];
  const calls = { acted: [], batched: [], clicked: [], sent: [] };
  const supervisor = {
    lastThreads: new Map(),
    getState: () => ({ mode: "auto", enabled: true, questions, cards, actions: [], snapshot: { threads: rows }, preferences: {} }),
    sendOwnerMessage: async (key, message) => { calls.sent.push({ key, message }); return { delivery: { status: "sent", route: "paseo", detail: "ok" } }; },
    actCard: async (cardId, opts) => { calls.acted.push({ cardId, opts }); return { ok: true }; },
    batchActCards: async (opts) => { calls.batched.push(opts); return { ok: true }; },
    clickThread: async (key, label, opts) => { calls.clicked.push({ key, label, opts }); return { delivery: { status: "sent", route: "paseo", detail: "clicked" } }; },
    screenThread: async () => ({ status: "ok" })
  };
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending"), now: () => now.value });
  const tools = new ToolRegistry();
  tools.bindPendingActions(pendingActions);
  registerFleetTools(tools, supervisor);
  return { rows, questions, cards, calls, pendingActions, runtime: { pendingActions, tools } };
}

test("fleet_act_card approval survives 48 hours when nothing moved", async (t) => {
  const now = { value: Date.parse("2026-12-20T10:00:00.000Z") };
  const h = setupRichFleet(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_act_card", { cardId: "fq_sales", op: "primary" }, { sessionId: "sup" });
  assert.equal(queued.result.status, "awaiting_confirmation");
  assert.equal(h.pendingActions.get(queued.result.actionId).expiresAt, null);

  now.value += 48 * 60 * 60_000;
  const reloaded = new PendingActionStore({ dir: h.pendingActions.dir, now: () => now.value });
  assert.equal(reloaded.get(queued.result.actionId)?.status, "pending");

  const ran = await executeApprovedAction({ pendingActions: reloaded, tools: h.runtime.tools }, queued.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.calls.acted.length, 1);
  assert.equal(h.calls.acted[0].cardId, "fq_sales");
});

test("fleet_act_card still runs when open after an agent reply; retires cleanly when closed", async (t) => {
  const now = { value: Date.parse("2026-12-20T10:00:00.000Z") };
  const h = setupRichFleet(t, { now });
  const first = await h.runtime.tools.invoke("fleet_act_card", { cardId: "fq_sales", op: "primary" }, { sessionId: "sup" });
  h.rows[0].lastAgentAt = new Date(now.value + 120_000).toISOString();
  now.value += 30 * 60_000;
  const ran = await executeApprovedAction(h.runtime, first.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.calls.acted.length, 1);

  // Closing the card retires a pending approval cleanly without re-raising.
  const second = await h.runtime.tools.invoke("fleet_act_card", { cardId: "fq_sales", op: "primary" }, { sessionId: "sup" });
  h.cards.splice(0, 1);
  h.questions[0].status = "resolved";
  const closed = await executeApprovedAction(h.runtime, second.result.actionId);
  assert.equal(closed.status, 410);
  assert.match(closed.body.error, /no longer open/i);
  assert.equal(closed.body.reraised, undefined);
  assert.equal(h.calls.acted.length, 1);
});

test("fleet_act_card merge approval detects changed PR head SHA and already-merged PRs", async (t) => {
  const now = { value: Date.parse("2026-12-20T10:00:00.000Z") };
  const h = setupRichFleet(t, { now });
  const first = await h.runtime.tools.invoke("fleet_act_card", { cardId: "fq_merge", op: "primary" }, { sessionId: "sup" });
  h.cards[1].prHead = "bbbbbbb2222222";
  h.questions[1].prHead = "bbbbbbb2222222";
  h.rows[0].pr.head = "bbbbbbb2222222";
  const shifted = await executeApprovedAction(h.runtime, first.result.actionId);
  assert.equal(shifted.status, 410);
  assert.match(shifted.body.error, /moved to commit bbbbbbb/i);
  assert.ok(shifted.body.reraised?.code);
  assert.equal(h.calls.acted.length, 0);

  h.rows[0].pr.state = "MERGED";
  const already = await executeApprovedAction(h.runtime, shifted.body.reraised.actionId);
  assert.equal(already.status, 410);
  assert.match(already.body.error, /already merged/i);
  assert.equal(already.body.reraised, undefined);
});

test("fleet_send_message still sends on approve after an agent posts a reply if the thread is still alive", async (t) => {
  const now = { value: Date.parse("2026-12-20T10:00:00.000Z") };
  const h = setupRichFleet(t, { now });
  const queued = await h.runtime.tools.invoke("fleet_send_message", { key: "paseo:s.sales", message: "Ship it" }, { sessionId: "sup" });
  h.rows[0].lastAgentAt = new Date(now.value + 90_000).toISOString();
  now.value += 30 * 60_000;
  const res = await executeApprovedAction(h.runtime, queued.result.actionId);
  assert.equal(res.status, 200);
  assert.equal(h.calls.sent.length, 1);
  assert.equal(h.calls.sent[0].message, "Ship it");
});

test("fleet_click survives 12 hours when stateId is unchanged and retires when stateId changes", async (t) => {
  const now = { value: Date.parse("2026-12-20T10:00:00.000Z") };
  const h = setupRichFleet(t, { now });
  const okClick = await h.runtime.tools.invoke("fleet_click", { key: "paseo:s.sales", label: "Allow", stateId: "0123456789abcdef" }, { sessionId: "sup" });
  now.value += 12 * 60 * 60_000;
  const ran = await executeApprovedAction(h.runtime, okClick.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.calls.clicked.length, 1);

  const staleClick = await h.runtime.tools.invoke("fleet_click", { key: "paseo:s.sales", label: "Allow", stateId: "0123456789abcdef" }, { sessionId: "sup" });
  h.rows[0].prompt.stateId = "fedcba9876543210";
  const blocked = await executeApprovedAction(h.runtime, staleClick.result.actionId);
  assert.equal(blocked.status, 410);
  assert.match(blocked.body.error, /permission prompt.*changed or cleared/i);
  assert.equal(h.calls.clicked.length, 1);
});

test("fleet_batch_cards survives 24 hours when unchanged and retires when a target moved or all closed", async (t) => {
  const now = { value: Date.parse("2026-12-20T10:00:00.000Z") };
  const h = setupRichFleet(t, { now });
  const batchOk = await h.runtime.tools.invoke("fleet_batch_cards", { op: "dismiss", cardIds: ["fq_sales"] }, { sessionId: "sup" });
  now.value += 24 * 60 * 60_000;
  const ran = await executeApprovedAction(h.runtime, batchOk.result.actionId);
  assert.equal(ran.status, 200);
  assert.equal(h.calls.batched.length, 1);

  const batchMove = await h.runtime.tools.invoke("fleet_batch_cards", { op: "merge", cardIds: ["fq_merge"] }, { sessionId: "sup" });
  h.cards[1].prHead = "ccccccc3333333";
  h.questions[1].prHead = "ccccccc3333333";
  h.rows[0].pr.head = "ccccccc3333333";
  const moved = await executeApprovedAction(h.runtime, batchMove.result.actionId);
  assert.equal(moved.status, 410);
  assert.match(moved.body.error, /moved since this batch was asked/i);
  assert.ok(moved.body.reraised?.code);

  h.cards.length = 0;
  h.questions.forEach((q) => { q.status = "resolved"; });
  const gone = await executeApprovedAction(h.runtime, moved.body.reraised.actionId);
  assert.equal(gone.status, 410);
  assert.match(gone.body.error, /None of those decision cards are still open/i);
  assert.equal(gone.body.reraised, undefined);
});
