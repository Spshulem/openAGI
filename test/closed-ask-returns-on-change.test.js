// Needs You: an agent's own question that was closed or left to expire comes
// back only when something changes, never because time passed.
// The owner's decision, 2026-12-17: "Come back only when something changes
// (the agent speaks, a commit lands, or the owner reopens it) - the remaining
// timed repeats stop; a question nobody answered stays closed until something
// happens." Until then the scan put a review-closed ask up again every six
// hours and an expired one after a quiet day. On one node, in the four hours
// after the sweep's own repeat loop was fixed (needs-you-recard-loop.test.js),
// 25 of 47 new cards were agent questions, some for agent messages 70 to 115
// hours old that already had a closed card.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetStore, isQuestionSnoozed } from "../src/fleet/store.js";
import { agentAskKey } from "../src/fleet/policy.js";
import { reconcileOrphanedDecisions } from "../src/fleet/portfolio.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SESSION = "paseo:srv.billing";
const PR = "acme/app#12";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const ASK_TEXT = "The export found a double charge. Refund the customer or hold?";
const iso = (ms) => new Date(ms).toISOString();

function storeAt(t, start = "2026-12-17T03:00:00Z") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-returns-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse(start) };
  return { dir, clock, store: new FleetStore({ dir, now: () => clock.now }) };
}

// The scan's own ask for the agent message written at `at`, keyed as the
// policy keys it: on the session and that message's time, not its wording.
const scanAsk = (at, extra = {}, session = SESSION) => ({
  dedupeKey: agentAskKey(session, { at }), kind: "agent-ask", threadKey: session,
  title: "Billing export: asks you. Answer?", body: "Refund the customer or hold?", options: ["refund", "hold"],
  askContext: ASK_TEXT, agentAskedAt: at, ...extra
});

// The same agent message read again by the judge, which words it its own way
// and keys it on those words too.
const rewordedAsk = (at) => scanAsk(at, {
  dedupeKey: `${agentAskKey(SESSION, { at })}:reworded`, askedBy: "judge",
  title: "Billing export: double charge. Refund?", body: "A customer was charged twice. Refund now?", options: ["yes", "no"]
});

const row = (lastAgentAt, extra = {}, session = SESSION) => ({
  key: session, title: "Billing export", state: "needs-human", reason: "agent asks: decision", lastAgentAt, lastAgentText: ASK_TEXT, ...extra
});
const show = (store, clock, threads) => store.recordSnapshot({ at: iso(clock.now), threads });
const sweep = (store, clock) => reconcileOrphanedDecisions({ store }, { now: clock.now }).surfaced;
const agentCards = (store, session = SESSION) => store.state.questions.filter((q) => q.threadKey === session && ["agent-ask", "agent-card"].includes(q.kind));

// More notices come and go than the history keeps, so every older closed
// card falls out of it: on a busy node that takes minutes.
let floods = 0;
function flood(store, clock) {
  floods += 1;
  clock.now += 60_000;
  for (let i = 0; i < 205; i += 1) {
    const notice = store.upsertQuestion({ dedupeKey: `completed:paseo:srv.flood${floods}x${i}:turn`, kind: "completed", threadKey: `paseo:srv.flood${floods}x${i}`, title: "Finished", body: "Done.", options: ["Got it"] });
    store.resolveQuestion(notice.id, "done: finished");
  }
  store.upsertQuestion({ dedupeKey: `completed:paseo:srv.flood${floods}last:turn`, kind: "completed", threadKey: `paseo:srv.flood${floods}last`, title: "Finished", body: "Done.", options: ["Got it"] });
}

// The two ways an agent question used to come back on a clock.
const endings = {
  "the review closed": (store, clock, id) => store.closeByReview(id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." }),
  "nobody answered (expired)": (store, clock, id) => { clock.now += 25 * HOUR; store.question(id); }
};
const closedAs = { "the review closed": "resolved", "nobody answered (expired)": "expired" };

for (const [ending, end] of Object.entries(endings)) {
  test(`a question ${ending} does not come back after six hours, a quiet day or seven days while nothing changed`, (t) => {
    const { store, clock } = storeAt(t);
    const askedAt = iso(clock.now - HOUR);
    show(store, clock, [row(askedAt)]);
    const first = store.upsertQuestion(scanAsk(askedAt));
    assert.equal(first.status, "open");
    end(store, clock, first.id);
    assert.equal(store.question(first.id).status, closedAs[ending]);

    // Asked again by every scan, as long as the agent's message stands.
    for (const [wait, label] of [[6 * HOUR + 60_000, "six hours"], [25 * HOUR, "a quiet day"], [7 * DAY, "seven days"]]) {
      clock.now += wait;
      const again = store.upsertQuestion(scanAsk(askedAt));
      assert.deepEqual([again.suppressed, again.id], [true, first.id], `${label}: the scan's ask is still the one closed card`);
      assert.equal(store.upsertQuestion(rewordedAsk(askedAt)).suppressed, true, `${label}: the same message in other words`);
      assert.deepEqual(sweep(store, clock), [], `${label}: nothing from the sweep`);
    }
    assert.deepEqual(store.openQuestions(), []);

    // The closed card leaves the history. The session's record alone holds.
    clock.now += 25 * HOUR;
    flood(store, clock);
    assert.equal(store.question(first.id), null, "the closed card fell out of the history");
    const later = store.upsertQuestion(scanAsk(askedAt));
    assert.deepEqual([later.suppressed, later.id, later.status], [true, null, closedAs[ending]]);
    assert.equal(store.upsertQuestion(rewordedAsk(askedAt)).suppressed, true);
    assert.deepEqual(sweep(store, clock), []);
    assert.deepEqual(agentCards(store), [], "no card was made for it again");
  });

  test(`a question ${ending} comes back when the agent posts a newer message`, (t) => {
    const { store, clock } = storeAt(t);
    const askedAt = iso(clock.now - HOUR);
    show(store, clock, [row(askedAt)]);
    const first = store.upsertQuestion(scanAsk(askedAt));
    end(store, clock, first.id);
    clock.now += 3 * DAY;
    assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);

    const newAt = iso(clock.now - 60_000);
    const second = store.upsertQuestion(scanAsk(newAt, { body: "The bank reversed it. Close the ticket or keep it open?" }));
    assert.deepEqual([second.status, second.suppressed], ["open", undefined]);
    assert.notEqual(second.id, first.id);

    // And with the first card long gone from the history, on another session.
    const other = "paseo:srv.other";
    const gone = store.upsertQuestion(scanAsk(askedAt, {}, other));
    end(store, clock, gone.id);
    clock.now += 25 * HOUR;
    flood(store, clock);
    assert.equal(store.question(gone.id), null);
    assert.equal(store.upsertQuestion(scanAsk(askedAt, {}, other)).suppressed, true);
    const back = store.upsertQuestion(scanAsk(iso(clock.now - 60_000), {}, other));
    assert.equal(back.status, "open");
    // That newer message is held in its turn once it is closed.
    end(store, clock, back.id);
    clock.now += 7 * DAY;
    assert.equal(store.upsertQuestion(scanAsk(back.agentAskedAt, {}, other)).suppressed, true);
  });

  test(`a question ${ending} comes back on a new commit to the PR it was considered at, not on the same commit or another PR's`, (t) => {
    const { store, clock } = storeAt(t);
    const askedAt = iso(clock.now - HOUR);
    const pr = (head) => ({ ref: PR, state: "OPEN", head: head.slice(0, 10) });
    for (const forgotten of [false, true]) {
      const session = forgotten ? "paseo:srv.forgotten" : SESSION;
      const ask = (head, extra = {}) => scanAsk(askedAt, { prRef: PR, askedHead: head, ...extra }, session);
      show(store, clock, [row(askedAt, { pr: pr(HEAD_A) }, session)]);
      const first = store.upsertQuestion(ask(HEAD_A));
      end(store, clock, first.id);
      const { prRef, head } = store.state.consideredAsks[session];
      assert.deepEqual({ prRef, head }, { prRef: PR, head: "aaaaaaaaaa" });
      clock.now += 2 * DAY;
      if (forgotten) {
        flood(store, clock);
        assert.equal(store.question(first.id), null, "held by the session's record alone");
      }
      assert.equal(store.upsertQuestion(ask(HEAD_A)).suppressed, true, "the same commit two days on");
      assert.equal(store.upsertQuestion(ask("c".repeat(40), { prRef: "acme/app#99" })).suppressed, true, "another PR's head is no commit on this one");

      const second = store.upsertQuestion(ask(HEAD_B));
      assert.deepEqual([second.status, second.suppressed], ["open", undefined], `a new commit${forgotten ? ", closed card forgotten" : ""}`);
      assert.notEqual(second.id, first.id);
      assert.equal(second.askedHead, HEAD_B);
    }
  });
}

test("the owner reopening a review close brings the question back, and it stays", (t) => {
  const { dir, clock } = storeAt(t);
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
  const store = sup.store;
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt)]);
  const first = store.upsertQuestion(scanAsk(askedAt));
  store.closeByReview(first.id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." });

  // Three days of scans: closed, and offered for reopening all that time,
  // since no clock will bring it back for a second look.
  for (let hour = 4; hour <= 72; hour += 4) {
    clock.now += 4 * HOUR;
    assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true, `hour ${hour}`);
    assert.deepEqual(sup.getState().reviewClosed.map((q) => q.id), [first.id], `hour ${hour}: still offered for reopening`);
  }
  // Asked under the judge's key instead: the same closed card stays on offer.
  clock.now += 20 * HOUR;
  assert.equal(store.upsertQuestion(rewordedAsk(askedAt)).suppressed, true);
  clock.now += 20 * HOUR;
  assert.deepEqual(sup.getState().reviewClosed.map((q) => q.id), [first.id]);

  const reopened = sup.reopenReviewed(first.id);
  assert.deepEqual([reopened.id, reopened.status, reopened.pinned], [first.id, "open", true]);
  const asked = store.upsertQuestion(scanAsk(askedAt));
  assert.deepEqual([asked.id, asked.status, asked.suppressed], [first.id, "open", undefined], "the scan's ask is the reopened card");
  assert.equal(store.closeByReview(first.id, { category: "stale", reason: "Still nothing asked." }), null, "the review cannot close it again");
  assert.deepEqual(sup.getState().questions.map((q) => q.id), [first.id]);
});

test("an owner answer that never reached the agent puts the question back, as before", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  const first = store.upsertQuestion(scanAsk(askedAt));
  store.answerQuestion(first.id, "refund", { by: "owner" });
  clock.now += 2 * HOUR;
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true, "answered: held while the agent has not replied");
  const back = store.reopenUndeliveredReply(first.id, { answer: "refund", threadKey: SESSION, note: "The session was offline." });
  assert.deepEqual([back.id, back.status], [first.id, "open"]);
  assert.equal(store.state.consideredAsks[SESSION], undefined, "what was remembered of the answer no longer stands");
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).id, first.id);
});

test("the owner's Later ends when the owner said, and the question's day starts again from there", (t) => {
  const { dir, clock } = storeAt(t);
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
  const store = sup.store;
  const askedAt = iso(clock.now - HOUR);
  const first = store.upsertQuestion(scanAsk(askedAt));
  const start = clock.now;
  const snoozed = sup.snoozeQuestion(first.id, 30);
  assert.equal(snoozed.snoozedUntil, iso(start + 30 * HOUR));

  // Thirty hours: past the day an unanswered question lives. Still open,
  // off the owner's list, and the scan's ask is the same card.
  clock.now = start + 30 * HOUR - 60_000;
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).id, first.id);
  assert.equal(isQuestionSnoozed(store.question(first.id), clock.now), true);
  assert.deepEqual(sup.getState().questions, []);

  clock.now = start + 30 * HOUR + 60_000;
  assert.equal(isQuestionSnoozed(store.question(first.id), clock.now), false);
  assert.deepEqual(sup.getState().questions.map((q) => [q.id, q.status]), [[first.id, "open"]], "back on the list when the Later ends");

  // Its day runs from the end of the Later. Unanswered, it then expires
  // like any other, and stays closed.
  clock.now = start + 53 * HOUR;
  assert.equal(store.question(first.id).status, "open");
  clock.now = start + 55 * HOUR;
  assert.equal(store.question(first.id).status, "expired");
  clock.now += 3 * DAY;
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);
  assert.deepEqual(sup.getState().questions, []);
});

test("a restart keeps all of it: what is closed stays closed, a change still brings it back, a Later still ends", (t) => {
  const { dir, clock, store } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  const REVIEWED = "paseo:srv.reviewed";
  const EXPIRED = "paseo:srv.expired";
  const LATER = "paseo:srv.later";
  const pr = (head) => ({ ref: PR, state: "OPEN", head: head.slice(0, 10) });
  show(store, clock, [row(askedAt, {}, REVIEWED), row(askedAt, { pr: pr(HEAD_A) }, EXPIRED), row(askedAt, {}, LATER)]);
  const reviewed = store.upsertQuestion(scanAsk(askedAt, {}, REVIEWED));
  const expired = store.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A }, EXPIRED));
  const later = store.upsertQuestion(scanAsk(askedAt, {}, LATER));
  store.closeByReview(reviewed.id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." });
  const laterEnds = clock.now + 3 * DAY;
  store.snoozeQuestion(later.id, laterEnds);
  clock.now += 25 * HOUR;
  assert.equal(store.question(expired.id).status, "expired");

  // Restarted a day later with both closed cards still in the file.
  clock.now += DAY;
  const second = new FleetStore({ dir, now: () => clock.now });
  assert.deepEqual([reviewed.id, expired.id].map((id) => second.question(id).status), ["resolved", "expired"]);
  assert.equal(second.upsertQuestion(scanAsk(askedAt, {}, REVIEWED)).suppressed, true);
  assert.equal(second.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A }, EXPIRED)).suppressed, true);
  assert.equal(isQuestionSnoozed(second.question(later.id), clock.now), true, "the Later is still running");

  // Restarted again a week on, after both closed cards left the history:
  // only the record in the file holds them.
  clock.now += 25 * HOUR;
  flood(second, clock);
  assert.deepEqual([reviewed.id, expired.id].map((id) => second.question(id)), [null, null]);
  clock.now += 7 * DAY;
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.deepEqual([saved.consideredAsks[REVIEWED].outcome, saved.consideredAsks[EXPIRED].outcome], ["review", "expired"]);
  const third = new FleetStore({ dir, now: () => clock.now });
  assert.equal(third.upsertQuestion(scanAsk(askedAt, {}, REVIEWED)).suppressed, true, "review close, after a restart");
  assert.equal(third.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A }, EXPIRED)).suppressed, true, "expiry, after a restart");
  assert.deepEqual(sweep(third, clock), []);
  assert.equal(third.question(later.id).status, "expired", "the Later ended on its day and the question lived one day more");
  assert.equal(third.question(later.id).expiredAt >= iso(laterEnds + DAY), true);

  // The three changes still get through after a restart.
  assert.equal(third.upsertQuestion(scanAsk(iso(clock.now - 60_000), {}, REVIEWED)).status, "open", "a newer agent message");
  assert.equal(third.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_B }, EXPIRED)).status, "open", "a new commit");
});

test("the record is bounded: held by it alone after a restart, and free again once 2,000 later sessions pushed it out", (t) => {
  const { dir, clock } = storeAt(t);
  const askedAt = iso(clock.now - 3 * DAY);
  const consideredAsks = { [SESSION]: { at: Date.parse(askedAt), closedAt: clock.now - 2 * DAY, outcome: "expired", reason: null, prRef: null, head: null, questionId: "fq_gone" } };
  for (let i = 0; i < 1999; i += 1) {
    consideredAsks[`paseo:srv.s${i}`] = { at: clock.now - DAY + i, closedAt: clock.now - HOUR + i, outcome: "expired", reason: null, prRef: null, head: null, questionId: `fq_${i}` };
  }
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ questions: [], consideredAsks }));
  const store = new FleetStore({ dir, now: () => clock.now });
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true, "no closed card anywhere: the record holds it");

  const newer = store.upsertQuestion(scanAsk(iso(clock.now - 60_000), {}, "paseo:srv.newest"));
  store.dismissQuestion(newer.id);
  assert.equal(store.state.consideredAsks[SESSION], undefined, "the session closed longest ago is dropped");
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).status, "open", "what the record forgot can be asked once more");
});

test("only an ask on one session about a known agent message is held by that session's record", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt)]);
  const first = store.upsertQuestion(scanAsk(askedAt));
  clock.now += 25 * HOUR;
  assert.equal(store.question(first.id).status, "expired");
  flood(store, clock);
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);

  // A goal gate is its own decision about the same agent message.
  const gate = { ...scanAsk(askedAt), dedupeKey: `goal-gate:${SESSION}:deploy_approval:abc`, title: "Ready to deploy & QA? Billing export", meta: { goalContractId: "gc_1", ownerGate: "deploy_approval" } };
  const gated = store.upsertQuestion(gate);
  assert.equal(gated.status, "open", "a goal gate");
  // A card over several sessions is not this session's ask.
  assert.equal(store.upsertQuestion({ ...scanAsk(askedAt), dedupeKey: "ask:group:1", threadKey: null, threadKeys: [SESSION, "paseo:srv.other"] }).status, "open", "a group card");
  // With no agent message named, nothing says it is the same message.
  assert.equal(store.upsertQuestion({ ...scanAsk(null), dedupeKey: `blocker-wall:${SESSION}:x` }).status, "open", "an ask that names no agent message");

  // The gate itself, closed by the review, is held under its own key with
  // no clock either. A renewed gate (another round, an edited goal) has
  // another key and is a new ask.
  store.closeByReview(gated.id, { category: "stale", reason: "Already deployed." });
  clock.now += 7 * DAY;
  assert.deepEqual([store.upsertQuestion(gate).suppressed, store.upsertQuestion(gate).id], [true, gated.id]);
  assert.equal(store.upsertQuestion({ ...gate, dedupeKey: `goal-gate:${SESSION}:deploy_approval:r1:abc` }).status, "open");
});

test("a merge card nobody answered does not close the agent's own question about the same message", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt, { state: "ready-needs-human", pr: { ref: PR, state: "OPEN", head: "aaaaaaaaaa" } })]);
  const mergeCard = store.upsertQuestion({ dedupeKey: `ready:${PR}:${HEAD_A}`, kind: "ready", threadKey: SESSION, prRef: PR, askedHead: HEAD_A, title: "#12 ready. Merge?", options: ["merge", "later"] });
  clock.now += 25 * HOUR;
  assert.equal(store.question(mergeCard.id).status, "expired");
  assert.deepEqual([store.state.consideredAsks[SESSION].outcome, store.state.consideredAsks[SESSION].kind], ["expired", "ready"]);

  // CI runs again, the session reads as waiting on its own question, and
  // the owner has never been shown that question.
  const own = store.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A }));
  assert.deepEqual([own.status, own.suppressed], ["open", undefined]);
  // Left to expire in its turn, it is then held like any other.
  clock.now += 25 * HOUR;
  assert.equal(store.question(own.id).status, "expired");
  assert.equal(store.state.consideredAsks[SESSION].kind, "agent-ask");
  flood(store, clock);
  clock.now += 3 * DAY;
  assert.equal(store.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A })).suppressed, true);
});

test("a rule's close and a mute are left as they were: the ask returns when the scan asks it again", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  const mergeAsk = scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A, mergeAsk: true, title: "Billing export: wants to merge. OK?", body: "Merge #12?" });
  const first = store.upsertQuestion(mergeAsk);
  // CI starts again and the scan's rule closes the merge ask; ten minutes
  // later it is green: the same card comes back (a blip).
  store.resolveQuestion(first.id, "PR no longer ready: CI running");
  clock.now += 10 * 60_000;
  const blip = store.upsertQuestion(mergeAsk);
  assert.deepEqual([blip.id, blip.status, blip.reopened], [first.id, "open", true]);
  // Closed by the rule again, green two hours later: asked as a new card.
  store.resolveQuestion(first.id, "PR no longer ready: CI running");
  clock.now += 2 * HOUR;
  const again = store.upsertQuestion(mergeAsk);
  assert.deepEqual([again.status, again.suppressed], ["open", undefined]);
  assert.notEqual(again.id, first.id);

  // A mute closes the ask on another session. When the mute is over, days
  // later, the ask is owed again.
  const muted = "paseo:srv.muted";
  const ask = store.upsertQuestion(scanAsk(askedAt, {}, muted));
  store.mute(muted, clock.now + 3 * DAY);
  store.resolveQuestion(ask.id, "muted by owner");
  clock.now += 3 * DAY + HOUR;
  flood(store, clock);
  assert.equal(store.upsertQuestion(scanAsk(askedAt, {}, muted)).status, "open");
});

test("cards that are not an agent's own question keep their clocks, on a session whose own question stays closed", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt)]);
  const own = store.upsertQuestion(scanAsk(askedAt));
  store.closeByReview(own.id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." });

  const card = (kind) => ({ dedupeKey: `${kind}:${SESSION}:x`, kind, threadKey: kind === "infra" ? null : SESSION, title: `${kind}: needs a look`, body: "Something operational.", options: ["ok", "later"], agentAskedAt: askedAt });
  // Closed by the review: put up again six hours later for a second look.
  for (const kind of ["ready", "stuck", "limit"]) {
    const first = store.upsertQuestion(card(kind));
    store.closeByReview(first.id, { category: "stale", reason: "Looks settled." });
    clock.now += 5 * HOUR;
    assert.deepEqual([store.upsertQuestion(card(kind)).suppressed, store.upsertQuestion(card(kind)).id], [true, first.id], `${kind}: held for six hours`);
    clock.now += HOUR;
    const recheck = store.upsertQuestion(card(kind));
    assert.deepEqual([recheck.status, recheck.suppressed], ["open", undefined], `${kind}: back after six hours`);
    assert.notEqual(recheck.id, first.id);
    store.dismissQuestion(recheck.id);
  }
  // Left to expire: quiet for a day, then asked anew.
  for (const kind of ["ready", "stuck", "limit", "infra", "deliver", "session-error"]) {
    const key = { ...card(kind), dedupeKey: `${kind}:${SESSION}:expiry` };
    const first = store.upsertQuestion(key);
    assert.equal(first.status, "open", kind);
    clock.now += 25 * HOUR;
    assert.equal(store.question(first.id).status, "expired", kind);
    clock.now += 23 * HOUR;
    assert.deepEqual([store.upsertQuestion(key).suppressed, store.upsertQuestion(key).id], [true, first.id], `${kind}: quiet for a day`);
    clock.now += 2 * HOUR;
    const anew = store.upsertQuestion(key);
    assert.deepEqual([anew.status, anew.suppressed], ["open", undefined], `${kind}: asked anew after the quiet day`);
    assert.notEqual(anew.id, first.id);
    store.dismissQuestion(anew.id);
  }
  // A finished notice lives two hours; a tracked blocker never expires.
  const notice = store.upsertQuestion({ dedupeKey: `completed:${SESSION}:turn`, kind: "completed", threadKey: SESSION, title: "Finished", body: "Done.", options: ["Got it"] });
  const blocker = store.upsertQuestion({ dedupeKey: "work-blocker:w1", kind: "work-blocker", title: "Export · blocked", body: "Waiting on access.", options: ["Later", "Dismiss"] });
  clock.now += 3 * HOUR;
  assert.equal(store.question(notice.id).status, "expired");
  clock.now += 30 * DAY;
  assert.equal(store.question(blocker.id).status, "open");

  // All that time the session's own question stayed closed.
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);
  assert.equal(agentCards(store).filter((q) => q.status === "open").length, 0);
});

// One Paseo chat that stopped on a question.
function paseoChat(state) {
  const agent = () => ({
    id: "agent-1", title: "Billing export", provider: "claude", status: "idle", cwd: "/home/dev/work/billing",
    workspaceId: "wks_0000000000000001", requiresAttention: true, attentionReason: "finished",
    lastUserMessageAt: iso(Date.parse(state.at) - 60_000), updatedAt: state.at
  });
  return () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_bb3" }, hosts: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent: agent() }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        archive: async () => {},
        reload: async () => ({ agent: { id: "agent-1", archivedAt: null } }),
        timeline: {
          refetch: async () => ({
            agent: agent(),
            entries: [
              { timestamp: iso(Date.parse(state.at) - 60_000), item: { type: "user_message", text: "keep going" } },
              { timestamp: state.at, item: { type: "assistant_message", text: state.text } }
            ]
          })
        }
      })
    }
  });
}

test("full scans: an unanswered question is carded once in four days, its history forgotten or not, and a new message is carded", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-returns-scan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-17T03:00:00Z") };
  const state = { at: iso(clock.now - HOUR), text: "The export found a double charge. Which do you want: (A) refund the customer now, or (B) hold until Monday? I need your decision before I continue." };
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, mode: "observe", lookbackHours: 60 * 24, paseo: { enabled: true, only: true, url: "ws://127.0.0.1:6767/ws", projectsDir: false } },
    deps: { now: () => clock.now, paseoFactory: paseoChat(state) }
  });
  const KEY = "paseo:srv_bb3.agent-1";
  const cards = new Set();
  const scan = async () => {
    await sup.tick();
    for (const q of sup.store.state.questions) if (q.threadKey === KEY && q.kind === "agent-ask") cards.add(q.id);
  };

  await scan();
  assert.equal(cards.size, 1, "the question reaches the owner");
  const [first] = cards;
  // Four days of scans, nobody answers. It expires after a day; before
  // 2026-12-17 it was carded again once a quiet day had passed, or within
  // minutes when its closed card had left the history.
  for (let hour = 3; hour <= 96; hour += 3) {
    clock.now += 3 * HOUR;
    await scan();
    if (hour === 27) {
      assert.equal(sup.store.question(first).status, "expired");
      flood(sup.store, clock);
      assert.equal(sup.store.question(first), null, "the expired card fell out of the history");
    }
    assert.equal(cards.size, 1, `hour ${hour}: still the one card`);
  }
  assert.equal(sup.store.state.snapshot.threads.find((row) => row.key === KEY)?.state, "needs-human", "the session still asks");
  assert.deepEqual(sup.getState().questions.filter((q) => q.threadKey === KEY), []);

  state.at = iso(clock.now - 60_000);
  state.text = "The bank reversed the charge. Which do you want: (A) close the ticket, or (B) keep it open for a week? I need your decision before I continue.";
  await scan();
  assert.equal(cards.size, 2, "a new message from the agent is carded");
  const open = sup.store.openQuestions().filter((q) => q.threadKey === KEY && q.kind === "agent-ask");
  assert.deepEqual(open.map((q) => q.agentAskedAt), [state.at]);
});
