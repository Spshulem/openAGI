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
import { createFleetRoute, slimHttpState } from "../src/fleet/routes.js";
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

    // Not asked for a day (its source was down), the closed card leaves the
    // history. Its record alone holds the ask, and puts the card back as it
    // was, closed, so the owner still has something to reopen.
    clock.now += 25 * HOUR;
    flood(store, clock);
    assert.equal(store.question(first.id), null, "the closed card fell out of the history");
    const later = store.upsertQuestion(scanAsk(askedAt));
    assert.deepEqual([later.suppressed, later.id, later.status], [true, first.id, closedAs[ending]]);
    assert.equal(store.upsertQuestion(rewordedAsk(askedAt)).suppressed, true);
    assert.deepEqual(sweep(store, clock), []);
    assert.deepEqual(agentCards(store).map((q) => [q.id, q.status]), [[first.id, closedAs[ending]]], "no card was made for it again");
    assert.deepEqual(store.reviewClosed().map((q) => q.id), [first.id], "and it is on the Cleared list");
    // Asked every scan from here on, it stays in the history whatever else
    // comes and goes.
    flood(store, clock);
    assert.equal(store.question(first.id).status, closedAs[ending]);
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
  // The judge words the same agent message its own way, under its own key:
  // still the question the owner brought back.
  const reworded = store.upsertQuestion(rewordedAsk(askedAt));
  assert.deepEqual([reworded.id, reworded.pinned], [first.id, true]);
  assert.equal(store.closeByReview(first.id, { category: "stale", reason: "Still nothing asked." }), null, "nor after the judge reworded it");
  assert.deepEqual(sup.getState().questions.map((q) => q.id), [first.id]);
  // A newer agent message is another ask: the review looks at that one.
  const newer = store.upsertQuestion(scanAsk(iso(clock.now - 60_000), { body: "The bank reversed it. Close the ticket or keep it open?" }));
  assert.deepEqual([newer.id, newer.pinned], [first.id, false]);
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

  // Restarted a day later with both closed cards still in the file. The
  // service ran until then: its last write is from that minute.
  clock.now += DAY;
  const rows = store.state.snapshot.threads;
  show(store, clock, rows);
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
  show(second, clock, rows);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.deepEqual([saved.consideredAsks[`ask:${REVIEWED}`].outcome, saved.consideredAsks[`ask:${EXPIRED}`].outcome], ["review", "expired"]);
  const third = new FleetStore({ dir, now: () => clock.now });
  assert.equal(third.question(later.id).status, "expired", "the Later ended on its day and the question lived one day more");
  assert.equal(third.question(later.id).expiredAt >= iso(laterEnds + DAY), true);
  assert.equal(third.upsertQuestion(scanAsk(askedAt, {}, REVIEWED)).suppressed, true, "review close, after a restart");
  assert.equal(third.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A }, EXPIRED)).suppressed, true, "expiry, after a restart");
  assert.deepEqual(sweep(third, clock), []);

  // The three changes still get through after a restart.
  assert.equal(third.upsertQuestion(scanAsk(iso(clock.now - 60_000), {}, REVIEWED)).status, "open", "a newer agent message");
  assert.equal(third.upsertQuestion(scanAsk(askedAt, { prRef: PR, askedHead: HEAD_B }, EXPIRED)).status, "open", "a new commit");
});

test("the record is bounded: held by it alone after a restart, and free again once 2,000 later closes pushed it out", (t) => {
  const { dir, clock } = storeAt(t);
  const askedAt = iso(clock.now - 3 * DAY);
  const closed = (i) => ({ at: clock.now - DAY + i, closedAt: clock.now - HOUR + i, outcome: "expired", kind: "agent-ask", reason: null, prRef: null, head: null, questionId: `fq_${i}` });
  const consideredAsks = { [`ask:${SESSION}`]: { ...closed(0), at: Date.parse(askedAt), closedAt: clock.now - 2 * DAY, questionId: "fq_gone" } };
  for (let i = 0; i < 1999; i += 1) consideredAsks[`ask:paseo:srv.s${i}`] = closed(i);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ questions: [], consideredAsks }));
  const store = new FleetStore({ dir, now: () => clock.now });
  const held = store.upsertQuestion(scanAsk(askedAt));
  assert.deepEqual([held.suppressed, held.id, held.status], [true, "fq_gone", "expired"], "no closed card anywhere: the record holds it and puts the card back");

  const newer = store.upsertQuestion(scanAsk(iso(clock.now - 60_000), {}, "paseo:srv.newest"));
  store.closeByReview(newer.id, { category: "stale", reason: "Nothing asked." });
  assert.equal(store.state.consideredAsks[`ask:${SESSION}`], undefined, "the close made longest ago is dropped");
  assert.equal(Object.keys(store.state.consideredAsks).length, 2000);
  // The card that was put back holds the ask for as long as the history
  // keeps it. With that gone too, what the record forgot is asked once more.
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);
  flood(store, clock);
  assert.equal(store.question("fq_gone"), null);
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).status, "open");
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

// What two reviews of the first version of this change found. Each of the
// tests from here to the full scans failed on it.

test("a question closed before its PR could be read still comes back on a commit to that PR", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  const REVIEWED = "paseo:srv.reviewed";
  const EXPIRED = "paseo:srv.expired";
  // The ask names its PR and GitHub does not answer: no commit is known.
  const ask = (session, head = null) => scanAsk(askedAt, { prRef: PR, ...(head ? { askedHead: head } : {}) }, session);
  show(store, clock, [row(askedAt, {}, REVIEWED), row(askedAt, {}, EXPIRED)]);
  const reviewed = store.upsertQuestion(ask(REVIEWED));
  const expired = store.upsertQuestion(ask(EXPIRED));
  store.closeByReview(reviewed.id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." });
  clock.now += 25 * HOUR;
  assert.equal(store.question(expired.id).status, "expired");
  clock.now += 2 * DAY;
  for (const session of [REVIEWED, EXPIRED]) assert.equal(store.upsertQuestion(ask(session)).suppressed, true, "still unread, still closed");

  // GitHub answers. The review judged the ask without seeing its PR, so it
  // looks once more. Closed again with the PR in view, the close stands at
  // that commit.
  const again = store.upsertQuestion(ask(REVIEWED, HEAD_A));
  assert.deepEqual([again.status, again.suppressed], ["open", undefined]);
  store.closeByReview(again.id, { category: "stale", reason: "Still nothing asked." });
  clock.now += DAY;
  assert.equal(store.upsertQuestion(ask(REVIEWED, HEAD_A)).suppressed, true);
  assert.equal(store.upsertQuestion(ask(REVIEWED, HEAD_B)).status, "open", "the next commit");

  // Nobody judged the one that ran out. The first commit read is the one it
  // stood at, and the next one brings it back.
  assert.equal(store.upsertQuestion(ask(EXPIRED, HEAD_A)).suppressed, true);
  clock.now += DAY;
  assert.equal(store.upsertQuestion(ask(EXPIRED, HEAD_A)).suppressed, true);
  assert.equal(store.upsertQuestion(ask(EXPIRED, HEAD_B)).status, "open", "the next commit");
});

test("every closed agent question still asked is offered for reopening, however many; the Supervisor's other cleared cards stay capped", (t) => {
  const { dir, clock } = storeAt(t);
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
  const store = sup.store;
  const askedAt = iso(clock.now - HOUR);
  const close = (q) => store.closeByReview(q.id, { category: "stale", reason: "Nothing asked." });
  for (let i = 0; i < 30; i += 1) {
    clock.now += 60_000;
    close(store.upsertQuestion(scanAsk(askedAt, {}, `paseo:srv.s${i}`)));
    close(store.upsertQuestion({ dedupeKey: `stuck:paseo:srv.s${i}`, kind: "stuck", threadKey: `paseo:srv.s${i}`, title: "Stuck: no progress", body: "No progress for an hour.", options: ["ok"] }));
  }
  const kinds = (list) => [list.filter((q) => q.kind === "agent-ask").length, list.filter((q) => q.kind === "stuck").length];
  assert.deepEqual(kinds(store.reviewClosed()), [30, 30]);
  // No clock brings an agent question back, so this list is the only way to
  // the 26th: until 2026-12-17 it showed the newest 25 closes of any kind.
  assert.deepEqual(kinds(sup.getState().reviewClosed), [30, 25], "the page's state");
  assert.deepEqual(kinds(slimHttpState(sup.getState()).reviewClosed), [30, 25], "what the route sends");
});

test("the owner can reopen an agent question nobody answered, also after its card left the history, and it lives a new day", (t) => {
  const { dir, clock } = storeAt(t);
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
  const store = sup.store;
  const askedAt = iso(clock.now - HOUR);
  const REVIEWED = "paseo:srv.reviewed";
  show(store, clock, [row(askedAt), row(askedAt, {}, REVIEWED)]);
  const first = store.upsertQuestion(scanAsk(askedAt));
  const reviewed = store.upsertQuestion(scanAsk(askedAt, {}, REVIEWED));
  store.closeByReview(reviewed.id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." });
  clock.now += 25 * HOUR;
  assert.equal(store.question(first.id).status, "expired");

  // Their source is down for two days: neither is asked, neither is listed,
  // and both cards leave the history.
  clock.now += 2 * DAY;
  flood(store, clock);
  assert.deepEqual([store.question(first.id), store.question(reviewed.id)], [null, null]);
  assert.deepEqual(sup.getState().reviewClosed, []);
  // Asked again, each is closed still and back on the Cleared list as it was.
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);
  assert.equal(store.upsertQuestion(scanAsk(askedAt, {}, REVIEWED)).suppressed, true);
  const listed = sup.getState().reviewClosed.map((q) => [q.id, q.status, q.title, q.reviewReason ?? null]);
  assert.deepEqual(listed, [
    [first.id, "expired", "Billing export: asks you. Answer?", null],
    [reviewed.id, "resolved", "Billing export: asks you. Answer?", "The agent only reports; nothing is asked of the owner."]
  ]);

  for (const id of [first.id, reviewed.id]) {
    const reopened = sup.reopenReviewed(id);
    assert.deepEqual([reopened.id, reopened.status, reopened.pinned, reopened.expiredAt], [id, "open", true, undefined]);
  }
  assert.deepEqual(sup.getState().questions.filter((q) => q.kind === "agent-ask").map((q) => q.id).sort(), [first.id, reviewed.id].sort());
  assert.deepEqual(sup.getState().reviewClosed, []);
  const asked = store.upsertQuestion(scanAsk(askedAt));
  assert.deepEqual([asked.id, asked.suppressed], [first.id, undefined], "the scan's ask is the reopened card");

  // Its day runs from the reopen. Unanswered again, it closes again and is
  // offered again.
  clock.now += 23 * HOUR;
  assert.equal(store.question(first.id).status, "open");
  clock.now += 2 * HOUR;
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);
  assert.deepEqual(sup.getState().reviewClosed.filter((q) => q.threadKey === SESSION).map((q) => [q.id, q.status]), [[first.id, "expired"]]);
  // Only what the review closed, or an agent question nobody answered.
  const notice = store.upsertQuestion({ dedupeKey: `stuck:${SESSION}`, kind: "stuck", threadKey: SESSION, title: "Stuck", body: "No progress.", options: ["ok"] });
  clock.now += 25 * HOUR;
  assert.equal(store.question(notice.id).status, "expired");
  assert.equal(sup.reopenReviewed(notice.id), null);
});

test("time the service was not running is not counted against an open agent question", (t) => {
  const { dir, clock, store } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  const sessions = Array.from({ length: 20 }, (_, i) => `paseo:srv.s${i}`);
  const asks = sessions.map((session) => store.upsertQuestion(scanAsk(askedAt, {}, session)));
  const stuck = store.upsertQuestion({ dedupeKey: `stuck:${SESSION}`, kind: "stuck", threadKey: SESSION, title: "Stuck", body: "No progress.", options: ["ok"] });
  const later = store.upsertQuestion(scanAsk(askedAt, {}, "paseo:srv.later"));
  const start = clock.now;
  store.snoozeQuestion(later.id, start + 30 * HOUR);

  // Ten hours of scans, then the node is off for 26 hours. Counted by the
  // wall clock, every open question would be past its day on the first read
  // after, with nothing left to bring it back.
  clock.now = start + 10 * HOUR;
  show(store, clock, []);
  clock.now = start + 36 * HOUR;
  const restarted = new FleetStore({ dir, now: () => clock.now });
  assert.deepEqual(asks.map((q) => restarted.question(q.id).status), sessions.map(() => "open"), "the owner had ten hours with them, not a day");
  // The outage is kept apart from the questions. Each still says when it was
  // put to the owner, and shows the time it will really run out.
  assert.deepEqual(restarted.state.downtime, [{ from: start + 10 * HOUR, to: start + 36 * HOUR }]);
  assert.deepEqual(asks.map((q) => [restarted.question(q.id).liveSince, restarted.question(q.id).createdAt, restarted.question(q.id).expiresAt]),
    asks.map((q) => [undefined, q.createdAt, iso(start + 50 * HOUR)]));
  assert.equal(restarted.question(stuck.id).status, "expired", "an operational card keeps its clock");
  // The owner's Later ended when the owner said, while the node was off: the
  // question is shown from the restart and has its day from there.
  assert.equal(isQuestionSnoozed(restarted.question(later.id), clock.now), false);

  // The fourteen hours they had left, then they expire and stay closed.
  clock.now = start + 49 * HOUR;
  assert.deepEqual(asks.map((q) => restarted.question(q.id).status), sessions.map(() => "open"));
  clock.now = start + 51 * HOUR;
  assert.deepEqual(asks.map((q) => restarted.question(q.id).status), sessions.map(() => "expired"));
  assert.equal(restarted.question(later.id).status, "open");
  clock.now = start + 61 * HOUR;
  assert.equal(restarted.question(later.id).status, "expired");
  assert.equal(restarted.upsertQuestion(scanAsk(askedAt, {}, sessions[0])).suppressed, true);
});

test("a service that keeps crashing on start is one outage, however many starts it takes: the owner had none of that time", (t) => {
  const { dir, clock, store } = storeAt(t);
  const ask = store.upsertQuestion(scanAsk(iso(clock.now - HOUR)));
  const start = clock.now;
  // An hour of scans, then thirty hours in which the service is started every
  // thirty seconds and dies five seconds later, each start opening the state.
  clock.now = start + HOUR;
  show(store, clock, []);
  let last = store;
  for (let at = start + HOUR + 30_000; at <= start + 31 * HOUR; at += 30_000) {
    clock.now = at;
    last = new FleetStore({ dir, now: () => clock.now });
    clock.now = at + 5_000;
    show(last, clock, []);
  }
  assert.equal(last.question(ask.id).status, "open", "an hour was all the owner had");
  assert.equal(last.state.downtime.length, 1, "3,600 starts of one outage are one span, not the 500 the list keeps");
  assert.deepEqual(last.state.downtime[0], { from: start + HOUR, to: start + 31 * HOUR });
  // It runs again: the twenty-three hours left, then the question expires.
  clock.now = start + 31 * HOUR + 22 * HOUR;
  assert.equal(last.question(ask.id).status, "open");
  clock.now = start + 31 * HOUR + 24 * HOUR;
  assert.equal(last.question(ask.id).status, "expired");
  // A stop that follows more than a minute of running is its own outage.
  const again = last.upsertQuestion(scanAsk(iso(clock.now), {}, "paseo:srv.other"));
  show(last, clock, []);
  clock.now += 3 * HOUR;
  const later = new FleetStore({ dir, now: () => clock.now });
  assert.equal(later.state.downtime.length, 2);
  assert.equal(later.question(again.id).status, "open");
});

test("a restart or a reload of the state file changes no card's revision, and a reload moves no question's day: the owner's tap still lands", async (t) => {
  const { dir, clock } = storeAt(t);
  // One running service: the Supervisor and the route a device talks to.
  const boot = () => {
    const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
    const route = createFleetRoute({ supervisor: sup });
    return { store: sup.store, call: (method, at, body = null) => route(method, at, new URL(`http://localhost${at}`), async () => body) };
  };
  let node = boot();
  const askedAt = iso(clock.now - HOUR);
  show(node.store, clock, [row(askedAt)]);
  const ask = node.store.upsertQuestion(scanAsk(askedAt));
  const stuck = node.store.upsertQuestion({ dedupeKey: `stuck:${SESSION}`, kind: "stuck", threadKey: SESSION, title: "Stuck", body: "No progress.", options: ["keep going", "stop"] });
  clock.now += 10 * 60_000;
  show(node.store, clock, [row(askedAt)]);
  // The revision of each card as a device is shown it, and the question's
  // day: when it was put to the owner and when it runs out.
  const revisions = async () => {
    const { cards } = (await node.call("GET", "/fleet/api/state")).body;
    return [ask, stuck].map((q) => cards.find((card) => card.questionId === q.id).revision);
  };
  const day = () => {
    const q = node.store.question(ask.id);
    return [q.liveSince, q.createdAt, q.expiresAt];
  };
  const shown = await revisions();
  const expiresAt = Date.parse(ask.expiresAt);
  assert.deepEqual(day(), [undefined, ask.createdAt, iso(expiresAt)]);

  // The service restarted twenty times on 2026-12-16. Each restart gave every
  // open agent question a new revision, so the owner's next tap was refused
  // with "This decision changed since it was shown".
  let down = 0;
  for (const off of [20_000, 3 * HOUR]) {
    clock.now += off;
    down += off;
    node = boot();
    assert.deepEqual(await revisions(), shown, `after ${off / 1000} seconds off: the same decisions`);
    assert.deepEqual(day(), [undefined, ask.createdAt, iso(expiresAt + down)], "put to the owner when it was; it runs out later by the time off");
  }

  // The running service reads its state file again each time it claims a
  // provider failover. Nothing was down: no question's day moves at all.
  const before = JSON.stringify([day(), node.store.state.downtime]);
  for (let claim = 0; claim < 6; claim += 1) {
    clock.now += 4 * 60_000;
    node.store.claimFailoverIntent(`paseo:srv.other${claim}`, { detail: "probe" });
  }
  assert.equal(JSON.stringify([day(), node.store.state.downtime]), before);
  assert.deepEqual(await revisions(), shown);

  // The tap carries the revision the device was shown before the restarts.
  const act = (revision) => node.call("POST", `/fleet/api/cards/${ask.id}/act`, { op: "primary", expected: { revision } });
  const tap = await act(shown[0]);
  assert.deepEqual([tap.status, tap.body.code === "stale"], [200, false], "not refused as a changed decision");
  const other = await act("0".repeat(16));
  assert.deepEqual([other.status, other.body.reason], [409, "superseded"], "another decision's revision still is");
});

test("the first start on this build reads the outage from the state file's age, which an older build did not write down", (t) => {
  const { dir, clock } = storeAt(t);
  const file = path.join(dir, "state.json");
  // Both cards were put to the owner forty hours ago. The file was last
  // written thirty hours ago, so the service ran for ten of them.
  const open = { status: "open", answer: null, createdAt: iso(clock.now - 40 * HOUR), updatedAt: iso(clock.now - 30 * HOUR), lastAskedAt: iso(clock.now - 30 * HOUR), expiresAt: iso(clock.now - 16 * HOUR) };
  fs.writeFileSync(file, JSON.stringify({
    questions: [
      { id: "fq_ask", ...scanAsk(iso(clock.now - 41 * HOUR)), ...open },
      { id: "fq_stuck", dedupeKey: `stuck:${SESSION}`, kind: "stuck", threadKey: SESSION, title: "Stuck", body: "No progress.", options: ["ok"], ...open }
    ]
  }));
  // The file's age is on the machine's clock, as its timestamp is.
  const written = new Date(Date.now() - 30 * HOUR);
  fs.utimesSync(file, written, written);
  const store = new FleetStore({ dir, now: () => clock.now });
  assert.equal(store.question("fq_ask").status, "open", "the owner had ten hours with it");
  assert.equal(store.question("fq_stuck").status, "expired", "an operational card keeps its clock");
  clock.now += 13 * HOUR;
  assert.equal(store.question("fq_ask").status, "open");
  clock.now += 2 * HOUR;
  assert.equal(store.question("fq_ask").status, "expired", "its fourteen hours are over");
});

test("a host that slept without a restart did not give the owner that time: the service's minute marks stopped, and the gap is left out", (t) => {
  const { dir, clock } = storeAt(t);
  const sup = new FleetSupervisor({ dataDir: dir, config: { enabled: true, mode: "observe", storage: { enabled: false }, paseo: { enabled: false } }, deps: { now: () => clock.now } });
  t.after(() => sup.stop());
  const store = sup.store;
  const askedAt = iso(clock.now - HOUR);
  const ask = store.upsertQuestion(scanAsk(askedAt));
  const stuck = store.upsertQuestion({ dedupeKey: `stuck:${SESSION}`, kind: "stuck", threadKey: SESSION, title: "Stuck", body: "No progress.", options: ["ok"] });
  const start = clock.now;
  // The started service marks itself running, and then once a minute.
  assert.equal(sup.start(), true);

  // The laptop lid closes for sixty hours. The process is the same one when
  // it wakes, and whatever touches the store first sees the marks stopped.
  // Until 2026-12-17 every open agent question expired on that first read
  // and nothing brought it back.
  clock.now += 60 * HOUR;
  assert.equal(store.question(ask.id).status, "open");
  assert.equal(store.question(stuck.id).status, "expired", "an operational card keeps its clock");
  assert.deepEqual(store.state.downtime, [{ from: start, to: start + 60 * HOUR }]);
  assert.deepEqual([store.question(ask.id).liveSince, store.question(ask.id).expiresAt], [undefined, iso(start + 84 * HOUR)]);

  // Awake, the timer marks every minute (here the test is that timer). The
  // question has its whole day, then runs out and stays closed.
  const run = (minutes) => {
    for (let minute = 0; minute < minutes; minute += 1) {
      clock.now += 60_000;
      store.markRunning();
    }
  };
  run(23 * 60);
  assert.equal(store.question(ask.id).status, "open");
  run(2 * 60);
  assert.equal(store.question(ask.id).status, "expired");
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true);
  assert.equal(store.state.downtime.length, 1, "a service that runs leaves nothing more out");

  // A mark nine minutes late is a slow minute, not a sleep.
  const next = store.upsertQuestion(scanAsk(askedAt, {}, "paseo:srv.next"));
  clock.now += 9 * 60_000;
  store.markRunning();
  assert.equal(store.state.downtime.length, 1);
  // Stopped on purpose, no marks are due: a quiet day is a day again.
  sup.stop();
  clock.now += 25 * HOUR;
  assert.equal(store.question(next.id).status, "expired");
  assert.equal(store.state.downtime.length, 1);
});

test("the close of another card on the session neither frees the agent's own question nor closes one the owner never saw", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  const pr = (head) => ({ ref: PR, state: "OPEN", head: head.slice(0, 10) });
  const mergeCard = (head) => ({ dedupeKey: `ready:${PR}:${head}`, kind: "ready", threadKey: SESSION, prRef: PR, askedHead: head, title: "#12 ready. Merge?", options: ["merge", "later"] });
  // The agent's question names no PR of its own: it stands at the commit
  // its session's PR was at.
  show(store, clock, [row(askedAt, { pr: pr(HEAD_A) })]);
  const own = store.upsertQuestion(scanAsk(askedAt));
  clock.now += 25 * HOUR;
  assert.equal(store.question(own.id).status, "expired");

  // The session's merge card comes and goes three ways. Each close is the
  // session's last one from then on, and none says anything of the question.
  const closes = [
    (id) => store.resolveQuestion(id, "PR no longer ready: CI running"),
    (id) => store.answerQuestion(id, "later", { by: "owner" }),
    (id) => { clock.now += 25 * HOUR; store.question(id); }
  ];
  for (const [i, close] of closes.entries()) {
    clock.now += 2 * HOUR;
    const card = store.upsertQuestion({ ...mergeCard(HEAD_A), dedupeKey: `ready:${PR}:${HEAD_A}:${i}` });
    assert.equal(card.status, "open");
    close(card.id);
    assert.equal(store.state.consideredAsks[SESSION].questionId, card.id);
    assert.equal(store.upsertQuestion(scanAsk(askedAt)).suppressed, true, `after close ${i}`);
    flood(store, clock);
    const again = store.upsertQuestion(scanAsk(askedAt));
    assert.deepEqual([again.suppressed, again.id], [true, own.id], `after close ${i} and 200 notices: the one closed card, kept for the owner`);
  }
  // A commit on the session's PR still brings the question back.
  show(store, clock, [row(askedAt, { pr: pr(HEAD_B) })]);
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).status, "open");

  // A goal gate about an older message runs out after a merge card opened.
  // The agent's newer message, written before that merge card, was never
  // put to the owner: the merge card's opening time is not that message
  // considered.
  const OTHER = "paseo:srv.other";
  const gate = store.upsertQuestion({ ...scanAsk(askedAt, {}, OTHER), dedupeKey: `goal-gate:${OTHER}:deploy_approval:abc`, title: "Ready to deploy?", meta: { goalContractId: "gc_1", ownerGate: "deploy_approval" } });
  clock.now += 20 * HOUR;
  const newerAt = iso(clock.now);
  clock.now += 5 * 60_000;
  const ready = store.upsertQuestion({ ...mergeCard(HEAD_A), threadKey: OTHER, dedupeKey: `ready:acme/app#13:${HEAD_A}`, prRef: "acme/app#13" });
  clock.now += HOUR;
  store.resolveQuestion(ready.id, "PR no longer ready: CI running");
  clock.now += 4 * HOUR;
  assert.equal(store.question(gate.id).status, "expired");
  const never = store.upsertQuestion(scanAsk(newerAt, { body: "A question the owner has never been shown." }, OTHER));
  assert.deepEqual([never.status, never.suppressed], ["open", undefined]);
});

test("a record kept before this change holds the agent's own question only when that is what was closed", (t) => {
  const { dir, clock } = storeAt(t);
  const askedAt = iso(clock.now - 3 * DAY);
  const MERGE = "paseo:srv.merge";
  const ASKED = "paseo:srv.asked";
  const GONE = "paseo:srv.gone";
  const closedAt = clock.now - DAY;
  const expired = { status: "expired", answer: null, createdAt: iso(closedAt - DAY), expiredAt: iso(closedAt), lastAskedAt: iso(closedAt), updatedAt: iso(closedAt) };
  const record = (questionId) => ({ at: closedAt - DAY, closedAt, outcome: "expired", reason: null, prRef: null, head: null, questionId });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    snapshot: { at: iso(clock.now), threads: [MERGE, ASKED, GONE].map((session) => row(askedAt, {}, session)) },
    questions: [
      { id: "fq_merge", dedupeKey: `ready:${PR}:${HEAD_A}`, kind: "ready", threadKey: MERGE, prRef: PR, askedHead: HEAD_A, title: "#12 ready. Merge?", options: ["merge", "later"], ...expired },
      { id: "fq_asked", ...scanAsk(askedAt, {}, ASKED), ...expired }
    ],
    // As written until 2026-12-17: one record per session, which does not
    // say what kind of card was closed.
    consideredAsks: { [MERGE]: record("fq_merge"), [ASKED]: record("fq_asked"), [GONE]: record("fq_gone") }
  }));
  const store = new FleetStore({ dir, now: () => clock.now });
  assert.deepEqual([MERGE, ASKED, GONE].map((session) => store.state.consideredAsks[session].kind), ["ready", "agent-ask", null]);

  // A merge card ran out: the agent's question on that session was never
  // put to the owner, and is.
  const never = store.upsertQuestion(scanAsk(askedAt, {}, MERGE));
  assert.deepEqual([never.status, never.suppressed], ["open", undefined]);
  // The agent's own question ran out: held, also once its card is gone.
  assert.deepEqual([store.upsertQuestion(scanAsk(askedAt, {}, ASKED)).suppressed, store.upsertQuestion(rewordedAsk(askedAt)).suppressed], [true, undefined]);
  flood(store, clock);
  assert.equal(store.upsertQuestion(scanAsk(askedAt, {}, ASKED)).id, "fq_asked");
  // Its card is gone and nothing says what it was. It counts as the agent's
  // own question, as it did, and the owner is shown it for reopening.
  const gone = store.upsertQuestion(scanAsk(askedAt, {}, GONE));
  assert.deepEqual([gone.suppressed, gone.id, gone.status], [true, "fq_gone", "expired"]);
  assert.deepEqual(store.reviewClosed().map((q) => q.id).sort(), ["fq_asked", "fq_gone"]);
});

test("a hold the Supervisor asks about is held under its own key: when what it waits on changes, it is a new ask", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt, { pr: { ref: PR, state: "OPEN", head: "aaaaaaaaaa" } })]);
  const held = (hash, left) => scanAsk(askedAt, { dedupeKey: `held:${SESSION}:${hash}`, prRef: PR, askedHead: HEAD_A, title: "Billing export: waits on your go. OK?", body: `${PR}: the agent answered and waits on you. Left: ${left}.`, options: ["go ahead", "wait"] });
  const waiting = store.upsertQuestion(held("ci-and-go", "CI running; owner go"));
  store.closeByReview(waiting.id, { category: "stale", reason: "CI is still running; nothing to decide yet." });
  clock.now += 30 * 60_000;
  assert.equal(store.upsertQuestion(held("ci-and-go", "CI running; owner go")).suppressed, true);
  // CI finishes on the same commit, with no new agent message: the hold is
  // keyed on what is left, and only the owner's go is.
  const ready = store.upsertQuestion(held("go", "owner go"));
  assert.deepEqual([ready.status, ready.suppressed], ["open", undefined]);
  // Left unanswered, that one stays closed under its key in its turn.
  clock.now += 25 * HOUR;
  assert.equal(store.question(ready.id).status, "expired");
  flood(store, clock);
  clock.now += 3 * DAY;
  assert.equal(store.upsertQuestion(held("go", "owner go")).suppressed, true);
});

test("an agent question a rule closed because its PR merged or closed stays closed: no reopening, no new card", (t) => {
  // The rule says that its close is final. Its reason is for people, and
  // the Supervisor words it many ways for one merged PR.
  for (const reason of ["#12 merged", "#12 already closed", "#12 complete and merged externally", "acme/app#12 merged (admin merge)", "merged acme/app#12", "auto admin merged acme/app#12"]) {
    const { store, clock } = storeAt(t);
    const askedAt = iso(clock.now - HOUR);
    const mergeAsk = scanAsk(askedAt, { prRef: PR, askedHead: HEAD_A, mergeAsk: true, title: "Billing export: wants to merge. OK?", body: "Merge #12?" });
    show(store, clock, [row(askedAt, { pr: { ref: PR, state: "OPEN", head: "aaaaaaaaaa" } })]);
    const first = store.upsertQuestion(mergeAsk);
    store.resolveQuestion(first.id, reason, { final: true });
    // One node, 2026-12-17: seven such cards were reopened 221 times, the
    // rule closing each again on the next scan.
    for (const minutes of [10, 20, 50, 120, 3 * 24 * 60]) {
      clock.now += minutes * 60_000;
      const again = store.upsertQuestion(mergeAsk);
      assert.deepEqual([again.suppressed, again.id, again.status], [true, first.id, "resolved"], `${reason}: ${minutes} minutes on`);
      assert.equal(store.upsertQuestion(rewordedAsk(askedAt)).suppressed, true, `${reason}: in other words`);
    }
    assert.equal(store.question(first.id).reopenHistory, undefined);
    // The rule would close it again, so it is not offered for reopening,
    // and its card is not kept or put back for that.
    assert.deepEqual(store.reviewClosed(), []);
    clock.now += 25 * HOUR;
    flood(store, clock);
    assert.equal(store.question(first.id), null);
    assert.deepEqual([store.upsertQuestion(mergeAsk).suppressed, store.upsertQuestion(mergeAsk).id], [true, null], reason);
    assert.deepEqual(agentCards(store), []);
    // What the agent says after the merge is a new question.
    assert.equal(store.upsertQuestion(scanAsk(iso(clock.now - 60_000), { body: "Merged. Deploy now or wait for Monday?" })).status, "open");
  }
});

test("a rule's close is final only when the rule says so; its wording decides only for a close recorded before this change", (t) => {
  // A rule that does not say so closed on a condition that can come back,
  // however its reason reads: asked again, the question is back.
  const { dir, clock, store } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt)]);
  const unsaid = store.upsertQuestion(scanAsk(askedAt));
  store.resolveQuestion(unsaid.id, "#12 merged");
  clock.now += 10 * 60_000;
  const back = store.upsertQuestion(scanAsk(askedAt));
  assert.deepEqual([back.id, back.status, back.reopened], [unsaid.id, "open", true]);

  // Two closes an older build recorded. Neither says whether it is final.
  // The first is worded as that build worded a merged PR, and stands; the
  // other is a rule whose condition ended, and its ask is owed again.
  const MERGED = "paseo:srv.merged";
  const CI = "paseo:srv.ci";
  const closedAt = clock.now - 2 * HOUR;
  const closed = (session, resolveReason) => ({
    ...scanAsk(askedAt, {}, session), status: "resolved", answer: null, resolveReason,
    createdAt: iso(closedAt - HOUR), answeredAt: iso(closedAt), updatedAt: iso(closedAt), lastAskedAt: iso(closedAt)
  });
  const legacy = path.join(dir, "legacy");
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, "state.json"), JSON.stringify({
    snapshot: { at: iso(clock.now), threads: [row(askedAt, {}, MERGED), row(askedAt, {}, CI)] },
    questions: [
      { id: "fq_merged", ...closed(MERGED, "#12 already merged") },
      { id: "fq_ci", ...closed(CI, "PR no longer ready: CI running") }
    ]
  }));
  const older = new FleetStore({ dir: legacy, now: () => clock.now });
  const held = older.upsertQuestion(scanAsk(askedAt, {}, MERGED));
  assert.deepEqual([held.suppressed, held.id, held.status], [true, "fq_merged", "resolved"]);
  const owed = older.upsertQuestion(scanAsk(askedAt, {}, CI));
  assert.deepEqual([owed.status, owed.suppressed], ["open", undefined]);
});

test("every rule of the Supervisor that closes a question on a merged or closed PR says the close is final", (t) => {
  // Each case is one rule, run on an open question as a scan or the owner's
  // Merge runs it. Until 2026-12-17 the store told a final close by two
  // wordings, and the three marked "missed" reopened on the next scan.
  const mergedAt = (clock) => iso(clock.now - 10 * 60_000);
  const gate = (askedAt) => scanAsk(askedAt, {
    dedupeKey: `goal-gate:${SESSION}:deploy_approval:abc`, prRef: PR, title: "Ready to deploy & QA? Billing export", meta: { goalContractId: "gc_1", ownerGate: "deploy_approval" }
  });
  const gateRule = (title, reply) => (sup) => {
    sup.lastPrs.set(PR, { ref: PR, state: "MERGED", title });
    sup.lastThreads.set(SESSION, { key: SESSION, lastAgentFull: reply, lastAgentText: reply, prRefs: [PR] });
    sup.settleMergedMergeCards();
  };
  const cases = [
    {
      name: "the PR's other cards after a merge (missed)", reason: "acme/app#12 merged (admin merge)",
      ask: (askedAt) => scanAsk(askedAt, { prRef: PR, title: "Billing export: ready to merge #12?", body: "CI is green. Merge #12?", options: ["merge", "later"] }),
      rule: (sup) => sup.clearMergedPrCards(PR, { via: "admin merge" })
    },
    {
      name: "a deploy gate whose PR was merged by someone else (missed)", reason: "#12 complete and merged externally",
      ask: gate, rule: gateRule("Feature: billing export", "PR #12 is complete and was merged externally. Nothing else to do.")
    },
    {
      name: "a deploy gate whose PR deploys nothing", reason: "#12 merged (non-deploy PR)",
      ask: gate, rule: gateRule("docs: fix a typo in the README", "Pushed the docs.")
    },
    {
      name: "a question about a PR found merged", reason: "#12 already merged",
      ask: (askedAt) => scanAsk(askedAt, { prRef: PR }),
      rule: (sup, clock) => sup.reapGhostQuestions({ prs: new Map([[PR, { ref: PR, state: "MERGED", mergedAt: mergedAt(clock) }]]) })
    },
    {
      name: "a merge ask whose PR is verified merged", reason: "#12 merged",
      ask: (askedAt) => scanAsk(askedAt, { prRef: PR, mergeAsk: true, title: "Billing export: wants to merge. OK?", body: "Merge #12?" }),
      again: (askedAt) => scanAsk(askedAt, { prRef: PR }),
      rule: (sup, clock) => {
        sup.store.recordTerminalPr(PR, { state: "MERGED", mergedAt: mergedAt(clock) });
        sup.settleMergedMergeCards();
      }
    }
  ];
  for (const { name, reason, ask, again = ask, rule } of cases) {
    const { dir, clock } = storeAt(t);
    const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
    const askedAt = iso(clock.now - HOUR);
    const first = sup.store.upsertQuestion(ask(askedAt));
    rule(sup, clock);
    const closed = sup.store.question(first.id);
    assert.deepEqual([closed.status, closed.resolveReason, closed.resolvedFinal], ["resolved", reason, true], name);
    for (const minutes of [10, 120, 3 * 24 * 60]) {
      clock.now += minutes * 60_000;
      const asked = sup.store.upsertQuestion(again(askedAt));
      assert.deepEqual([asked.suppressed, asked.status], [true, "resolved"], `${name}: ${minutes} minutes on`);
    }
    assert.deepEqual(agentCards(sup.store).map((q) => [q.id, q.status, q.reopenHistory]), [[first.id, "resolved", undefined]], name);
  }
});

test("a goal gate nobody answered stays closed under its own key after its card left the history; a renewed gate is a new ask", (t) => {
  const { store, clock } = storeAt(t);
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt)]);
  const gate = (key) => ({ ...scanAsk(askedAt), dedupeKey: key, title: "Ready to deploy & QA? Billing export", meta: { goalContractId: "gc_1", ownerGate: "deploy_approval" } });
  const KEY = `goal-gate:${SESSION}:deploy_approval:abc`;
  const first = store.upsertQuestion(gate(KEY));
  clock.now += 25 * HOUR;
  assert.equal(store.question(first.id).status, "expired");
  clock.now += 2 * DAY;
  flood(store, clock);
  assert.equal(store.question(first.id), null, "the expired gate fell out of the history");
  for (let scan = 1; scan <= 30; scan += 1) {
    clock.now += 10 * 60_000;
    const again = store.upsertQuestion(gate(KEY));
    assert.deepEqual([again.suppressed, again.id, again.status], [true, first.id, "expired"], `scan ${scan}`);
    if (scan % 10 === 0) flood(store, clock);
  }
  assert.deepEqual(store.reviewClosed().map((q) => q.id), [first.id], "offered for reopening");

  // The agent's own question about the same message is another decision:
  // neither close holds the other's ask.
  const own = store.upsertQuestion(scanAsk(askedAt));
  assert.equal(own.status, "open");
  store.closeByReview(own.id, { category: "stale", reason: "The agent only reports; nothing is asked of the owner." });
  assert.deepEqual([store.upsertQuestion(gate(KEY)).id, store.upsertQuestion(scanAsk(askedAt)).id], [first.id, own.id]);
  // Another round of the gate has another key.
  assert.equal(store.upsertQuestion(gate(`goal-gate:${SESSION}:deploy_approval:r1:abc`)).status, "open");
});

test("a mute ending returns the ask, also when an earlier close of the same message is remembered", (t) => {
  // A state written before this change: the ask ran out once, came back on
  // the old clock and is open. The session's record is still that expiry.
  const { dir, clock } = storeAt(t);
  const askedAt = iso(clock.now - 3 * DAY);
  const ranOutAt = clock.now - 2 * DAY;
  const card = (id, extra) => ({ id, ...scanAsk(askedAt), answer: null, updatedAt: iso(clock.now - HOUR), ...extra });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    questions: [
      card("fq_ran_out", { status: "expired", createdAt: iso(ranOutAt - DAY), expiredAt: iso(ranOutAt), lastAskedAt: iso(clock.now - DAY) }),
      card("fq_back", { status: "open", createdAt: iso(clock.now - HOUR), lastAskedAt: iso(clock.now - 60_000), expiresAt: iso(clock.now + 23 * HOUR) })
    ],
    consideredAsks: { [SESSION]: { at: Date.parse(askedAt), closedAt: ranOutAt, outcome: "expired", reason: null, prRef: null, head: null, questionId: "fq_ran_out" } }
  }));
  const store = new FleetStore({ dir, now: () => clock.now });
  const muteThenAsk = (id, ask, session = SESSION) => {
    store.mute(session, clock.now + 2 * HOUR);
    store.resolveQuestion(id, "muted by owner");
    clock.now += 2 * HOUR + 5 * 60_000;
    return store.upsertQuestion(ask);
  };
  assert.equal(store.upsertQuestion(scanAsk(askedAt)).id, "fq_back");
  const back = muteThenAsk("fq_back", scanAsk(askedAt));
  assert.deepEqual([back.status, back.suppressed], ["open", undefined], "the mute is over: the ask is owed again");
  assert.deepEqual(sweep(store, clock), []);

  // The same on this build: the ask ran out, a commit brought it back, the
  // owner muted the session. The first card's expiry is not the ask's last
  // close any more.
  const OTHER = "paseo:srv.other";
  const pr = (head) => ({ ref: PR, state: "OPEN", head: head.slice(0, 10) });
  show(store, clock, [row(askedAt, { pr: pr(HEAD_A) }, OTHER)]);
  const first = store.upsertQuestion(scanAsk(askedAt, {}, OTHER));
  clock.now += 25 * HOUR;
  assert.equal(store.question(first.id).status, "expired");
  show(store, clock, [row(askedAt, { pr: pr(HEAD_B) }, OTHER)]);
  const second = store.upsertQuestion(scanAsk(askedAt, {}, OTHER));
  assert.equal(second.status, "open", "a new commit");
  const third = muteThenAsk(second.id, scanAsk(askedAt, {}, OTHER), OTHER);
  assert.deepEqual([third.status, third.suppressed], ["open", undefined]);
  assert.notEqual(third.id, first.id);
});

for (const [ending, end] of Object.entries(endings)) {
  test(`a question ${ending} stays closed when the agent raises a newer question card that is then answered or closed by a rule`, (t) => {
    const settles = {
      "the owner answers the card": (store, id) => store.answerQuestion(id, "A", { by: "owner" }),
      "a rule closes the card": (store, id) => store.resolveQuestion(id, "question card already answered in Paseo")
    };
    for (const [settled, settle] of Object.entries(settles)) {
      const { store, clock } = storeAt(t);
      const askedAt = iso(clock.now - HOUR);
      show(store, clock, [row(askedAt)]);
      const first = store.upsertQuestion(scanAsk(askedAt));
      end(store, clock, first.id);

      // The agent raises a question card: a newer ask, which opens.
      clock.now += 2 * HOUR;
      const card = store.upsertQuestion({ dedupeKey: `card:${SESSION}:item1`, kind: "agent-card", threadKey: SESSION, title: "Billing export: pick", body: "A or B?", options: ["open thread"], agentAskedAt: iso(clock.now - 60_000) });
      assert.deepEqual([card.status, card.suppressed], ["open", undefined]);
      settle(store, card.id);

      // The agent wrote nothing new, so the scan asks about its older message
      // again. Nothing changed about that one: its close stands.
      clock.now += 3 * HOUR;
      const again = store.upsertQuestion(scanAsk(askedAt));
      assert.deepEqual([again.suppressed, again.id], [true, first.id], settled);
      assert.equal(store.upsertQuestion(rewordedAsk(askedAt)).suppressed, true, `${settled}: the same message in other words`);
      assert.deepEqual(sweep(store, clock), [], settled);
      // Also once both cards have left the history.
      clock.now += 25 * HOUR;
      flood(store, clock);
      assert.deepEqual([store.question(first.id), store.question(card.id)], [null, null]);
      const later = store.upsertQuestion(scanAsk(askedAt));
      assert.deepEqual([later.suppressed, later.id, later.status], [true, first.id, closedAs[ending]], settled);
      assert.deepEqual(agentCards(store).map((q) => q.id), [first.id], `${settled}: no card was made for the older message again`);
    }
  });
}

test("a review close that cites a PR merged before the agent asked brings the question back once, and the close of that second card stands", (t) => {
  // Each scan the review closes what the scan before opened, the scan asks
  // under its key and the sweep under its own. `ask` and `sweeps` say which
  // of the two run.
  const scans = ({ ask, sweeps }) => {
    const { store, clock } = storeAt(t);
    const askedAt = iso(clock.now - HOUR);
    // The agent asked two hours after its PR merged, and the review's reason
    // cites that merge: it says nothing about this ask.
    const threads = [row(askedAt, { pr: { ref: PR, state: "MERGED", mergedAt: iso(clock.now - 3 * HOUR), head: "aaaaaaaaaa" } })];
    const cards = [];
    const fresh = [];
    for (let scan = 1; scan <= 48; scan += 1) {
      clock.now += HOUR;
      show(store, clock, threads);
      for (const id of fresh.splice(0)) store.closeByReview(id, { category: "stale", reason: "PR #12 is merged; nothing left to decide" });
      const opened = [
        ...(ask ? [store.upsertQuestion(scanAsk(askedAt, { prRef: PR }))] : []),
        ...(sweeps ? sweep(store, clock).map((surfaced) => store.question(surfaced.questionId)) : [])
      ].filter((q) => q.status === "open" && !q.suppressed && !cards.includes(q.id));
      for (const q of opened) {
        cards.push(q.id);
        fresh.push(q.id);
      }
    }
    return { store, clock, askedAt, cards };
  };
  // Until 2026-12-17 the two took turns for good: each one's new card ended
  // what was remembered of the other's close. 47 cards in these two days.
  const both = scans({ ask: true, sweeps: true });
  assert.equal(both.cards.length, 2, "the scan's card, and one more look from the sweep");
  const [first, second] = both.cards.map((id) => both.store.question(id));
  assert.deepEqual([first.resolvedBy, first.secondLook, second.resolvedBy, second.secondLook], ["review", undefined, "review", true]);
  assert.equal(both.store.state.consideredAsks[SESSION].secondLook, true);
  assert.deepEqual(both.store.openQuestions(), []);
  // Either one alone asks once, as before.
  assert.equal(scans({ ask: true, sweeps: false }).cards.length, 1);
  assert.equal(scans({ ask: false, sweeps: true }).cards.length, 1);

  // A newer agent message is a change, and a new question.
  const newerAt = iso(both.clock.now - 60_000);
  const newer = both.store.upsertQuestion(scanAsk(newerAt, { prRef: PR, body: "Merged. Deploy now or wait for Monday?" }));
  assert.deepEqual([newer.status, newer.suppressed, newer.secondLook], ["open", undefined, undefined]);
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

test("full scans: an unanswered question is carded once in four days and stays on the Cleared list, and a new message is carded", async (t) => {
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
  // minutes when its closed card had left the history. Now the closed card
  // stays, whatever else comes and goes, for the owner to reopen.
  for (let hour = 3; hour <= 96; hour += 3) {
    clock.now += 3 * HOUR;
    await scan();
    if (hour >= 27) {
      flood(sup.store, clock);
      assert.equal(sup.store.question(first).status, "expired", `hour ${hour}`);
      assert.deepEqual(sup.getState().reviewClosed.map((q) => q.id), [first], `hour ${hour}: on the Cleared list`);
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
