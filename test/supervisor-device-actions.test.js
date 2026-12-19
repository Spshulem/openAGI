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
import { buildCatchUp, CatchUpCursor, catchUpActionsAfter } from "../src/fleet/catch-up.js";
import { actFingerprint, cardRevision, staleReason } from "../src/fleet/act-idempotency.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";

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
    // The fixture's clock: the catch-up's 24 h first look is read from it,
    // not from the wall clock (the fixture's times are fixed).
    now: () => NOW,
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
  const reorderedOptions = { ...h.state.cards[0], options: ["Hold", "Merge"] };
  assert.equal(cardRevision(reorderedOptions, h.state.questions[0]), merge.revision,
    "reordering the same choices for recommendation highlighting is presentation-only");
  assert.notEqual(cardRevision({ ...h.state.cards[0], headSha: "fff0000aaa" }, h.state.questions[0]), merge.revision, "a new PR head is a new decision");
  assert.equal(cardRevision(h.state.cards[0], { ...h.state.questions[0], lastAskedAt: iso(1), scanAskedAt: iso(1) }), merge.revision,
    "a routine rescan of the same ask is the same decision");
  assert.notEqual(cardRevision(h.state.cards[0], { ...h.state.questions[0], askedHead: "fff0000" }), merge.revision, "re-asked at a new head");
  assert.notEqual(cardRevision(h.state.cards[0], { ...h.state.questions[0], createdAt: iso(1) }), merge.revision, "a new ask is a new decision");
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
  assert.deepEqual(first.actions.map((a) => a.id), ["fa_1", "fa_4"], "own actions only, oldest first: no reviews, no owner actions, nothing stale");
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

test("a catch-up cut off at its limit marks only what it showed as seen", () => {
  const cards = Array.from({ length: 25 }, (_, i) => ({ id: `fq_${i}`, questionId: `fq_${i}`, kind: "decision", needsYou: true, headline: `Decision ${i}` }));
  const questions = cards.map((c) => ({ id: c.id, status: "open", createdAt: iso(5) }));
  const first = buildCatchUp({ state: { cards, questions }, seen: null, now: NOW });
  assert.equal(first.decisions.length, 20);
  assert.equal(Object.keys(first.seenToken.revisions).length, 20, "only the 20 shown");
  const second = buildCatchUp({ state: { cards, questions }, seen: first.seenToken, now: NOW + 60_000 });
  assert.deepEqual(second.decisions.map((d) => d.cardId).sort(), ["fq_20", "fq_21", "fq_22", "fq_23", "fq_24"], "the rest are still listed");
  assert.equal(second.unchangedDecisions, 20);
  const third = buildCatchUp({ state: { cards, questions }, seen: second.seenToken, now: NOW + 120_000 });
  assert.equal(third.decisions.length, 0);
  assert.equal(third.unchangedDecisions, 25, "what was seen before stays seen");
});

test("verified outcomes are found even behind many unfinished goals", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-aw-verified-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = new ActiveWorkManager({ dir, now: () => NOW });
  for (let i = 0; i < 70; i += 1) work.trackWork({ project: "fixture", goal: `Unfinished goal ${i}`, nextAction: "keep going" });
  work.trackWork({ project: "fixture", goal: "Ship the verified fixture", confirmDone: true });
  const ranked = work.getActiveWork({ limit: 60, includeDone: true }).items;
  assert.ok(!ranked.some((it) => it.goal === "Ship the verified fixture"), "the ranked window can miss done work (the bug)");
  const verified = work.getActiveWork({ limit: 60, includeDone: true, verifiedOnly: true }).items;
  assert.deepEqual(verified.map((it) => it.goal), ["Ship the verified fixture"]);
  assert.equal(verified[0].outcomeVerified, true);
});

test("catch-up and outcome alerts ask for verified outcomes directly", async (t) => {
  const h = harness(t);
  const asked = [];
  h.supervisor.getActiveWork = async (options) => { asked.push(options); return { items: h.state.activeWork }; };
  await h.call("GET", "/fleet/api/catch-up");
  assert.equal(asked[0].verifiedOnly, true);
});

test("on a main, the decision guard is checked by the fleet computer, which owns the decision", async (t) => {
  // The fleet computer: the stub supervisor behind the real capability.
  const computer = harness(t);
  const capability = createFleetCapability(computer.supervisor);
  const forwarded = [];
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, cap, op, payload) => {
    if (payload?.method === "POST") forwarded.push(payload.body);
    return capability.invoke(op, payload);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-computer" });
  const main = createFleetRoute({ supervisor: remote, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "openagi-main-")) });
  const post = (p, body) => main("POST", p, new URL(`http://localhost${p}`), async () => body);
  await remote.refresh();
  const shown = (await main("GET", "/fleet/api/state", new URL("http://localhost/fleet/api/state"), async () => null)).body.cards.find((c) => c.id === "fq_merge");

  // The computer changes the decision after the main's last refresh: the
  // main's copy still has the old revision.
  computer.state.cards = computer.state.cards.map((c) => (c.id === "fq_merge" ? { ...c, primaryAction: { op: "merge", label: "Merge to prod", value: "merge-prod" } } : c));
  const res = await post("/fleet/api/cards/fq_merge/act", { op: "primary", idempotencyKey: "phone-act-remote-0001", expected: { revision: shown.revision } });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, "stale");
  assert.equal(res.body.reason, "superseded");
  assert.equal(res.body.sent, false);
  assert.deepEqual(forwarded.at(-1).expected, { revision: shown.revision }, "the guard went to the computer");
  assert.equal(computer.sent.length, 0, "nothing ran on the fleet computer");
});

test("an action refused before anything was sent can be retried with the same key", async (t) => {
  const h = harness(t);
  let refuse = true;
  const real = h.supervisor.actCard;
  h.supervisor.actCard = async (cardId, input) => {
    if (refuse) return { ok: false, kind: "reply", status: "blocked", outcome: "refused", detail: "Fleet computer unreachable; nothing was sent." };
    return real(cardId, input);
  };
  const body = { op: "primary", idempotencyKey: "watch-act-refused-0001" };
  const first = await h.call("POST", "/fleet/api/cards/fq_merge/act", body);
  assert.equal(first.status, 200);
  assert.equal(first.body.result.outcome, "refused");
  refuse = false;
  const again = await h.call("POST", "/fleet/api/cards/fq_merge/act", body);
  assert.notEqual(again.body.duplicate, true, "a refusal is not replayed");
  assert.equal(again.body.result.status, "sent");
  assert.equal(h.sent.length, 1);
  // An error whose effect is unknown is kept: never run twice.
  h.supervisor.actCard = async () => ({ ok: false, kind: "error", status: "blocked", detail: "It may or may not have taken effect." });
  const unsure = { op: "primary", idempotencyKey: "watch-act-unsure-0001" };
  await h.call("POST", "/fleet/api/cards/fq_items/act", unsure);
  assert.equal((await h.call("POST", "/fleet/api/cards/fq_items/act", unsure)).body.duplicate, true);
});

test("more outcomes and actions than one look shows are paged, never skipped", () => {
  const activeWork = Array.from({ length: 13 }, (_, i) => ({ id: `aw_${i}`, goal: `Goal ${i}`, state: "done", outcomeVerified: true, verifiedAt: iso(60 - i) }));
  const actions = Array.from({ length: 12 }, (_, i) => ({ id: `fa_${i}`, playbook: "resume", status: "done", detail: `Resumed ${i}`, at: iso(50 - i) }));
  const cursor = new CatchUpCursor();
  const look = (n) => buildCatchUp({ state: { cards: [], questions: [], actions }, activeWork, seen: cursor.read(), now: NOW + n * 60_000 });
  const first = look(0);
  assert.deepEqual(first.outcomes.map((o) => o.id), Array.from({ length: 10 }, (_, i) => `aw_${i}`), "oldest unseen first");
  assert.equal(first.moreOutcomes, 3);
  assert.equal(first.moreActions, 2);
  cursor.markSeen(first.seenToken);
  const second = look(1);
  assert.deepEqual(second.outcomes.map((o) => o.id), ["aw_10", "aw_11", "aw_12"]);
  assert.deepEqual(second.actions.map((a) => a.id), ["fa_10", "fa_11"]);
  assert.equal(second.moreOutcomes, 0);
  cursor.markSeen(second.seenToken);
  const third = look(2);
  assert.equal(third.outcomes.length + third.actions.length, 0, "nothing repeated");
});

test("a catch-up taken while Active Work cannot be read keeps the outcome cursor", async (t) => {
  // The harness pins the route's clock to the fixture's NOW (supervisor.now),
  // so aw_done stays inside the 24 h first look on any calendar date.
  const h = harness(t);
  h.supervisor.getActiveWork = async () => { throw new Error("fleet computer unreachable"); };
  const offline = await h.call("GET", "/fleet/api/catch-up");
  assert.equal(offline.body.outcomesUnavailable, true);
  assert.equal(offline.body.outcomes.length, 0);
  await h.call("POST", "/fleet/api/catch-up/seen", offline.body.seenToken);
  h.supervisor.getActiveWork = async () => ({ items: h.state.activeWork });
  const back = await h.call("GET", "/fleet/api/catch-up");
  assert.deepEqual(back.body.outcomes.map((o) => o.id), ["aw_done"], "the outcome verified meanwhile still shows");
  assert.equal(back.body.outcomesUnavailable, undefined);
});

test("a remote merge the computer may have run keeps its key: a retry never runs it twice", async (t) => {
  const computer = harness(t);
  const capability = createFleetCapability(computer.supervisor);
  let posts = 0;
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, cap, op, payload) => {
    if (payload?.method === "POST") {
      posts += 1;
      throw Object.assign(new Error("fleet request timed out"), { nodeAcknowledged: true });
    }
    return capability.invoke(op, payload);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-computer" });
  const main = createFleetRoute({ supervisor: remote, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "openagi-main-amb-")) });
  await remote.refresh();
  const body = { op: "primary", idempotencyKey: "phone-act-ambiguous-01" };
  const first = await main("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => body);
  assert.equal(first.body.result.outcome, "ambiguous");
  const again = await main("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => body);
  assert.equal(again.body.duplicate, true);
  assert.equal(posts, 1, "dispatched once");
});

test("a question reworded or given other choices is a new decision", () => {
  const card = { id: "fq_q", questionId: "fq_q", kind: "decision", questionItems: [
    { itemId: "database", question: "**Database:** Should we use PostgreSQL, or MySQL?", choices: ["PostgreSQL", "MySQL"], state: { status: "unanswered" } }] };
  const changed = { ...card, questionItems: [{ ...card.questionItems[0], question: "**Database:** Should we use Redis, or SQLite?", choices: ["Redis", "SQLite"] }] };
  const answered = { ...card, questionItems: [{ ...card.questionItems[0], state: { status: "delivered", answer: "MySQL" } }] };
  assert.notEqual(cardRevision(changed), cardRevision(card));
  assert.equal(cardRevision(answered), cardRevision(card), "answering is not a new decision");
});

test("paging never skips entries that share a time at the boundary", () => {
  const same = iso(30);
  const activeWork = Array.from({ length: 11 }, (_, i) => ({ id: `aw_${String(i).padStart(2, "0")}`, goal: `G${i}`, state: "done", outcomeVerified: true, verifiedAt: same }));
  const cursor = new CatchUpCursor();
  const first = buildCatchUp({ state: { cards: [], questions: [], actions: [] }, activeWork, seen: cursor.read(), now: NOW });
  assert.equal(first.outcomes.length, 10);
  assert.equal(first.moreOutcomes, 1);
  cursor.markSeen(first.seenToken);
  const second = buildCatchUp({ state: { cards: [], questions: [], actions: [] }, activeWork, seen: cursor.read(), now: NOW + 60_000 });
  assert.deepEqual(second.outcomes.map((o) => o.id), ["aw_10"]);
  cursor.markSeen(second.seenToken);
  assert.equal(buildCatchUp({ state: { cards: [], questions: [], actions: [] }, activeWork, seen: cursor.read(), now: NOW + 120_000 }).outcomes.length, 0);
});

test("judge verdicts are not reported as actions, and executions are dated when they ran", () => {
  const actions = [
    { id: "fa_judge", kind: "judge", playbook: "resume", status: "done", reason: "wait: agent is busy", at: iso(20) },
    { id: "fa_exec", playbook: "precedent:prec_1", status: "sent", detail: "Approved, as you did before", at: iso(60 * 3), finishedAt: iso(10) }
  ];
  const seenBeforeRun = { at: iso(60), outcomesAt: iso(60), actionsAt: iso(60), revisions: {} };
  const catchUp = buildCatchUp({ state: { cards: [], questions: [], actions }, seen: seenBeforeRun, now: NOW });
  assert.deepEqual(catchUp.actions.map((a) => a.id), ["fa_exec"], "proposed before the look, run after it: listed; the judge record is not");
});

test("a hub restart in the middle of an act never runs it again", async (t) => {
  const h = harness(t);
  let calls = 0;
  h.supervisor.actCard = async () => { calls += 1; return new Promise(() => {}); };
  const body = { op: "primary", idempotencyKey: "watch-act-restart-001" };
  void h.call("POST", "/fleet/api/cards/fq_merge/act", body);
  await new Promise((r) => setTimeout(r, 20));
  // The hub restarts: a new route over the same data dir.
  const after = await createFleetRoute({ supervisor: h.supervisor, dataDir: h.dataDir })("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => body);
  assert.equal(after.status, 200);
  assert.equal(after.body.duplicate, true);
  assert.equal(after.body.result.outcome, "ambiguous", "unconfirmed, never re-run");
  assert.equal(calls, 1);
});

test("on a main the key travels to the fleet computer with the act", async (t) => {
  const computer = harness(t);
  const capability = createFleetCapability(computer.supervisor);
  const forwarded = [];
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, cap, op, payload) => {
    if (payload?.method === "POST") forwarded.push(payload.body);
    return capability.invoke(op, payload);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-computer" });
  const main = createFleetRoute({ supervisor: remote, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "openagi-main-key-")) });
  await remote.refresh();
  await main("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => ({ op: "primary", idempotencyKey: "phone-act-forward-01" }));
  assert.equal(forwarded.at(-1).idempotencyKey, "phone-act-forward-01");
});

test("more verified outcomes than one window are all shown across looks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-aw-many-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.now() - 60 * 60_000;
  const work = new ActiveWorkManager({ dir, now: () => clock });
  for (let i = 0; i < 61; i += 1) { clock += 1000; work.trackWork({ project: "fixture", goal: `Verified ${i}`, confirmDone: true }); }
  const h = harness(t);
  h.supervisor.getActiveWork = async (options) => work.getActiveWork(options);
  const shown = new Set();
  for (let look = 0; look < 10; look += 1) {
    const res = await h.call("GET", "/fleet/api/catch-up");
    for (const o of res.body.outcomes) shown.add(o.goal);
    await h.call("POST", "/fleet/api/catch-up/seen", res.body.seenToken);
    if (!res.body.outcomes.length) break;
  }
  assert.equal(shown.size, 61, "none skipped");
});

test("a goal verified while the outcome read was on its way is shown next time", async (t) => {
  const h = harness(t);
  const items = [];
  h.supervisor.getActiveWork = async () => {
    const answer = structuredClone(items);
    // Verified on the computer after it answered, before the answer arrived.
    items.push({ id: "aw_late", goal: "Verified during the read", state: "done", outcomeVerified: true, verifiedAt: new Date(Date.now() - 1000).toISOString() });
    await new Promise((r) => setTimeout(r, 30));
    return { items: answer };
  };
  const first = await h.call("GET", "/fleet/api/catch-up");
  assert.equal(first.body.outcomes.length, 0);
  await h.call("POST", "/fleet/api/catch-up/seen", first.body.seenToken);
  h.supervisor.getActiveWork = async () => ({ items });
  const next = await h.call("GET", "/fleet/api/catch-up");
  assert.deepEqual(next.body.outcomes.map((o) => o.id), ["aw_late"]);
});

test("more verified outcomes than one window, all verified at the same moment, are all shown", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-aw-tied-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = Date.now() - 30 * 60_000;
  const work = new ActiveWorkManager({ dir, now: () => clock });
  for (let i = 0; i < 61; i += 1) work.trackWork({ project: "fixture", goal: `Tied ${i}`, confirmDone: true });
  const verifiedAt = new Set(work.getActiveWork({ includeDone: true, verifiedOnly: true, limit: 100 }).items.map((it) => it.verifiedAt));
  assert.equal(verifiedAt.size, 1, "all share one verification time");
  const h = harness(t);
  h.supervisor.getActiveWork = async (options) => work.getActiveWork(options);
  const shown = [];
  for (let look = 0; look < 12; look += 1) {
    const res = await h.call("GET", "/fleet/api/catch-up");
    shown.push(...res.body.outcomes.map((o) => o.goal));
    await h.call("POST", "/fleet/api/catch-up/seen", res.body.seenToken);
    if (!res.body.outcomes.length) break;
  }
  assert.equal(new Set(shown).size, 61, "none skipped");
  assert.equal(shown.length, 61, "none repeated");
});

test("Active Work pages verified outcomes by time, then id", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-aw-after-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = Date.now() - 30 * 60_000;
  const work = new ActiveWorkManager({ dir, now: () => clock });
  for (let i = 0; i < 5; i += 1) work.trackWork({ project: "fixture", goal: `Same time ${i}`, confirmDone: true });
  const since = new Date(clock).toISOString();
  const all = work.getActiveWork({ includeDone: true, verifiedOnly: true, verifiedSince: since, limit: 10 }).items;
  assert.equal(all.length, 5, "without an id the time itself is included");
  const ids = all.map((it) => it.id);
  assert.deepEqual(ids, [...ids].sort(), "oldest first, then by id");
  const rest = work.getActiveWork({ includeDone: true, verifiedOnly: true, verifiedSince: since, verifiedAfterId: ids[1], limit: 10 }).items;
  assert.deepEqual(rest.map((it) => it.id), ids.slice(2));
});

test("on a main the outcome cursor (time and id) reaches the fleet computer's Active Work", async (t) => {
  const computer = harness(t);
  const asked = [];
  computer.supervisor.getActiveWork = async (options) => { asked.push(options); return { items: [] }; };
  const capability = createFleetCapability(computer.supervisor);
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, cap, op, payload) => capability.invoke(op, payload) } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-computer" });
  await remote.getActiveWork({ includeDone: true, verifiedOnly: true, verifiedSince: "2026-11-29T12:00:00.000Z", verifiedAfterId: "aw_tied_10", limit: 60 });
  // (The capability also reads the full Active Work for its mirror.)
  const read = asked.find((options) => options?.verifiedOnly);
  assert.equal(read?.verifiedSince, "2026-11-29T12:00:00.000Z");
  assert.equal(read?.verifiedAfterId, "aw_tied_10");
});

test("a card act still running when the phone would give up is answered as still running, and is never run twice", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-act-deadline-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // The route's answer timer is unref'd (a daemon's server keeps it alive).
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const state = fixture();
  const calls = [];
  let finish;
  const supervisor = {
    dataDir,
    getState: () => ({ ...state }),
    async actCard(cardId, input) {
      calls.push({ cardId, ...input });
      await new Promise((resolve) => { finish = resolve; });
      return { ok: true, kind: "merge", status: "merged", message: "Merged pull request." };
    }
  };
  const route = createFleetRoute({ supervisor, dataDir, actAnswerMs: 30 });
  const post = (body) => route("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => body);
  const first = await post({ op: "primary", idempotencyKey: "phone-slow-merge-01" });
  // Before the phone's own timeout: a structured 200, may go through.
  assert.equal(first.status, 200);
  assert.equal(first.body.result.outcome, "ambiguous");
  assert.equal(first.body.result.stillRunning, true);
  assert.equal(first.body.result.delivery.outcome, "ambiguous");
  assert.match(first.body.result.detail, /not resent automatically/);
  assert.equal(calls.length, 1);
  // The phone asks again with the same key while it still runs: the same
  // act, not a second merge.
  const again = post({ op: "primary", idempotencyKey: "phone-slow-merge-01" });
  finish();
  const replay = await again;
  assert.equal(calls.length, 1, "never run twice");
  assert.equal(replay.body.result.status, "merged");
  // And after it finished, the real outcome.
  const later = await post({ op: "primary", idempotencyKey: "phone-slow-merge-01" });
  assert.equal(later.body.result.status, "merged");
  assert.equal(later.body.duplicate, true);
  assert.equal(calls.length, 1);
});

test("the fleet computer answers its main in full; only the device-facing route answers early", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-act-deadline-remote-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // The route's answer timer is unref'd (a daemon's server keeps it alive).
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const state = fixture();
  const supervisor = {
    dataDir,
    getState: () => ({ ...state }),
    async actCard() {
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true, kind: "answer", status: "sent", delivery: { status: "sent", outcome: "delivered" } };
    }
  };
  const route = createFleetRoute({ supervisor, dataDir, actAnswerMs: 20 });
  const res = await route("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => ({ op: "primary" }), { remote: true });
  assert.equal(res.body.result.status, "sent");
  assert.equal(res.body.result.stillRunning, undefined);
});

test("a card act that fails after the early answer is still logged with a ref", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-act-deadline-err-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // The route's answer timer is unref'd (a daemon's server keeps it alive).
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const state = fixture();
  let fail;
  const supervisor = {
    dataDir,
    getState: () => ({ ...state }),
    actCard: () => new Promise((_, reject) => { fail = reject; })
  };
  const logged = [];
  const original = console.error;
  console.error = (line) => logged.push(String(line));
  t.after(() => { console.error = original; });
  const route = createFleetRoute({ supervisor, dataDir, actAnswerMs: 20 });
  const res = await route("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => ({ op: "primary" }));
  assert.equal(res.body.result.outcome, "ambiguous");
  fail(new Error("fleet computer went away"));
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logged.some((line) => line.includes("fleet.route_error") && /fre_[0-9a-f]{8}/.test(line)), "logged under fleet.route_error with a ref");
});

test("catch-up finds a Supervisor execution behind more bookkeeping records than the state window", async (t) => {
  const h = harness(t);
  const base = Date.now() - 20 * 60_000;
  const records = [{ id: "fa_resume_old", playbook: "resume", status: "done", detail: "Resumed the fixture session", at: new Date(base).toISOString() }];
  for (let i = 0; i < 60; i += 1) records.push({ id: `fa_judge_${i}`, kind: "judge", playbook: "resume", status: "done", at: new Date(base + (i + 1) * 1000).toISOString() });
  // The state shows only the latest 50, all bookkeeping.
  h.state.actions = records.slice(-50).reverse();
  h.supervisor.catchUpActions = async (options) => catchUpActionsAfter(records, options);
  const res = await h.call("GET", "/fleet/api/catch-up");
  assert.deepEqual(res.body.actions.map((a) => a.id), ["fa_resume_old"]);
  await h.call("POST", "/fleet/api/catch-up/seen", res.body.seenToken);
  const next = await h.call("GET", "/fleet/api/catch-up");
  assert.equal(next.body.actions.length, 0, "seen once, not again");
});

test("catch-up pages executions past its window without skipping any", async (t) => {
  const h = harness(t);
  const base = Date.now() - 30 * 60_000;
  const records = Array.from({ length: 75 }, (_, i) => ({ id: `fa_r${String(i).padStart(2, "0")}`, playbook: "resume", status: "done", detail: `Resume ${i}`, at: new Date(base + i * 1000).toISOString() }));
  h.state.actions = [];
  h.supervisor.catchUpActions = async (options) => catchUpActionsAfter(records, options);
  const shown = [];
  for (let look = 0; look < 12; look += 1) {
    const res = await h.call("GET", "/fleet/api/catch-up");
    shown.push(...res.body.actions.map((a) => a.id));
    await h.call("POST", "/fleet/api/catch-up/seen", res.body.seenToken);
    if (!res.body.actions.length) break;
  }
  assert.equal(new Set(shown).size, 75, "none skipped");
  assert.equal(shown.length, 75, "none repeated");
});

test("on a main the catch-up reads executions from the fleet computer past its cursor", async (t) => {
  const computer = harness(t);
  const asked = [];
  computer.supervisor.catchUpActions = async (options) => { asked.push(options); return { actions: [], full: false }; };
  const capability = createFleetCapability(computer.supervisor);
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, cap, op, payload) => capability.invoke(op, payload) } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-computer" });
  const read = await remote.catchUpActions({ after: "2026-11-29T12:00:00.000Z#fa_9", limit: 50 });
  assert.deepEqual(read.actions, []);
  assert.equal(asked.at(-1).after, "2026-11-29T12:00:00.000Z#fa_9");
  assert.equal(asked.at(-1).limit, 50);
});

test("two routes over one data dir (HTTP and the fleet capability) never erase each other's keys", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-act-shared-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const state = fixture();
  const calls = [];
  let finishRemote;
  const supervisor = {
    dataDir,
    getState: () => ({ ...state }),
    async actCard(cardId, input) {
      calls.push(input.idempotencyKey);
      if (input.idempotencyKey === "capability-act-01") await new Promise((r) => { finishRemote = r; });
      return { ok: true, kind: "fix_ci", status: "sent", delivery: { status: "sent", outcome: "delivered" } };
    }
  };
  const viaCapability = createFleetRoute({ supervisor, dataDir });
  const viaHttp = createFleetRoute({ supervisor, dataDir });
  const post = (route, body, opts) => route("POST", "/fleet/api/cards/fq_merge/act", new URL("http://localhost/x"), async () => body, opts);
  const remoteAct = post(viaCapability, { op: "fix_ci", idempotencyKey: "capability-act-01" }, { remote: true });
  await new Promise((r) => setTimeout(r, 10));
  const local = await post(viaHttp, { op: "fix_ci", idempotencyKey: "http-act-01" });
  assert.equal(local.body.result.status, "sent");
  finishRemote();
  await remoteAct;
  // A fresh route (a restart) still knows both keys: neither runs again.
  const restarted = createFleetRoute({ supervisor, dataDir });
  const again = await post(restarted, { op: "fix_ci", idempotencyKey: "http-act-01" });
  assert.equal(again.body.duplicate, true);
  const againRemote = await post(restarted, { op: "fix_ci", idempotencyKey: "capability-act-01" });
  assert.equal(againRemote.body.duplicate, true);
  // And a key one route finished is not run again by the other.
  const crossed = await post(viaCapability, { op: "fix_ci", idempotencyKey: "http-act-01" }, { remote: true });
  assert.equal(crossed.body.duplicate, true);
  assert.deepEqual(calls, ["capability-act-01", "http-act-01"]);
});

test("a new ask that replaced the open one under the same id is a new decision", () => {
  const card = { id: "fq_deploy", questionId: "fq_deploy", headline: "Approve?", options: ["Yes", "No"], primaryAction: { op: "answer", value: "Yes" } };
  const first = { id: "fq_deploy", createdAt: "2026-11-29T10:00:00.000Z", liveSince: "2026-11-29T10:00:00.000Z" };
  const replaced = { ...first, liveSince: "2026-11-29T11:00:00.000Z" };
  const rescanned = { ...first, lastAskedAt: "2026-11-29T11:30:00.000Z" };
  const before = cardRevision(card, first);
  assert.notEqual(cardRevision(card, replaced), before, "the replacement ask gets a new revision");
  assert.equal(cardRevision(card, rescanned), before, "a routine rescan does not");
  const state = { questions: [{ ...replaced, status: "open" }], cards: [card] };
  assert.equal(staleReason(state, "fq_deploy", { revision: before })?.reason, "superseded");
});

test("a catch-up taken while the Supervisor's history cannot be read keeps the action cursor", async (t) => {
  const h = harness(t);
  const resume = { id: "fa_resume_recent", playbook: "resume", status: "done", detail: "Resumed after the outage", at: new Date(Date.now() - 60_000).toISOString() };
  h.state.actions = [];
  h.supervisor.catchUpActions = async () => { throw new Error("fleet computer unreachable"); };
  const failed = await h.call("GET", "/fleet/api/catch-up");
  assert.equal(failed.body.actionsUnavailable, true);
  assert.equal(failed.body.actions.length, 0);
  await h.call("POST", "/fleet/api/catch-up/seen", failed.body.seenToken);
  h.supervisor.catchUpActions = async (options) => catchUpActionsAfter([resume], options);
  const recovered = await h.call("GET", "/fleet/api/catch-up");
  assert.deepEqual(recovered.body.actions.map((a) => a.id), ["fa_resume_recent"], "shown once the history can be read");
});
