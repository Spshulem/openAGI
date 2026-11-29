// Phone and Watch actions on Supervisor cards, through the one hub API:
// - a double tap or a retry after reconnecting is one action (idempotency key);
// - a decision answered, resolved or replaced since the device showed it is
//   refused at send time and nothing is sent;
// - the catch-up on open lists verified outcomes, what the Supervisor did, and
//   decisions new or changed since the owner last looked, never the rest.
// Synthetic fixtures; the stub supervisor records what would have been sent.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFleetRoute } from "../src/fleet/routes.js";
import { buildCatchUp, CatchUpCursor } from "../src/fleet/catch-up.js";
import { actFingerprint, cardRevision, staleReason } from "../src/fleet/act-idempotency.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";

const NOW = Date.parse("2026-11-29T20:00:00.000Z");
const iso = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

function fixture() {
  const questions = [
    { id: "fq_merge", status: "open", kind: "ready", title: "Merge PR #12?", options: ["Merge", "Hold"], createdAt: iso(90), lastAskedAt: iso(90) },
    { id: "fq_items", status: "open", kind: "decision", title: "Two questions", options: [], createdAt: iso(60) }
  ];
  const cards = [
    { id: "fq_merge", questionId: "fq_merge", kind: "merge_ready", needsYou: true, headline: "Merge PR #12?", prRef: "fixture/repo#12", headSha: "abc1234def",
      options: ["Merge", "Hold"], primaryAction: { op: "merge", label: "Merge", value: "merge" }, secondaryAction: { op: "defer", label: "Hold", value: "hold" }, project: "fixture" },
    { id: "fq_items", questionId: "fq_items", kind: "decision", needsYou: true, headline: "Two questions", project: "fixture",
      primaryAction: { op: "review_items", label: "Review 2 questions", value: "fq_items" },
      questionItems: [
        { itemId: "q1", question: "Use staging?", state: { status: "delivered", answer: "Yes" } },
        { itemId: "q2", question: "Ship today?", state: { status: "unanswered", answer: null } }
      ] }
  ];
  const actions = [
    { id: "fa_1", playbook: "precedent:prec_x", status: "sent", detail: "Approved a read-only command, as you did before", threadKey: "paseo:srv.a", at: iso(30) },
    { id: "fa_2", playbook: "review", status: "done", reason: "reviewed 2", at: iso(20) },
    { id: "fa_3", playbook: "owner-answer", status: "sent", detail: "Your answer", at: iso(10) },
    { id: "fa_4", playbook: "resume", status: "done", detail: "Resumed the docs session", at: iso(5) },
    { id: "fa_old", playbook: "resume", status: "done", detail: "Old resume", at: iso(60 * 30) }
  ];
  const activeWork = [
    { id: "aw_done", goal: "Ship the fixture docs", state: "done", outcomeVerified: true, verifiedAt: iso(15), verifiedBy: "owner", prRef: "fixture/repo#9",
      evidenceLinks: [{ kind: "pr", ref: "fixture/repo#9", url: "https://example.test/9", verified: true }] },
    { id: "aw_claimed", goal: "Claimed done but unverified", state: "active", outcomeVerified: false, verifiedAt: null },
    { id: "aw_old", goal: "Long ago", state: "done", outcomeVerified: true, verifiedAt: iso(60 * 40) }
  ];
  return { questions, cards, actions, activeWork, enabled: true };
}

function harness(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-device-actions-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const state = fixture();
  const sent = [];
  const supervisor = {
    dataDir,
    getState: () => ({ ...state, questions: state.questions, cards: state.cards }),
    async getActiveWork() { return { items: state.activeWork }; },
    async actCard(cardId, input) {
      // Like the real supervisor: a closed question is null (the route's 404).
      if (state.questions.find((q) => q.id === cardId)?.status !== "open") return null;
      sent.push({ cardId, ...input });
      await new Promise((r) => setTimeout(r, 15));
      // The action closes the decision, as a real answer does.
      state.questions = state.questions.map((q) => (q.id === cardId ? { ...q, status: "answered" } : q));
      state.cards = state.cards.filter((c) => c.id !== cardId);
      return { ok: true, kind: "answer", status: "sent", delivery: { status: "sent" } };
    }
  };
  const route = createFleetRoute({ supervisor, dataDir });
  const call = (method, p, body) => route(method, p, new URL(`http://localhost${p}`), async () => body);
  return { state, sent, call, dataDir, supervisor };
}

test("every card in state carries a revision, and it ignores wording-only refreshes", async (t) => {
  const h = harness(t);
  const res = await h.call("GET", "/fleet/api/state");
  const merge = res.body.cards.find((c) => c.id === "fq_merge");
  assert.match(merge.revision, /^[0-9a-f]{16}$/);
  const reworded = { ...h.state.cards[0], headline: "Merge PR #12 now?", decisionHeadline: "Merge it?" };
  assert.equal(cardRevision(reworded, h.state.questions[0]), merge.revision);
  assert.notEqual(cardRevision({ ...h.state.cards[0], headSha: "fff0000aaa" }, h.state.questions[0]), merge.revision, "a new PR head is a new decision");
  assert.notEqual(cardRevision(h.state.cards[0], { ...h.state.questions[0], lastAskedAt: iso(1) }), merge.revision, "a new ask is a new decision");
});

test("a double tap and a retry after reconnecting are one action", async (t) => {
  const h = harness(t);
  const revision = (await h.call("GET", "/fleet/api/state")).body.cards.find((c) => c.id === "fq_merge").revision;
  const body = { op: "primary", idempotencyKey: "watch-act-0001-abcdef", expected: { revision, headSha: "abc1234" } };
  const [a, b] = await Promise.all([h.call("POST", "/fleet/api/cards/fq_merge/act", body), h.call("POST", "/fleet/api/cards/fq_merge/act", body)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(h.sent.length, 1, "two concurrent taps send once");
  assert.equal([a.body.duplicate, b.body.duplicate].filter(Boolean).length, 1);
  // Later, after the decision closed: same key gets the first outcome back,
  // not "resolved", and nothing is sent again.
  const retry = await h.call("POST", "/fleet/api/cards/fq_merge/act", body);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.result.status, "sent");
  assert.equal(h.sent.length, 1);
  // Survives a hub restart (a new route over the same data dir).
  const again = await createFleetRoute({ supervisor: h.supervisor, dataDir: h.dataDir })("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => body);
  assert.equal(again.body.duplicate, true);
  assert.equal(h.sent.length, 1);
});

test("the same id with a different action is refused, not run", async (t) => {
  const h = harness(t);
  await h.call("POST", "/fleet/api/cards/fq_merge/act", { op: "primary", idempotencyKey: "phone-act-0002-abcdef" });
  const other = await h.call("POST", "/fleet/api/cards/fq_merge/act", { op: "secondary", idempotencyKey: "phone-act-0002-abcdef" });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, "idempotency_conflict");
  assert.equal(other.body.sent, false);
  assert.equal(h.sent.length, 1);
  const bad = await h.call("POST", "/fleet/api/cards/fq_items/act", { op: "primary", idempotencyKey: "short" });
  assert.equal(bad.status, 400);
});

test("a stale decision is refused at send time with the reason, and nothing is sent", async (t) => {
  const h = harness(t);
  const revision = (await h.call("GET", "/fleet/api/state")).body.cards.find((c) => c.id === "fq_merge").revision;

  // Superseded: the PR moved to a new head since the Watch showed it.
  h.state.cards = h.state.cards.map((c) => (c.id === "fq_merge" ? { ...c, headSha: "9999999aaa" } : c));
  const moved = await h.call("POST", "/fleet/api/cards/fq_merge/act", { op: "primary", idempotencyKey: "watch-act-0003-abcdef", expected: { revision, headSha: "abc1234" } });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, "stale");
  assert.equal(moved.body.reason, "superseded");
  assert.equal(moved.body.sent, false);
  assert.ok(Array.isArray(moved.body.state.cards), "the current state comes back so the device can show the new decision");

  // Answered: the per-question item went out from another device.
  const items = await h.call("POST", "/fleet/api/cards/fq_items/act", {
    op: "answer_items", items: [{ itemId: "q1", answer: "Yes" }], idempotencyKey: "watch-act-0004-abcdef", expected: { itemIds: ["q1"] }
  });
  assert.equal(items.status, 409);
  assert.equal(items.body.reason, "answered");

  // Resolved: closed elsewhere.
  h.state.questions = h.state.questions.map((q) => (q.id === "fq_items" ? { ...q, status: "answered" } : q));
  h.state.cards = h.state.cards.filter((c) => c.id !== "fq_items");
  const gone = await h.call("POST", "/fleet/api/cards/fq_items/act", { op: "answer_items", items: [{ itemId: "q2", answer: "No" }], expected: { itemIds: ["q2"] } });
  assert.equal(gone.status, 409);
  assert.equal(gone.body.reason, "resolved");
  assert.equal(h.sent.length, 0, "no stale action reached the supervisor");

  // A refused (stale) key may be used again once the device re-confirms.
  const fresh = (await h.call("GET", "/fleet/api/state")).body.cards.find((c) => c.id === "fq_merge").revision;
  const retry = await h.call("POST", "/fleet/api/cards/fq_merge/act", { op: "primary", idempotencyKey: "watch-act-0003-abcdef", expected: { revision: fresh } });
  assert.equal(retry.status, 200);
  assert.equal(h.sent.length, 1);
});

test("an old client without expected/idempotencyKey keeps today's behaviour", async (t) => {
  const h = harness(t);
  const res = await h.call("POST", "/fleet/api/cards/fq_merge/act", { op: "primary" });
  assert.equal(res.status, 200);
  const closed = await h.call("POST", "/fleet/api/cards/fq_merge/act", { op: "primary" });
  assert.equal(closed.status, 404, "no expected: the existing 404 for a closed card");
});

test("catch-up lists verified outcomes, Supervisor actions and new decisions, and not what was already seen", async (t) => {
  const h = harness(t);
  const first = buildCatchUp({ state: h.state, activeWork: h.state.activeWork, seen: null, now: NOW });
  assert.deepEqual(first.outcomes.map((o) => o.id), ["aw_done"], "only verified finished outcomes, recent");
  assert.equal(first.outcomes[0].evidence.ref, "fixture/repo#9");
  assert.deepEqual(first.actions.map((a) => a.id), ["fa_4", "fa_1"], "own actions only: no reviews, no owner actions, nothing stale");
  assert.deepEqual(first.decisions.map((d) => d.cardId).sort(), ["fq_items", "fq_merge"]);
  assert.equal(first.decisions.find((d) => d.cardId === "fq_items").openItems, 1);
  assert.match(first.summary, /1 verified finished · 2 handled by Supervisor · 2 decisions need you/);

  // Seen at NOW; ten minutes later nothing changed.
  const second = buildCatchUp({ state: h.state, activeWork: h.state.activeWork, seen: first.seenToken, now: NOW + 10 * 60_000 });
  assert.equal(second.decisions.length, 0);
  assert.equal(second.outcomes.length, 0);
  assert.equal(second.actions.length, 0);
  assert.equal(second.unchangedDecisions, 2);
  assert.match(second.summary, /Nothing new since you last looked\. 2 decisions still waiting/);

  // The merge card gets a new PR head: it is listed again, the other is not.
  const moved = { ...h.state, cards: h.state.cards.map((c) => (c.id === "fq_merge" ? { ...c, headSha: "7777777bbb" } : c)) };
  const third = buildCatchUp({ state: moved, activeWork: h.state.activeWork, seen: first.seenToken, now: NOW + 20 * 60_000 });
  assert.deepEqual(third.decisions.map((d) => d.cardId), ["fq_merge"]);
  assert.equal(third.unchangedDecisions, 1);
});

test("the seen cursor is shared, survives restart and never moves backwards", async (t) => {
  const h = harness(t);
  const res = await h.call("GET", "/fleet/api/catch-up");
  assert.equal(res.status, 200);
  assert.equal(res.body.decisions.length, 2);
  const seen = await h.call("POST", "/fleet/api/catch-up/seen", res.body.seenToken);
  assert.equal(seen.status, 200);
  const after = await createFleetRoute({ supervisor: h.supervisor, dataDir: h.dataDir })("GET", "/fleet/api/catch-up", new URL("http://localhost/fleet/api/catch-up"), async () => null);
  assert.equal(after.body.decisions.length, 0, "the Watch's look counts on the phone too");
  const cursor = new CatchUpCursor({ dataDir: h.dataDir });
  const older = cursor.markSeen({ at: iso(600), revisions: {} });
  assert.equal(older.at, res.body.seenToken.at, "an older look from a slow device does not resurface items");
  assert.equal((await h.call("POST", "/fleet/api/catch-up/seen", { nope: 1 })).status, 400);
});

test("paired phones may read the catch-up and mark it seen; acts stay on the existing card route", () => {
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/catch-up"), true);
  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/catch-up/seen"), true);
  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/cards/fq_merge/act"), true);
});

test("fingerprints and stale reasons are pure", () => {
  assert.equal(actFingerprint("c", { op: "Answer", value: "x" }), actFingerprint("c", { op: "answer", value: "x" }));
  assert.notEqual(actFingerprint("c", { op: "answer", value: "x" }), actFingerprint("c", { op: "answer", value: "y" }));
  assert.equal(
    actFingerprint("c", { op: "answer_items", items: [{ itemId: "b", answer: "2" }, { itemId: "a", answer: "1" }] }),
    actFingerprint("c", { op: "answer_items", items: [{ itemId: "a", answer: "1" }, { itemId: "b", answer: "2" }] })
  );
  assert.equal(staleReason({ cards: [] }, "x", null), null, "no expectation, no check");
});
