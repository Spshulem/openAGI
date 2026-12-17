// Needs You: a session whose ask was considered and closed is not carded
// again until the session changes.
// On 2026-12-16 one node made 1,014 of its 1,821 cards this way in 17 hours:
// the portfolio sweep carded an old session, a rule or the review closed the
// card minutes later, the closed record fell out of the 200-record question
// history (kept full by "finished" notices whose ask time is refreshed every
// scan), and the sweep carded the session again. Two sessions last heard
// from on Nov 23 and Dec 3 were carded about 25 times each.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetStore } from "../src/fleet/store.js";
import { reconcileOrphanedDecisions } from "../src/fleet/portfolio.js";
import { FleetSupervisor, settledAsk } from "../src/fleet/supervisor.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SESSION = "paseo:srv.audit";
const REVIEW_REASON = "The note says nothing is needed from the owner now.";
const iso = (ms) => new Date(ms).toISOString();

function storeAt(t, start) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recard-loop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse(start) };
  return { dir, clock, store: new FleetStore({ dir, now: () => clock.now }) };
}

const session = (lastAgentAt, extra = {}) => ({
  key: SESSION,
  title: "Weekly audit",
  state: "needs-human",
  reason: "agent asks: decision",
  lastAgentAt,
  lastAgentText: "Audit note written. Nothing is needed from you now; say the word if you want the deep run.",
  ...extra
});

const sweep = (store, clock) => reconcileOrphanedDecisions({ store }, { now: clock.now }).surfaced;
const show = (store, clock, threads) => store.recordSnapshot({ at: iso(clock.now), threads });

const notice = (name) => ({ dedupeKey: `completed:paseo:srv.${name}:turn`, kind: "completed", threadKey: `paseo:srv.${name}`, title: `${name} finished`, body: "Done.", options: ["Got it"] });

// One scan's "finished" notices, as on the node this was found on: 157
// expired ones are asked again (which refreshes their ask time, so they
// always rank newest in the 200-record history), last scan's new ones are
// closed, and a dozen new ones arrive. Every other closed record shares the
// 43 slots left.
function scanNotices(store, scan) {
  for (let i = 0; i < 157; i += 1) store.upsertQuestion(notice(`standing${i}`));
  for (const q of store.openQuestions()) if (/\.job\d/.test(q.threadKey ?? "")) store.resolveQuestion(q.id, "done: finished");
  for (let i = 0; i < 12; i += 1) store.upsertQuestion(notice(`job${scan}x${i}`));
}

// The short way to the same place: 205 notices come and go, more closed
// records than the history keeps.
let floods = 0;
function flood(store, clock) {
  floods += 1;
  clock.now += 60_000;
  for (let i = 0; i < 205; i += 1) store.resolveQuestion(store.upsertQuestion(notice(`flood${floods}x${i}`)).id, "done: finished");
  store.upsertQuestion(notice(`flood${floods}last`));
}

// The loop as it ran: the session is carded and the review closes the card;
// then two hours of scans, the review closing any card the sweep makes again.
function reviewedThenTwoHoursOfScans(t) {
  const made = storeAt(t, "2026-12-16T00:00:00Z");
  const { store, clock } = made;
  const askedAt = iso(clock.now - 3 * DAY);
  show(store, clock, [session(askedAt)]);
  scanNotices(store, 0);
  // The standing notices expire (two hours) and stay in the history.
  clock.now += 3 * HOUR;
  scanNotices(store, 1);

  const [first] = sweep(store, clock);
  assert.ok(first, "the session is carded once");
  assert.ok(store.closeByReview(first.questionId, { category: "stale", reason: REVIEW_REASON }));
  assert.equal(sweep(store, clock).length, 0, "held while the closed card is remembered");

  const carded = [first.questionId];
  for (let scan = 2; scan <= 13; scan += 1) {
    clock.now += 10 * 60_000;
    scanNotices(store, scan);
    for (const again of sweep(store, clock)) {
      carded.push(again.questionId);
      store.closeByReview(again.questionId, { category: "stale", reason: REVIEW_REASON });
    }
  }
  return { ...made, askedAt, first, carded };
}

test("a session the review closed is not carded again, however many notices arrive and after its closed card has left the history", (t) => {
  const { store, clock, first, carded } = reviewedThenTwoHoursOfScans(t);
  assert.ok(store.state.questions.filter((q) => q.kind === "completed").length > 200, "the history is full of notices");
  assert.deepEqual(carded, [first.questionId], "one card for one agent message, however many scans follow");

  // A day on the closed card is no longer offered for reopening and leaves
  // the history, and every timed hold it had is over: the record alone holds.
  clock.now += 25 * HOUR;
  for (let scan = 14; scan <= 19; scan += 1) {
    clock.now += 10 * 60_000;
    scanNotices(store, scan);
    assert.deepEqual(sweep(store, clock), [], `scan ${scan}`);
  }
  assert.equal(store.question(first.questionId), null, "the closed card itself fell out of the history");
});

test("a new agent message after the closure is carded, once", (t) => {
  const { store, clock, first } = reviewedThenTwoHoursOfScans(t);
  const newAskAt = iso(clock.now - 60_000);
  show(store, clock, [session(newAskAt, { lastAgentText: "The deep run found a billing mismatch. Refund the customer or hold?" })]);
  const [second] = sweep(store, clock);
  assert.ok(second, "the new ask reaches the owner");
  assert.notEqual(second.questionId, first.questionId);
  assert.equal(store.question(second.questionId).agentAskedAt, newAskAt);
  assert.equal(store.question(second.questionId).body, "The deep run found a billing mismatch. Refund the customer or hold?");

  store.closeByReview(second.questionId, { category: "stale", reason: "The owner already chose to hold in chat." });
  clock.now += 2 * DAY;
  flood(store, clock);
  assert.equal(store.question(second.questionId), null);
  assert.equal(sweep(store, clock).length, 0, "and that message is remembered in turn");
});

test("the memory of a considered ask survives a restart and holds only sessions that were asked about", (t) => {
  const { dir, store, clock, askedAt, first } = reviewedThenTwoHoursOfScans(t);
  // Two days on: past every timed hold the closed card ever had, and the
  // card itself is gone.
  clock.now += 2 * DAY;
  scanNotices(store, 14);
  assert.equal(store.question(first.questionId), null);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(saved.questions.some((q) => q.id === first.questionId), false);
  // The session's record, which holds the sweep, and the standing close of
  // the agent's own question, which holds the scan's ask.
  assert.deepEqual(Object.keys(saved.consideredAsks), [SESSION, `ask:${SESSION}`], "300+ notices closed or expired and none is in it");
  for (const record of Object.values(saved.consideredAsks)) {
    assert.deepEqual(record, {
      at: Date.parse(askedAt), closedAt: Date.parse("2026-12-16T03:00:00Z"), outcome: "review", kind: "agent-ask", reason: REVIEW_REASON, prRef: null, head: null, questionId: first.questionId
    });
  }

  const restarted = new FleetStore({ dir, now: () => clock.now });
  assert.equal(sweep(restarted, clock).length, 0, "not carded again after a restart");
  show(restarted, clock, [session(iso(clock.now - 60_000), { lastAgentText: "Ship the fix now or wait for Monday?" })]);
  assert.equal(sweep(restarted, clock).length, 1, "a new agent message still gets through after a restart");
});

test("however the ask ended (owner answer, dismissal, expiry, a rule), the same message is not carded again", (t) => {
  const endings = {
    answered: (store, id) => store.answerQuestion(id, "open thread"),
    // 9a78c974 remembers a dismissal only for a session with no PR.
    dismissed: (store, id) => store.dismissQuestion(id),
    expired: (store, id, clock) => { clock.now += 25 * HOUR; store.question(id); },
    resolved: (store, id) => store.resolveQuestion(id, "auto-closed stale question (p=0.12): thread moved on")
  };
  for (const [outcome, end] of Object.entries(endings)) {
    const { store, clock } = storeAt(t, "2026-12-16T03:00:00Z");
    const pr = { ref: "acme/app#12", state: "OPEN", head: "aaaaaaaaaa" };
    show(store, clock, [session(iso(clock.now - HOUR), { pr })]);
    const [first] = sweep(store, clock);
    assert.ok(first, outcome);
    end(store, first.questionId, clock);
    assert.equal(store.question(first.questionId).status, outcome);
    flood(store, clock);
    assert.equal(store.question(first.questionId), null, `${outcome}: the closed card fell out of the history`);
    // Past the day an expired or closed card used to hold for.
    clock.now += 2 * DAY;
    assert.equal(store.state.consideredAsks[SESSION].outcome, outcome);
    assert.equal(sweep(store, clock).length, 0, `${outcome}: not carded again`);

    show(store, clock, [session(iso(clock.now - 60_000), { pr, lastAgentText: "Changed my mind: roll back or keep?" })]);
    assert.equal(sweep(store, clock).length, 1, `${outcome}: a new agent message is carded`);
  }
});

test("a new commit on the session's PR lifts the memory; the same commit never does", (t) => {
  const { store, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  const askedAt = iso(clock.now - HOUR);
  const ready = (head) => session(askedAt, {
    state: "ready-needs-human", reason: "only a human approval left", lastAgentText: "PR #12 is green and reviewed.",
    pr: { ref: "acme/app#12", state: "OPEN", head }
  });
  show(store, clock, [ready("aaaaaaaaaa")]);
  const [first] = sweep(store, clock);
  assert.equal(store.question(first.questionId).kind, "ready");
  store.closeByReview(first.questionId, { category: "stale", reason: "The owner said to hold this PR until the launch." });
  const { prRef, head } = store.state.consideredAsks[SESSION];
  assert.deepEqual({ prRef, head }, { prRef: "acme/app#12", head: "aaaaaaaaaa" });

  // Two days on the closed card and its own holds are gone.
  clock.now += 2 * DAY;
  flood(store, clock);
  assert.equal(store.question(first.questionId), null);
  assert.equal(sweep(store, clock).length, 0, "same commit: not carded again");
  show(store, clock, [ready("bbbbbbbbbb")]);
  const [second] = sweep(store, clock);
  assert.ok(second, "a new commit is carded");

  // A closed card still in the history holds as it did before this record
  // existed (a review close: a day), commit or no commit. A commit that
  // lands inside that day is carded when the day is over, not lost.
  store.closeByReview(second.questionId, { category: "stale", reason: "Still on hold." });
  show(store, clock, [ready("cccccccccc")]);
  assert.equal(sweep(store, clock).length, 0, "inside the review close's own day");
  clock.now += 25 * HOUR;
  assert.equal(sweep(store, clock).length, 1, "carded once that day is over");
});

test("the owner can reopen a review close after 200+ notices: its card is kept while it is offered for reopening", (t) => {
  const { store, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  show(store, clock, [session(iso(clock.now - HOUR)), session(iso(clock.now - HOUR), { key: "paseo:srv.other" })]);
  const [first, other] = sweep(store, clock);
  store.closeByReview(first.questionId, { category: "stale", reason: REVIEW_REASON });
  store.closeByReview(other.questionId, { category: "stale", reason: REVIEW_REASON });
  // Nothing asks about either session again, so nothing refreshes these
  // closed cards: on the node this was found on they were gone in minutes.
  flood(store, clock);
  flood(store, clock);
  assert.deepEqual(store.reviewClosed().map((q) => q.id).sort(), [first.questionId, other.questionId].sort(), "both still offered for reopening");

  const reopened = store.reopenReviewed(first.questionId);
  assert.equal(reopened.status, "open", "the owner brings it back");
  assert.equal(reopened.pinned, true);
  assert.equal(store.state.consideredAsks[SESSION], undefined, "and the record of its close is dropped");
  assert.equal(store.closeByReview(first.questionId, { category: "stale", reason: REVIEW_REASON }), null, "the review cannot close it again");
  assert.equal(sweep(store, clock).length, 0, "the reopened card itself covers the session");

  // The one not reopened is kept a day, no longer: the history stays bounded.
  clock.now += 25 * HOUR;
  flood(store, clock);
  assert.equal(store.question(other.questionId), null);
  assert.deepEqual(store.reviewClosed(), []);
  assert.ok(store.state.questions.filter((q) => q.status !== "open").length <= 200);
  assert.equal(sweep(store, clock).length, 0, "and its record still holds");
});

test("the record holds the scan's own ask as it holds the sweep: a review close is not raised again after six hours", (t) => {
  // Until 2026-12-17 the scan's own ask of a review-closed message came
  // back after six hours as a new question for the review to read again.
  // The owner decided no clock brings a closed agent question back
  // (closed-ask-returns-on-change.test.js has every case). A goal gate
  // shares the session and its agent message, and is a decision of its
  // own: the record does not hold it.
  const { store, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [session(askedAt)]);
  const ask = { dedupeKey: `ask:${SESSION}:x`, kind: "agent-ask", threadKey: SESSION, title: "Weekly audit: asks you. Answer?", body: "Run the deep audit?", options: ["yes", "no"], agentAskedAt: askedAt };
  const first = store.upsertQuestion(ask);
  store.closeByReview(first.id, { category: "stale", reason: REVIEW_REASON });
  for (let hour = 1; hour <= 30; hour += 1) {
    clock.now += HOUR;
    const again = store.upsertQuestion(ask);
    assert.deepEqual([again.suppressed, again.id], [true, first.id], `hour ${hour}: still the one closed card`);
    assert.equal(sweep(store, clock).length, 0, `hour ${hour}: nothing from the sweep`);
  }
  assert.equal(store.state.consideredAsks[SESSION].questionId, first.id);

  const gate = store.upsertQuestion({ ...ask, dedupeKey: `goal-gate:${SESSION}:deploy_approval:abc`, title: "Ready to deploy & QA? Weekly audit", meta: { goalContractId: "gc_1", ownerGate: "deploy_approval" } });
  assert.equal(gate.status, "open", "a goal gate about the same agent message still opens");
});

test("an ask about another PR than the session's own does not read as a new commit", (t) => {
  const { store, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  const row = (lastAgentAt, extra = {}) => session(lastAgentAt, { pr: { ref: "acme/app#12", state: "OPEN", head: "aaaaaaaaaa" }, ...extra });
  const askedAt = iso(clock.now - HOUR);
  show(store, clock, [row(askedAt)]);
  // The scan's own ask names the PR the agent wrote about, at that PR's head.
  const ask = store.upsertQuestion({ dedupeKey: `ask:${SESSION}:x`, kind: "agent-ask", threadKey: SESSION, prRef: "acme/app#99", askedHead: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", title: "Weekly audit: asks you. Answer?", body: "Rebase #99 on main?", agentAskedAt: askedAt });
  store.closeByReview(ask.id, { category: "stale", reason: REVIEW_REASON });
  const { prRef, head } = store.state.consideredAsks[SESSION];
  assert.deepEqual({ prRef, head }, { prRef: "acme/app#99", head: "bbbbbbbbbb" });

  clock.now += 2 * DAY;
  flood(store, clock);
  assert.equal(store.question(ask.id), null);
  assert.equal(sweep(store, clock).length, 0, "#99's head is not a commit on #12");
  show(store, clock, [row(iso(clock.now - 60_000), { lastAgentText: "Rebased. Force-push or open a new PR?" })]);
  assert.equal(sweep(store, clock).length, 1, "a new agent message is still carded");
});

test("closing a merge card does not mark a question the agent posted while it stood open as considered", (t) => {
  const pr = { ref: "acme/app#12", state: "OPEN", head: "aaaaaaaaaa" };
  // The scan's own merge card: it names the commit, not an agent message.
  const mergeCard = { dedupeKey: "ready:acme/app#12:aaaaaaaaaa", kind: "ready", threadKey: SESSION, prRef: "acme/app#12", askedHead: "aaaaaaaaaa", title: "#12 ready. Merge?", options: ["merge", "later"] };
  const withMergeCard = () => {
    const made = storeAt(t, "2026-12-16T03:00:00Z");
    show(made.store, made.clock, [session(iso(made.clock.now - 3 * HOUR), { state: "ready-needs-human", reason: "only a human approval left", lastAgentText: "PR #12 is green and reviewed.", pr })]);
    return { ...made, card: made.store.upsertQuestion(mergeCard) };
  };

  // Nothing new from the agent: the dismissal covers the session as it stood.
  const quiet = withMergeCard();
  assert.equal(quiet.card.agentAskedAt ?? null, null);
  quiet.store.dismissQuestion(quiet.card.id);
  flood(quiet.store, quiet.clock);
  assert.equal(sweep(quiet.store, quiet.clock).length, 0, "the dismissed merge card is not made again");

  // The agent asks something else an hour in, and the owner dismisses the
  // merge card an hour after that.
  const { store, clock, card } = withMergeCard();
  clock.now += HOUR;
  const leak = "The staging key leaked. Rotate it now or wait for the release?";
  show(store, clock, [session(iso(clock.now - 60_000), { pr, lastAgentText: leak })]);
  clock.now += HOUR;
  store.dismissQuestion(card.id);
  flood(store, clock);
  const [asked] = sweep(store, clock);
  assert.ok(asked, "the other question still reaches the owner");
  assert.equal(store.question(asked.questionId).body, leak);
});

test("a mute closing an ask is not a view on the ask: when the mute ends it is asked again", (t) => {
  const { store, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  const row = session(iso(clock.now - HOUR), { lastAgentText: "Refund the customer or hold?" });
  show(store, clock, [row]);
  const [first] = sweep(store, clock);
  store.mute(SESSION, clock.now + 2 * HOUR);
  // The scan's own rule and wording for an ask on a muted session.
  const reason = settledAsk(store.question(first.questionId), { thread: row, muted: true, now: clock.now });
  assert.equal(reason, "muted by owner");
  store.resolveQuestion(first.questionId, reason);
  assert.equal(store.state.consideredAsks[SESSION], undefined, "nothing was considered");
  assert.equal(sweep(store, clock).length, 0, "quiet while muted");

  // (While that closed card is still in the history, the sweep's older
  // rule for any rule close holds the session, as it did before.)
  flood(store, clock);
  clock.now += 3 * HOUR;
  const [back] = sweep(store, clock);
  assert.ok(back, "the mute is over: the ask is owed again");
  assert.equal(sweep(store, clock).length, 0, "once");

  // Any other rule close on that session, muted or not, is remembered.
  store.resolveQuestion(back.questionId, "agent moved on: no longer asks");
  assert.equal(store.state.consideredAsks[SESSION].outcome, "resolved");
});

// The card the sweep opens for a row, made by hand for rows it skipped, so
// the scan's own rules can be run on the card the sweep declined to make.
const sweepCard = (row) => ({
  dedupeKey: `reconcile:${row.key}:${Date.parse(row.lastAgentAt)}`, kind: row.state === "ready-needs-human" ? "ready" : "agent-ask",
  threadKey: row.key, prRef: row.pr?.ref ?? null, title: `${row.title}: ${row.reason}`, body: row.lastAgentText, askContext: row.lastAgentText,
  options: ["open thread", "dismiss"], playbook: "portfolio-reconcile", agentAskedAt: row.lastAgentAt
});

test("the sweep opens no card that the next scan would close as stale, and every card that scan keeps", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recard-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-16T03:00:00Z") };
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
  const store = sup.store;
  const ago = (ms) => iso(clock.now - ms);
  // A stored thread row has its PR's state and head but not when it merged
  // or closed: only the ledger of verified PR outcomes knows.
  const outcomes = {
    267: { state: "MERGED", mergedAt: ago(16 * DAY) },
    268: { state: "MERGED", mergedAt: ago(5 * DAY) },
    269: { state: "MERGED", mergedAt: ago(16 * DAY) },
    270: { state: "MERGED", mergedAt: ago(DAY) },
    271: { state: "MERGED", mergedAt: ago(DAY) },
    272: { state: "CLOSED", closedAt: ago(DAY) },
    273: { state: "CLOSED", closedAt: ago(DAY) }
  };
  for (const [number, outcome] of Object.entries(outcomes)) store.recordTerminalPr(`acme/app#${number}`, outcome);
  const settled = (number) => ({ ref: `acme/app#${number}`, state: outcomes[number].state, head: "0123456789" });
  const prRows = [
    // The scan closes an ask made before the session's PR merged,
    session(ago(6 * DAY), { key: "paseo:srv.before-merge", pr: settled(268) }),
    // one made after it that neither the PR nor the agent touched for two days,
    session(ago(4 * DAY), { key: "paseo:srv.leftover", pr: settled(267) }),
    // one whose words take a merged PR for still open,
    session(ago(HOUR), { key: "paseo:srv.as-open", pr: settled(271), lastAgentText: "PR #271 is ready to merge. Approve?" }),
    // and any ask or merge card on a PR closed without merging.
    session(ago(HOUR), { key: "paseo:srv.closed", pr: settled(272), lastAgentText: "The approach in the PR was rejected. Start over on a new branch or drop it?" }),
    session(ago(HOUR), { key: "paseo:srv.closed-ready", pr: settled(273), state: "ready-needs-human", reason: "only a human approval left", lastAgentText: "Green and reviewed." }),
    // It keeps a fresh ask on a long-merged PR,
    session(ago(3 * HOUR), { key: "paseo:srv.after-merge", pr: settled(269), lastAgentText: "Merged. Cut the release today or wait?" }),
    // and a choice of what to do next, though it was asked before the merge.
    session(ago(2 * DAY), { key: "paseo:srv.next-step", pr: settled(270), lastAgentText: "PR #270 is green. Please merge it and then choose the next step: start the billing refactor or the search task?" })
  ];
  const threads = [
    // The scan closes an ask the agent made over seven days ago (the full
    // scans below run that rule).
    session(ago(23 * DAY), { key: "paseo:srv.nov23" }),
    session(ago(13 * DAY), { key: "paseo:srv.dec3" }),
    ...prRows
  ];
  const kept = ["paseo:srv.after-merge", "paseo:srv.next-step"];
  show(store, clock, threads);
  assert.deepEqual(sweep(store, clock).map((s) => s.threadKey), kept);

  // The scan's two settled-PR rules, run on the cards the sweep made,
  const byKey = new Map(threads.map((row) => [row.key, row]));
  const ruleOn = (q) => settledAsk(q, { thread: byKey.get(q.threadKey), pr: { ref: q.prRef, ...outcomes[q.prRef.split("#")[1]] }, now: clock.now });
  assert.deepEqual(sup.reapGhostQuestions({ byKey, now: clock.now }), [], "the reaper closes none of them");
  assert.deepEqual(store.openQuestions().map((q) => [q.threadKey, ruleOn(q)]), kept.map((key) => [key, null]));
  // and on the cards it declined to make: each would have been closed.
  const declined = prRows.filter((row) => !kept.includes(row.key)).map((row) => store.upsertQuestion(sweepCard(row)));
  const reaped = sup.reapGhostQuestions({ byKey, now: clock.now });
  assert.deepEqual(reaped.map((r) => r.reason), ["#268 already merged", "#267 already merged", "#271 already merged", "#272 already closed", "#273 already closed"]);
  assert.deepEqual(declined.map((q) => store.question(q.id).status), declined.map(() => "resolved"));
  assert.deepEqual(store.openQuestions().map((q) => q.threadKey), kept);

  // A genuinely new ask on the Nov 23 session still reaches the owner.
  threads[0] = session(ago(60_000), { key: "paseo:srv.nov23", lastAgentText: "Back on this: delete the old exports or archive them?" });
  show(store, clock, threads);
  assert.deepEqual(sweep(store, clock).map((s) => s.threadKey), ["paseo:srv.nov23"]);
});

test("the memory is bounded: the session closed longest ago goes first", (t) => {
  const { dir, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  const consideredAsks = {};
  for (let i = 0; i < 2000; i += 1) {
    consideredAsks[`paseo:srv.s${i}`] = { at: clock.now - DAY + i, closedAt: clock.now - HOUR + i, outcome: "expired", kind: "agent-ask", reason: null, prRef: null, head: null, questionId: `fq_${i}` };
  }
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ questions: [], consideredAsks }));
  const store = new FleetStore({ dir, now: () => clock.now });
  assert.equal(Object.keys(store.state.consideredAsks).length, 2000);
  for (const name of ["a", "b", "c"]) {
    const q = store.upsertQuestion({ dedupeKey: `ask:paseo:srv.${name}:1`, kind: "agent-ask", threadKey: `paseo:srv.${name}`, title: "Pick one?", body: "A or B?", agentAskedAt: iso(clock.now - 60_000) });
    store.dismissQuestion(q.id);
  }
  const kept = Object.keys(store.state.consideredAsks);
  assert.equal(kept.length, 2000);
  for (const gone of ["paseo:srv.s0", "paseo:srv.s1", "paseo:srv.s2"]) assert.equal(kept.includes(gone), false, gone);
  for (const here of ["paseo:srv.s3", "paseo:srv.a", "paseo:srv.b", "paseo:srv.c"]) assert.equal(kept.includes(here), true, here);
});

test("first start on this build: the record is taken from the closed cards the history still holds", (t) => {
  const { dir, clock } = storeAt(t, "2026-12-16T03:00:00Z");
  const askedAt = iso(clock.now - 3 * DAY);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    snapshot: { at: iso(clock.now), threads: [session(askedAt)] },
    questions: [{
      id: "fq_old", dedupeKey: `reconcile:${SESSION}:${Date.parse(askedAt)}`, kind: "agent-ask", threadKey: SESSION, playbook: "portfolio-reconcile",
      title: "Weekly audit: agent asks: decision", body: "Audit note written.", agentAskedAt: askedAt, status: "resolved", resolvedBy: "review",
      reviewReason: REVIEW_REASON, reviewedAt: iso(clock.now - 600_000), answeredAt: iso(clock.now - 600_000),
      createdAt: iso(clock.now - 900_000), lastAskedAt: iso(clock.now - 900_000)
    }]
  }));
  const store = new FleetStore({ dir, now: () => clock.now });
  flood(store, clock);
  assert.deepEqual(store.reviewClosed().map((q) => q.id), ["fq_old"], "a close from before the upgrade can still be reopened");
  assert.equal(sweep(store, clock).length, 0);
  clock.now += 25 * HOUR;
  flood(store, clock);
  assert.equal(store.question("fq_old"), null);
  assert.equal(sweep(store, clock).length, 0);
});

test("a considered or stale session is not counted as an orphaned decision either", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recard-portfolio-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-16T03:00:00Z") };
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, deps: { now: () => clock.now } });
  const store = sup.store;
  show(store, clock, [session(iso(clock.now - 3 * DAY)), session(iso(clock.now - 23 * DAY), { key: "paseo:srv.nov23" })]);
  const orphans = () => (sup.getPortfolio().orphanedDecisions ?? []).map((o) => o.threadKey);
  assert.deepEqual(orphans(), [SESSION], "the Nov 23 ask is stale: no card is owed, so it is no orphan");

  const [first] = reconcileOrphanedDecisions(sup, { now: clock.now }).surfaced;
  store.closeByReview(first.questionId, { category: "stale", reason: REVIEW_REASON });
  flood(store, clock);
  clock.now += 2 * DAY;
  assert.equal(reconcileOrphanedDecisions(sup, { now: clock.now }).surfaced.length, 0);
  assert.deepEqual(orphans(), [], "what the sweep will not card, the portfolio does not report as waiting on the owner");
});

// One Paseo chat that stopped on a question and was never heard from again.
function paseoChat(state) {
  const agent = () => ({
    id: "agent-1", title: "Weekly audit", provider: "claude", status: "idle", cwd: "/home/dev/work/audit",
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

test("full scans: a session last heard from 23 days ago is never carded, and a new ask on it is", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recard-scan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-16T03:00:00Z") };
  const state = { at: "2026-11-23T03:00:00Z", text: "Audit written. Which option do you want: (A) ship the fix now, or (B) wait for Monday? I need your decision before I continue." };
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, mode: "observe", lookbackHours: 60 * 24, paseo: { enabled: true, only: true, url: "ws://127.0.0.1:6767/ws", projectsDir: false } },
    deps: { now: () => clock.now, paseoFactory: paseoChat(state) }
  });
  const KEY = "paseo:srv_bb3.agent-1";
  const cards = new Set();
  const scan = async () => {
    await sup.tick();
    for (const q of sup.store.state.questions) if (q.threadKey === KEY) cards.add(q.id);
  };

  // The loop: one scan's sweep carded it, the next scan's seven-day rule
  // closed it, the history forgot the close, and the sweep carded it again.
  for (let round = 0; round < 5; round += 1) {
    await scan();
    assert.equal(sup.store.state.snapshot.threads.find((row) => row.key === KEY)?.state, "needs-human");
    flood(sup.store, clock);
    clock.now += 10 * 60_000;
  }
  assert.equal(cards.size, 0, "no card for an ask the scan would close as stale");

  state.at = iso(clock.now - 60_000);
  state.text = "Back on this. Which option do you want: (A) delete the old exports, or (B) archive them? I need your decision before I continue.";
  await scan();
  const open = sup.store.openQuestions().filter((q) => q.threadKey === KEY && q.kind === "agent-ask");
  assert.equal(open.length, 1, "a new ask on the old session reaches the owner");
  assert.equal(open[0].agentAskedAt, state.at);
});
