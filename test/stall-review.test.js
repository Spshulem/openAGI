// The stalled-session review, end to end with a scripted turn: code picks
// which sessions are read and when, a review turn submits one row per
// session in its own words, code checks every row and decides what counts as
// confirmed, and the reading is stored and shown beside the session. Nothing
// is sent to any agent, no card is created and nothing is posted.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { writeNodeConfig } from "../src/cli-client.js";
import { CHECKIN_TOOL_ALLOWLIST } from "../src/fleet/checkin-compose.js";
import { applyPreferencePatch, defaultPreferences, normalizePreferences, stallReviewInForce } from "../src/fleet/preferences.js";
import { reviewRetryDelayMs } from "../src/fleet/review-run.js";
import { buildStallEvidence } from "../src/fleet/stall-evidence.js";
import { FleetStore } from "../src/fleet/store.js";
import {
  DEFAULT_STALL_REVIEW_PROMPT, STALL_FIELD_MAX, STALL_READING_NOTE, STALL_REVIEW_ORIGIN, STALL_REVIEW_PER_TURN, STALL_REVIEW_PREAMBLE, STALL_REVIEW_SESSION_ID, STALL_SUBMIT_TOOL,
  STALL_TOOL_ALLOWLIST, STALL_VERDICTS, notMovingList, selectStallCandidates, stallConfirmation, stallEvidenceHash, stallReviewView, stallSubmitTool, storedStallReview,
  validateStallSubmission
} from "../src/fleet/stall-review.js";
import { STALL_REVIEWS_MAX, normalizeStallReviews } from "../src/fleet/stall-review-state.js";
import { fleetStatus, fleetThread } from "../src/fleet/tools.js";
import { DAY, HOUR, NOW, agent, ago, appendToTimeline, failed, iso, paseoKey, tmp, user, writePaseoHome } from "./support/stall-fixtures.js";
import { cannotTellRow, stalled, stalledFleet, typed } from "./support/stall-review.js";

const MIN = 60_000;

// What code holds for one handle, as a row is checked against it.
const expectation = (extra = {}) => ({
  handle: "S-1a2b3c4d", key: "paseo:srv_test.signup", group: "main", hash: "h1",
  identifiers: ["paseo:srv_test.signup", "agent-7f3e9a", "0199aa11-2b3c-7d4e-8f90-a1b2c3d4e5f6"],
  links: ["https://github.com/acme/app/pull/7"], shownLinks: [{ label: "acme/app#7", url: "https://github.com/acme/app/pull/7" }],
  pullRequest: { ref: "acme/app#7", state: "OPEN", mergedAt: null, closedAt: null, readAt: ago(HOUR) },
  continuedBy: [], relatedHandles: [],
  ...extra
});
const check = (row, { expect = expectation(), final = false } = {}) => validateStallSubmission([{ ...cannotTellRow(expect.handle), ...row }], new Map([[expect.handle, expect]]), { final });
const problemsOf = (result) => result.problems.map((entry) => entry.problem).join(" | ");

// ---------- which sessions are read, and when ----------

test("a turn reads at most four sessions, the main list before the second group and the longest-stalled first, and a session is read again only when its evidence changes", async (t) => {
  const f = stalledFleet(t, [
    stalled("newest", { daysAgo: 2 }), stalled("oldest", { daysAgo: 6 }), stalled("third", { daysAgo: 4 }), stalled("second", { daysAgo: 5 }), stalled("fourth", { daysAgo: 3 }),
    stalled("not-proven", { daysAgo: 9, proven: false })
  ]);
  const first = await f.run();
  assert.equal(first.candidates, STALL_REVIEW_PER_TURN);
  assert.equal(first.reviewed, 4);
  assert.deepEqual({ listed: first.listed, waiting: first.waiting }, { listed: 6, waiting: 6 });
  assert.deepEqual(f.calls[0].candidates.map((candidate) => candidate.handle), ["oldest", "second", "third", "fourth"].map(f.handleOf));
  // The session whose request nothing proves to be the owner's comes after
  // every session of the main list, however long it has been stalled.
  const second = await f.run();
  assert.deepEqual(f.calls[1].candidates.map((candidate) => candidate.handle), ["newest", "not-proven"].map(f.handleOf));
  assert.equal(second.reviewed, 2);
  assert.equal(f.reviewOf("not-proven").group, "notProven");
  assert.equal(f.rowOf("not-proven").stallReview.ownerNotProven, "No message in this session is proven to be the owner's.");

  // Nothing changed: no model is asked, however often the schedule fires.
  for (let i = 0; i < 3; i += 1) {
    f.clock.now += 10 * MIN;
    const idle = await f.run();
    assert.equal(idle.reason, "nothing-to-review");
    assert.equal(idle.candidates, 0);
  }
  assert.equal(f.calls.length, 2);

  // The Supervisor's own message and a provider's error line change no
  // evidence: the activity they add is not a reason to read again.
  const scope = (id) => ["newest", "oldest", "third", "second", "fourth", "not-proven"].indexOf(id) + 1;
  appendToTimeline(f.paseoHome, scope("oldest"), [user(iso(f.clock.now - 2 * HOUR), "[OpenAGI supervisor] Supervisor keep-alive check: unfinished in-scope work remains in this session.")]);
  appendToTimeline(f.paseoHome, scope("second"), [failed(iso(f.clock.now - HOUR), "API Error: 503 auth_unavailable")]);
  assert.equal((await f.run()).reason, "nothing-to-review");
  assert.equal(f.calls.length, 2);

  // The owner writes in one session: that one is read again, alone, and
  // until then its row says the reading is older than the evidence.
  appendToTimeline(f.paseoHome, scope("third"), [typed(f.clock.now - 30 * MIN, "Use the short copy.")]);
  f.sup.stallReviewer.deps.stallReviewTurn = async () => { throw new Error("the provider is down"); };
  const failedRun = await f.run();
  assert.equal(failedRun.failed, 1);
  assert.equal(f.rowOf("third").stallReview.changedSince, "The session's evidence has changed since this reading. It will be read again.");
  assert.equal(f.rowOf("oldest").stallReview.changedSince, undefined);
});

test("a changed pull request state or a continuation the Supervisor creates is changed evidence; the activity clock, the Supervisor's messages and error lines are not", () => {
  const message = (text, extra = {}) => ({ author: "owner-typed-here", clock: "transcript", at: ago(3 * DAY), text, ...extra });
  const facts = (extra = {}) => ({
    available: true, first: message("Fix the signup form."), owner: { words: [message("Fix the signup form.")] }, unproven: [],
    agent: { lastReal: message("Blocked on: the owner's choice of copy.", { author: "agent", at: ago(2 * DAY) }), errorsAfter: null },
    supervisor: { nearEnd: [], countInRead: 0 }, clocks: { supervisorLastWrote: null }, ...extra
  });
  const record = (own = {}) => ({ own: { ref: "acme/app#7", state: "OPEN", draft: false, headCommit: "9f3c2ab", checks: "SUCCESS", mergeState: "CLEAN", conflictsWithBase: "MERGEABLE", reviewDecision: null, mergedAt: null, closedAt: null, readAt: ago(HOUR), ...own }, named: { onRecord: [] } });
  const base = stallEvidenceHash(facts(), record());
  assert.match(base, /^[0-9a-f]{16}$/);
  // The same evidence gives the same hash, whenever it is read.
  assert.equal(stallEvidenceHash(facts(), record({ readAt: ago(MIN) })), base);
  assert.equal(stallEvidenceHash(facts({ supervisor: { nearEnd: [message("[OpenAGI supervisor] keep going")], countInRead: 4 }, clocks: { supervisorLastWrote: { at: ago(MIN) } } }), record()), base);
  assert.equal(stallEvidenceHash(facts({ agent: { lastReal: facts().agent.lastReal, errorsAfter: { count: 9, last: message("API Error: 503") } } }), record()), base);
  // GitHub's merge state moves whenever the base branch does.
  assert.equal(stallEvidenceHash(facts(), record({ mergeState: "BEHIND" })), base);
  // A time that is only the time of an import is not the message's own.
  assert.equal(
    stallEvidenceHash(facts({ first: message("Fix the signup form.", { clock: "unreliable", at: ago(DAY) }) }), record()),
    stallEvidenceHash(facts({ first: message("Fix the signup form.", { clock: "unreliable", at: ago(2 * DAY) }) }), record())
  );

  const changed = [
    stallEvidenceHash(facts({ owner: { words: [message("Fix the signup form."), message("Use the short copy.", { at: ago(HOUR) })] } }), record()),
    stallEvidenceHash(facts({ agent: { lastReal: message("Done: the short copy is in.", { author: "agent", at: ago(HOUR) }), errorsAfter: null } }), record()),
    stallEvidenceHash(facts({ unproven: [message("Status?", { author: "not-proven" })] }), record()),
    // Who a message is from is part of what a reading rests on.
    stallEvidenceHash(facts({ owner: { words: [message("Fix the signup form.", { author: "owner-routed" })] } }), record()),
    stallEvidenceHash(facts(), record({ state: "MERGED", mergedAt: ago(HOUR) })),
    stallEvidenceHash(facts(), record({ checks: "FAILURE" })),
    stallEvidenceHash(facts(), record({ headCommit: "aaaaaaa" })),
    stallEvidenceHash(facts(), { ...record(), named: { onRecord: [{ ref: "acme/app#9", state: "MERGED" }] } }),
    stallEvidenceHash(facts(), record(), [{ key: "paseo:srv_test.continuation" }])
  ];
  for (const hash of changed) assert.notEqual(hash, base);
  assert.equal(new Set(changed).size, changed.length);
  // A session whose transcript cannot be read has no evidence to hash.
  assert.equal(stallEvidenceHash({ available: false }), null);
});

test("candidates are chosen by code alone: unread or changed sessions, never one that is waiting out a failed review", () => {
  const entry = (name, hours) => ({ handle: `S-${name}`, key: `paseo:s.${name}`, hoursSinceTheWish: hours });
  const listing = { stalls: [entry("b", 30), entry("a", 90), entry("c", 60)], notProven: [entry("z", 200)] };
  const hashes = new Map([["paseo:s.a", "ha"], ["paseo:s.b", "hb"], ["paseo:s.c", "hc"], ["paseo:s.z", "hz"]]);
  const pick = (extra = {}) => selectStallCandidates({ listing, hashes, now: NOW, ...extra });
  assert.deepEqual(pick().candidates.map((item) => [item.entry.handle, item.group]), [["S-a", "main"], ["S-c", "main"], ["S-b", "main"], ["S-z", "notProven"]]);
  assert.deepEqual(pick({ perTurn: 2 }).candidates.map((item) => item.entry.handle), ["S-a", "S-c"]);
  // Read at this hash: not a candidate. Read at another: one again.
  const read = pick({ reviews: { "paseo:s.a": { hash: "ha" }, "paseo:s.c": { hash: "older" } } });
  assert.deepEqual(read.candidates.map((item) => item.entry.handle), ["S-c", "S-b", "S-z"]);
  assert.deepEqual({ listed: read.listed, waiting: read.waiting }, { listed: 4, waiting: 3 });
  // A failed review holds its session back for the back-off, and only for
  // the evidence it failed on.
  const failure = { count: 1, materialHash: "hc", lastAt: new Date(NOW - 2 * MIN).toISOString() };
  const held = pick({ failureOf: (key) => (key === "paseo:s.c" ? failure : null) });
  assert.deepEqual(held.candidates.map((item) => item.entry.handle), ["S-a", "S-b", "S-z"]);
  assert.equal(held.backedOff, 1);
  assert.deepEqual(pick({ failureOf: (key) => (key === "paseo:s.c" ? { ...failure, materialHash: "before" } : null) }).candidates.length, 4);
  assert.deepEqual(pick({ now: NOW + reviewRetryDelayMs(1), failureOf: (key) => (key === "paseo:s.c" ? failure : null) }).candidates.length, 4);
  // A listed session the pass could not hash (its transcript went away) is
  // not put before a model.
  hashes.delete("paseo:s.b");
  assert.deepEqual(pick().candidates.map((item) => item.entry.handle), ["S-a", "S-c", "S-z"]);
});

test("nothing is reviewed before every session has been read: a run that runs out of reading time asks no model, and a later run carries on from where it stopped", async (t) => {
  const dir = tmp(t);
  const sessions = Array.from({ length: 24 }, (_, index) => stalled(`s${index}`, { daysAgo: 2 + (index % 6) }));
  const paseoHome = writePaseoHome(dir, sessions.map((session) => session.agent));
  // A clock the test moves: every look at it is a quarter of a second of the
  // reader's work, so one pass over the list gets through only a few sessions.
  let worked = 0;
  const f = stalledFleet(t, sessions, { dir, paseoHome, deps: { stallReader: { home: dir, paseoHome, clock: () => (worked += 250) } } });
  const first = await f.run();
  assert.deepEqual({ deferred: first.deferred, reason: first.reason, reviewed: first.reviewed }, { deferred: true, reason: "still-reading", reviewed: 0 });
  assert.ok(first.notReadYet > 0 && first.notReadYet < 24, `${first.notReadYet} sessions were not read yet`);
  assert.equal(f.calls.length, 0, "no model is asked about a list that is not whole");
  assert.deepEqual(f.sup.store.stallReviews(), {});
  assert.equal(f.sup.store.stallReviewRuns().turns, 0, "and the run counts against no limit");

  // Each later run reads on; the first one that has read everything reviews.
  const runs = [first];
  while (runs.at(-1).reason === "still-reading" && runs.length < 30) runs.push(await f.run());
  for (let index = 1; index < runs.length - 1; index += 1) assert.ok(runs[index].notReadYet < runs[index - 1].notReadYet, `run ${index + 1} read on`);
  assert.ok(runs.length >= 2, `${runs.length} runs`);
  assert.deepEqual({ listed: runs.at(-1).listed, reviewed: runs.at(-1).reviewed }, { listed: 24, reviewed: 4 });
  assert.equal(f.calls.length, 1);
});

test("before the Supervisor's first scan there is no list of sessions, so the review waits and asks no model", async (t) => {
  const f = stalledFleet(t, []);
  const waiting = await f.run();
  assert.deepEqual({ deferred: waiting.deferred, reason: waiting.reason }, { deferred: true, reason: "no-scan-yet" });
  assert.equal(f.calls.length, 0);
});

// ---------- the checks on what the turn submits ----------

test("one row per handle given and no other handle; a missing row is a problem for that handle alone", () => {
  const expects = new Map([["S-1a2b3c4d", expectation()], ["S-9f8e7d6c", expectation({ handle: "S-9f8e7d6c", key: "paseo:srv_test.other" })]]);
  const good = validateStallSubmission([cannotTellRow("S-1a2b3c4d"), cannotTellRow("S-9f8e7d6c")], expects);
  assert.deepEqual([...good.valid.keys()], ["S-1a2b3c4d", "S-9f8e7d6c"]);
  assert.deepEqual(good.problems, []);

  const unknown = validateStallSubmission([cannotTellRow("S-1a2b3c4d"), cannotTellRow("S-00000000")], expects);
  assert.deepEqual([...unknown.valid.keys()], ["S-1a2b3c4d"]);
  assert.match(problemsOf(unknown), /This is not a handle you were given/);
  assert.match(problemsOf(unknown), /No row for this handle/);
  assert.equal(unknown.problems.find((entry) => /No row/.test(entry.problem)).key, "S-9f8e7d6c");

  const twice = validateStallSubmission([cannotTellRow("S-1a2b3c4d"), { ...cannotTellRow("S-1a2b3c4d"), verdict: "finished" }, cannotTellRow("S-9f8e7d6c")], expects);
  assert.deepEqual([...twice.valid.keys()], ["S-9f8e7d6c"], "neither of two rows for one handle is kept");
  assert.match(problemsOf(twice), /more than one row/);

  assert.match(problemsOf(validateStallSubmission("not a list", expects)), /rows must be a list/);
  assert.match(problemsOf(check({ verdict: "stuck" })), new RegExp(`verdict must be one of: ${STALL_VERDICTS.join(", ")}`));
});

test("a verdict names what it claims: the need, the next step, the time or what is missing; the account is always required", () => {
  for (const verdict of ["needs_owner", "needs_someone_else"]) {
    assert.match(problemsOf(check({ verdict })), new RegExp(`need is required for the verdict "${verdict}"`));
    assert.equal(check({ verdict, need: "The owner has to choose between the short and the long copy." }).valid.size, 1);
  }
  assert.match(problemsOf(check({ verdict: "can_continue" })), /nextStep is required for the verdict "can_continue"/);
  assert.match(problemsOf(check({ verdict: "blocked_until" })), /until is required for the verdict "blocked_until"/);
  assert.equal(check({ verdict: "blocked_until", until: "The usage limit resets on 19 December at 09:00 UTC" }).valid.size, 1);
  assert.match(problemsOf(check({ verdict: "cannot_tell", missing: "" })), /missing is required for the verdict "cannot_tell"/);
  for (const field of ["title", "asked", "stands", "whyNotMoving", "reason"]) {
    assert.match(problemsOf(check({ [field]: "  " })), new RegExp(`${field} is required\\.`), field);
  }
  // A field the verdict does not require is kept when it is given.
  const kept = check({ verdict: "finished", need: "Nothing more is needed." }).valid.get("S-1a2b3c4d");
  assert.equal(kept.need, "Nothing more is needed.");
  assert.equal(kept.missing, "Whether the choice of copy was answered somewhere else.");
});

test("every field is plain text in whole sentences, never cut: a field that is too long or trails off is sent back", () => {
  const long = `${"The agent compared the row counts for every nightly run. ".repeat(40)}`.trim();
  assert.ok(long.length > STALL_FIELD_MAX.stands);
  const tooLong = check({ stands: long });
  assert.equal(tooLong.valid.size, 0);
  assert.match(problemsOf(tooLong), new RegExp(`stands is ${long.length} characters; the limit is ${STALL_FIELD_MAX.stands}\\. Shorten it yourself`));
  // Not cut on the last attempt either: the row is lost, the text is not.
  assert.equal(check({ stands: long }, { final: true }).valid.size, 0);

  assert.match(problemsOf(check({ stands: "The agent reported it blocked and then..." })), /stands trails off/);
  assert.match(problemsOf(check({ whyNotMoving: "The agent stopped to wait for an answer…" })), /whyNotMoving trails off/);
  assert.match(problemsOf(check({ title: "Signup form…" })), /title trails off/);
  assert.match(problemsOf(check({ reason: "The agent's last message says it is blocked" })), /reason must be whole sentences/);
  // A quoted question ends its sentence inside the quote; a title is a few words.
  assert.equal(check({ verdict: "needs_owner", need: "The agent asked: \"Short copy or long copy?\"" }).valid.size, 1);
  assert.equal(check({ title: "Signup form fix" }).valid.size, 1);

  // Line breaks and invisible characters are folded before anything is checked.
  const folded = check({ stands: "The agent reported\nit blocked.​" }).valid.get("S-1a2b3c4d");
  assert.equal(folded.stands, "The agent reported it blocked.");
  for (const [field, value, problem] of [
    ["stands", "The agent **finished** the work.", /Emphasis markup is not allowed/],
    ["stands", "See [the pull request](https://github.com/acme/app/pull/7).", /Link and HTML markup is not allowed/],
    ["stands", "The work is at https://example.com/elsewhere now.", /must be one of this session's own links/],
    ["reason", "Read it at www.example.com today.", /must be one of this session's own links/],
    ["stands", "It is done &#58; merged.", /Write the character itself/],
    ["stands", "![chart](x.png) shows it is done.", /Images are not allowed in a session reading/]
  ]) assert.match(problemsOf(check({ [field]: value })), problem, value);
  // The session's own pull request link may be written, bare.
  assert.equal(check({ stands: "The pull request at https://github.com/acme/app/pull/7 was open when the Supervisor read it an hour ago." }).valid.size, 1);
});

test("no internal id reaches the owner: not the session's key, not a handle, not a provider session id", () => {
  for (const [value, named] of [
    ["The session paseo:srv_test.signup is blocked.", /Internal ids must not be shown to the owner/],
    ["The agent agent-7f3e9a is blocked.", /Internal ids must not be shown to the owner/],
    ["Provider session 0199aa11-2b3c-7d4e-8f90-a1b2c3d4e5f6 ended on an error.", /Internal ids must not be shown to the owner/],
    ["The work moved to S-9f8e7d6c last week.", /Handles must not be shown to the owner\. Remove: "S-9f8e7d6c"/],
    ["The limit is on account A-3f9c1b and resets tomorrow.", /Handles must not be shown to the owner\. Remove: "A-3f9c1b"/],
    ["The work moved to `S-9f8e7d6c` last week.", /Handles must not be shown to the owner/]
  ]) assert.match(problemsOf(check({ stands: value })), named, value);
  // An ordinary hyphenated word is not a handle.
  assert.equal(check({ stands: "It was a-decade-old problem, fixed on 14 December." }).valid.size, 1);
});

test("a row may not write the parts the application writes around a reading", () => {
  for (const value of [
    "Supervisor's reading: all is well.", "Not confirmed: the merge.", "On record: pull request 7 is merged.", "Fixed rule: no PR.",
    "The pull request merged (confirmed).", "The work is done (not confirmed)."
  ]) assert.match(problemsOf(check({ stands: value })), /Do not write the parts the application writes/, value);
  assert.equal(check({ stands: "The agent says the merge is confirmed, and the record does not show it." }).valid.size, 1);
});

test("a secret in a row is sent back once, and with no attempt left it is taken out before the row is stored", () => {
  const leaked = "The agent was told to use this key: zk-live-9f8e7d6c5b4a39281706f5e4d3c2b1a0 for the export.";
  const first = check({ stands: leaked });
  assert.equal(first.valid.size, 0);
  assert.match(problemsOf(first), /looks like a secret or token\. Remove it\./);
  const last = check({ stands: leaked }, { final: true });
  assert.equal(last.valid.size, 1);
  assert.ok(!JSON.stringify([...last.valid.values()]).includes("9f8e7d6c5b4a39281706f5e4d3c2b1a0"));
  // The product's own redaction counts too, not only the evidence reader's gate.
  assert.match(problemsOf(check({ stands: "It used api key: sk-live-abcdefghijklmnopqrstuvwxyz0123456789 for the export." })), /looks like a secret or token/);
});

// ---------- what counts as confirmed ----------

test("'finished' and 'replaced' are confirmed only by a record code read; a model's statement that something merged is never a record", () => {
  const row = (extra = {}) => ({ ...cannotTellRow("S-1a2b3c4d"), verdict: "finished", stands: "The pull request merged yesterday and the work is done.", reason: "The agent says the pull request merged on 16 December.", ...extra });
  const open = expectation();
  // The model says merged; the Supervisor's own read says open.
  assert.deepEqual(stallConfirmation(row(), open), { confirmed: false, record: null });
  const stored = storedStallReview(row(), open, NOW);
  assert.equal(stored.confirmed, false);
  assert.equal(stored.record, null);
  const view = stallReviewView(stored);
  assert.equal(view.inWords, "Finished (not confirmed)");
  assert.equal(view.confirmed, false);
  assert.match(view.notConfirmed, /No record the Supervisor itself read backs this/);
  assert.equal(view.onRecord, undefined);
  // No pull request at all: the same.
  assert.equal(stallConfirmation(row(), expectation({ pullRequest: null })).confirmed, false);

  // Merged in the Supervisor's own read: confirmed, and the record is named.
  const merged = expectation({ pullRequest: { ref: "acme/app#7", state: "MERGED", mergedAt: ago(DAY), closedAt: null, readAt: ago(HOUR) } });
  const confirmed = storedStallReview(row(), merged, NOW);
  assert.equal(confirmed.confirmed, true);
  assert.deepEqual(confirmed.record, { kind: "pull-request", ref: "acme/app#7", state: "MERGED", at: ago(DAY), readAt: ago(HOUR) });
  const confirmedView = stallReviewView(confirmed);
  assert.equal(confirmedView.inWords, "Finished");
  assert.equal(confirmedView.onRecord, "Pull request acme/app#7 is merged (2026-12-16), as the Supervisor read it on 2026-12-17.");
  assert.equal(confirmedView.notConfirmed, undefined);
  // Closed counts as a record too, and is said for what it is.
  const closed = storedStallReview(row({ verdict: "replaced" }), expectation({ pullRequest: { ref: "acme/app#7", state: "CLOSED", mergedAt: null, closedAt: ago(DAY), readAt: ago(HOUR) } }), NOW);
  assert.equal(closed.confirmed, true);
  assert.match(stallReviewView(closed).onRecord, /Pull request acme\/app#7 is closed without a merge on record/);

  // "replaced" by the session the Supervisor created to continue this one,
  // and only when the row names that session.
  const continued = expectation({ continuedBy: [{ handle: "S-9f8e7d6c", title: "Signup form", created: ago(2 * DAY) }], relatedHandles: ["S-9f8e7d6c", "S-55555555"] });
  const named = check({ verdict: "replaced", replacedBy: "S-9f8e7d6c" }, { expect: continued }).valid.get("S-1a2b3c4d");
  assert.deepEqual(stallConfirmation(named, continued), { confirmed: true, record: { kind: "continuation", title: "Signup form", created: ago(2 * DAY) } });
  assert.equal(stallReviewView(storedStallReview(named, continued, NOW)).onRecord, "The Supervisor created another session to continue this one, titled \"Signup form\" (2026-12-15).");
  const weak = check({ verdict: "replaced", replacedBy: "S-55555555" }, { expect: continued }).valid.get("S-1a2b3c4d");
  assert.equal(stallConfirmation(weak, continued).confirmed, false, "a session that merely shares a title is not a record");
  assert.equal(stallConfirmation(check({ verdict: "replaced" }, { expect: continued }).valid.get("S-1a2b3c4d"), continued).confirmed, false);
  assert.equal(stallReviewView(storedStallReview(weak, continued, NOW)).inWords, "Replaced by another session (not confirmed)");
  // A handle that is not in the block is refused, not guessed at.
  assert.match(problemsOf(check({ verdict: "replaced", replacedBy: "S-00000000" }, { expect: continued })), /replacedBy must be the handle of a session listed under this block's relatedSessions/);
  // A continuation does not make a session "finished".
  assert.equal(stallConfirmation({ ...named, verdict: "finished" }, continued).confirmed, false);
  // Other verdicts make no claim a record could confirm.
  assert.equal(stallReviewView(storedStallReview(check({}).valid.get("S-1a2b3c4d"), merged, NOW)).confirmed, undefined);
});

test("in a real run the confirmation comes from the Supervisor's own records, whatever the row says", async (t) => {
  const folder = "/work/export";
  const f = stalledFleet(t, [
    stalled("merged", { daysAgo: 6, row: { pr: { ref: "acme/app#7", state: "MERGED" } } }),
    stalled("says-merged", { daysAgo: 5, row: { pr: { ref: "acme/app#8", state: "OPEN" } } }),
    stalled("original", { daysAgo: 4, row: { title: "Billing export" }, record: { cwd: folder, createdAt: ago(10 * DAY) } }),
    stalled("continuation", { daysAgo: 3, row: { title: "Billing export" }, record: { cwd: folder, createdAt: ago(3 * DAY + HOUR), labels: { "openagi.created_by": "supervisor" } } })
  ], {
    rows: (candidate) => {
      const finished = { verdict: "finished", stands: "The agent says the pull request merged and the work is done.", reason: "The agent's last message says the pull request merged." };
      if (candidate.handle === f.handleOf("original")) return { verdict: "replaced", replacedBy: f.handleOf("continuation"), stands: "The work continues in the session the Supervisor opened for it three days ago." };
      return candidate.handle === f.handleOf("continuation") ? {} : finished;
    }
  });
  f.sup.store.state.lastPrReads = { "acme/app#7": { ref: "acme/app#7", state: "MERGED", mergedAt: ago(DAY), readAt: ago(HOUR) } };
  const summary = await f.run();
  assert.equal(summary.reviewed, 4);
  assert.deepEqual(summary.verdicts.map((verdict) => [verdict.verdict, verdict.confirmed]), [["finished", true], ["finished", false], ["replaced", true], ["cannot_tell", undefined]]);
  assert.equal(f.reviewOf("merged").record.ref, "acme/app#7");
  assert.equal(f.rowOf("says-merged").stallReview.inWords, "Finished (not confirmed)");
  assert.equal(f.reviewOf("original").record.kind, "continuation");
  // The turn was given the link it may repeat, and the continuation as a
  // related session, by handle.
  const blocks = Object.fromEntries(f.calls[0].candidates.map((candidate) => [candidate.handle, candidate.bundle]));
  assert.deepEqual(blocks[f.handleOf("merged")].links, [{ label: "acme/app#7", url: "https://github.com/acme/app/pull/7" }]);
  assert.ok(blocks[f.handleOf("original")].relatedSessions.sessions.some((session) => session.handle === f.handleOf("continuation") && /a continuation the Supervisor created/.test(session.relation)));
  assert.deepEqual(f.calls[0].candidates.find((candidate) => candidate.handle === f.handleOf("original")).expect.continuedBy.map((session) => session.handle), [f.handleOf("continuation")]);
});

// ---------- the turn, its tool and its limits ----------

test("the turn is told what it is, handed the owner's instruction and one evidence block per session, and its submit tool is refused outside an open run and from any other turn", async (t) => {
  let during = null;
  const f = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 })], {
    deps: {
      stallReviewTurn: async (turn) => {
        f.calls.push(turn);
        const reviewer = f.sup.stallReviewer;
        during = {
          // Another turn, while this review is open: the owner's chat, the
          // check-in's review, a turn with no origin.
          ownerChat: assert.throws(() => reviewer.submit([cannotTellRow(turn.candidates[0].handle)], { origin: "chat", sessionId: "devices:supervisor:main" }), /only for the scheduled Supervisor stalled-session review/),
          checkin: assert.throws(() => reviewer.submit([], { origin: "supervisor-checkin", sessionId: "fleet:supervisor-checkin" }), /only for the scheduled/),
          wrongSession: assert.throws(() => reviewer.submit([], { origin: STALL_REVIEW_ORIGIN, sessionId: "devices:supervisor:main" }), /only for the scheduled/),
          bare: assert.throws(() => reviewer.submit([]), /only for the scheduled/)
        };
        return turn.submit(turn.candidates.map((candidate) => cannotTellRow(candidate.handle)));
      }
    }
  });
  // Before any run there is nothing to submit to.
  assert.throws(() => f.sup.stallReviewer.submit([], { origin: STALL_REVIEW_ORIGIN, sessionId: STALL_REVIEW_SESSION_ID }), /no review is waiting for an answer/);
  const summary = await f.run({ id: "supervisor-stall-review", name: "Supervisor stalled-session review", input: { prompt: "Tell me only what needs me." } });
  assert.equal(summary.reviewed, 2);
  assert.ok(during, "the refusals were tried while the run was open");
  // And after it, nothing again: a late answer from an abandoned turn lands nowhere.
  assert.throws(() => f.sup.stallReviewer.submit([cannotTellRow(f.handleOf("a"))], { origin: STALL_REVIEW_ORIGIN, sessionId: STALL_REVIEW_SESSION_ID }), /no review is waiting for an answer/);

  const { text, instruction, candidates } = f.calls[0];
  assert.equal(instruction, "Tell me only what needs me.");
  assert.match(text, /^\[Scheduled run "Supervisor stalled-session review"\. Now: .* 2026-12-17T05:40:00\.000Z UTC\. 2 sessions to review: S-[0-9a-f]{8}, S-[0-9a-f]{8}\.\]/);
  assert.ok(text.includes(STALL_REVIEW_PREAMBLE));
  assert.match(text, /<owner_instruction>\nTell me only what needs me\.\n<\/owner_instruction>/);
  for (const candidate of candidates) assert.ok(text.includes(`<evidence handle="${candidate.handle}">`));
  // The session's own key is not in the text: a block names it by handle.
  assert.ok(!text.includes(paseoKey("a")) && !text.includes("srv_test"));
  // The fixed part describes every field of the row and every check.
  for (const word of [...STALL_VERDICTS, "title", "asked", "stands", "whyNotMoving", "need", "nextStep", "until", "replacedBy", "reason", "missing", "never a record"]) assert.ok(STALL_REVIEW_PREAMBLE.includes(word), word);
  // With no stored instruction the default stands, the owner's to edit.
  assert.match(DEFAULT_STALL_REVIEW_PROMPT, /^You are the Supervisor, reviewing sessions that have stopped moving\./);
  assert.match(DEFAULT_STALL_REVIEW_PROMPT, /8\. When the evidence does not settle it, say cannot tell and say what is missing\./);

  // The tool: no side effect, one row per handle, at most four.
  const tool = stallSubmitTool(() => ({}));
  assert.equal(tool.name, STALL_SUBMIT_TOOL);
  assert.equal(tool.sideEffects, false);
  assert.equal(tool.parameters.properties.rows.maxItems, 4);
  assert.deepEqual(tool.parameters.properties.rows.items.properties.verdict.enum, [...STALL_VERDICTS]);
  // The turn may call the check-in's reads, not the raw chat read, and its
  // own submit tool; nothing that sends, answers, merges or schedules.
  assert.deepEqual(STALL_TOOL_ALLOWLIST.filter((name) => name !== STALL_SUBMIT_TOOL).every((name) => CHECKIN_TOOL_ALLOWLIST.includes(name)), true);
  assert.equal(STALL_TOOL_ALLOWLIST.includes("fleet_read_chat"), false);
  assert.equal(STALL_TOOL_ALLOWLIST.includes("fleet_submit_checkin"), false);
  for (const name of ["fleet_send_message", "fleet_answer_question", "fleet_act_card", "fleet_archive_session", "fleet_preferences", "schedule_message", "update_cron_job"]) assert.equal(STALL_TOOL_ALLOWLIST.includes(name), false, name);
});

test("a row with a problem comes back once to be fixed; what was accepted on the first attempt stands, and a third call is refused", async (t) => {
  const attempts = [];
  const f = stalledFleet(t, [stalled("a", { daysAgo: 4 }), stalled("b")], {
    deps: {
      stallReviewTurn: async (turn) => {
        const [a, b] = turn.candidates.map((candidate) => candidate.handle);
        attempts.push(turn.submit([cannotTellRow(a), { ...cannotTellRow(b), verdict: "needs_owner" }]));
        attempts.push(turn.submit([{ ...cannotTellRow(a), stands: "**Broken** now." }, { ...cannotTellRow(b), verdict: "needs_owner", need: "The owner has to choose the copy: the agent asked \"Short or long?\"" }]));
        assert.throws(() => turn.submit([cannotTellRow(a)]), /already used its attempts/);
      }
    }
  });
  const summary = await f.run();
  assert.equal(attempts[0].accepted, false);
  assert.match(attempts[0].note, /Fix these rows and call fleet_submit_stall_review once more with every row\./);
  assert.equal(attempts[1].accepted, false);
  assert.match(attempts[1].note, /No attempts left\. Rows with problems are not stored\./);
  assert.equal(summary.reviewed, 2);
  // The first attempt's good row for "a" was not undone by the second's bad one.
  assert.equal(f.reviewOf("a").stands, cannotTellRow("x").stands);
  assert.equal(f.reviewOf("b").verdict, "needs_owner");
});

test("a failed review leaves the session as it was shown before, and the session waits longer after each failure", async (t) => {
  const f = stalledFleet(t, [stalled("fails"), stalled("works", { daysAgo: 4 })], { rows: (candidate) => (candidate.handle === f.handleOf("fails") ? null : {}) });
  const first = await f.run();
  assert.deepEqual({ reviewed: first.reviewed, failed: first.failed }, { reviewed: 1, failed: 1 });
  // Today's wording stays: the fixed rule's own reason, and no reading.
  assert.equal(f.rowOf("fails").stallReview, undefined);
  assert.equal(f.rowOf("fails").reason, "no PR");
  assert.equal(f.reviewOf("fails"), null);
  const failure = f.sup.store.stallReviewFailure(paseoKey("fails"));
  assert.equal(failure.count, 1);
  assert.match(failure.reason, /No row for this handle/);

  // Inside the back-off no model is asked for it.
  f.clock.now += reviewRetryDelayMs(1) - MIN;
  const waiting = await f.run();
  assert.equal(waiting.reason, "waiting-out-failures");
  assert.equal(f.calls.length, 1);
  // After it, it is tried again; a second failure doubles the wait.
  f.clock.now += 2 * MIN;
  assert.equal((await f.run()).failed, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(f.sup.store.stallReviewFailure(paseoKey("fails")).count, 2);
  f.clock.now += reviewRetryDelayMs(1) + MIN;
  assert.equal((await f.run()).reason, "waiting-out-failures");
  assert.ok(reviewRetryDelayMs(2) > reviewRetryDelayMs(1));
  f.clock.now += reviewRetryDelayMs(2);
  // A good row clears the count.
  f.sup.stallReviewer.deps.stallReviewTurn = async (turn) => turn.submit(turn.candidates.map((candidate) => cannotTellRow(candidate.handle)));
  assert.equal((await f.run()).reviewed, 1);
  assert.equal(f.sup.store.stallReviewFailure(paseoKey("fails")), null);
  assert.equal(f.rowOf("fails").stallReview.verdict, "cannot_tell");
});

test("a session whose evidence cannot be put together fails alone: the others in the turn are reviewed, and it waits out its back-off", async (t) => {
  const unreadable = paseoKey("unreadable");
  const f = stalledFleet(t, [stalled("fine"), stalled("unreadable", { daysAgo: 5 })], {
    deps: { buildStallEvidence: async (row, context) => { if (row.key === unreadable) throw new Error("the transcript went away"); return buildStallEvidence(row, context); } }
  });
  const run = await f.run();
  assert.deepEqual({ candidates: run.candidates, reviewed: run.reviewed, failed: run.failed }, { candidates: 1, reviewed: 1, failed: 1 });
  assert.deepEqual(f.calls[0].candidates.map((candidate) => candidate.handle), [f.handleOf("fine")]);
  assert.ok(f.reviewOf("fine"));
  assert.equal(f.reviewOf("unreadable"), null);
  assert.equal(f.rowOf("unreadable").stallReview, undefined, "it shows the fixed rule's label alone, as before");
  const failure = f.sup.store.stallReviewFailure(unreadable);
  assert.equal(failure.count, 1);
  assert.match(failure.reason, /^the evidence for the review could not be put together: the transcript went away/);
  // Until the back-off has passed no model is asked about it again.
  f.clock.now += MIN;
  assert.equal((await f.run()).reason, "waiting-out-failures");
  assert.equal(f.calls.length, 1);

  // When no session of a turn has evidence, no model is asked at all.
  const alone = stalledFleet(t, [stalled("unreadable")], { deps: { buildStallEvidence: async () => { throw new Error("the transcript went away"); } } });
  const none = await alone.run();
  assert.deepEqual({ reason: none.reason, failed: none.failed, reviewed: none.reviewed }, { reason: "no-evidence", failed: 1, reviewed: 0 });
  assert.equal(alone.calls.length, 0);
  assert.equal(alone.sup.store.stallReviewRuns().turns, 0, "and the run counts against no limit");
});

test("when a second reading fails, the first one stays, marked as older than the evidence", async (t) => {
  const f = stalledFleet(t, [stalled("a")]);
  await f.run();
  const before = f.reviewOf("a");
  appendToTimeline(f.paseoHome, 1, [typed(f.clock.now - 30 * MIN, "Use the short copy.")]);
  f.sup.stallReviewer.deps.stallReviewTurn = async (turn) => turn.submit([{ ...cannotTellRow(turn.candidates[0].handle), stands: "It is at paseo:srv_test.a now." }]);
  f.clock.now += 10 * MIN;
  const second = await f.run();
  assert.equal(second.failed, 1);
  assert.match(f.sup.store.stallReviewFailure(paseoKey("a")).reason, /the review's row was refused: Internal ids must not be shown/);
  const after = f.reviewOf("a");
  assert.equal(after.stands, before.stands);
  assert.equal(after.hash, before.hash);
  assert.equal(after.reviewedAt, before.reviewedAt);
  assert.ok(after.changedAt);
});

test("a turn that throws or runs out of time is a failure for each of its sessions, and the next run is let through", async (t) => {
  const down = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 })], { deps: { stallReviewTurn: async () => { throw new Error("provider is down: key sk-live-abcdefghijklmnopqrstuvwxyz0123456789 rejected"); } } });
  const summary = await down.run();
  assert.deepEqual({ reviewed: summary.reviewed, failed: summary.failed }, { reviewed: 0, failed: 2 });
  assert.match(summary.turnError, /provider is down/);
  assert.ok(!JSON.stringify([summary, down.sup.store.stallReviewFailure(paseoKey("a"))]).includes("abcdefghijklmnopqrstuvwxyz0123456789"));
  assert.equal(down.sup.stallReviewer.openRun, null);

  let aborted = false;
  const slow = stalledFleet(t, [stalled("a")], {
    deps: {
      stallReviewTurnTimeoutMs: 20,
      stallReviewTurn: ({ signal }) => new Promise((resolve) => { signal.addEventListener("abort", () => { aborted = true; }); setTimeout(resolve, 200); })
    }
  });
  const timedOut = await slow.run();
  assert.equal(timedOut.failed, 1);
  assert.match(timedOut.turnError, /The stalled-session review timed out\./);
  assert.equal(aborted, true);
});

test("one run at a time: a second run that arrives while a review is out reviews nothing, and a run that never comes back stops counting", async (t) => {
  let release = null;
  const held = new Promise((resolve) => { release = resolve; });
  const f = stalledFleet(t, [stalled("a")], {
    deps: { stallReviewTurn: async (turn) => { await held; return turn.submit([cannotTellRow(turn.candidates[0].handle)]); } }
  });
  // From the schedule's own tick the turn is not awaited: it is reported as started.
  const started = await f.sup.runScheduledStallReview({ detach: true });
  assert.deepEqual({ deferred: started.deferred, reason: started.reason, candidates: started.candidates }, { deferred: true, reason: "review-started", candidates: 1 });
  const second = await f.run();
  assert.deepEqual({ deferred: second.deferred, reason: second.reason }, { deferred: true, reason: "review-in-progress" });
  release();
  await f.sup.stallReviewer.inFlight;
  assert.equal(f.reviewOf("a").verdict, "cannot_tell");
  assert.equal(f.sup.stallReviewHistory().length, 1);
  assert.equal(f.sup.stallReviewHistory()[0].reviewed, 1);

  // With nothing to read, the tick is answered at once with the reason.
  assert.equal((await f.sup.runScheduledStallReview({ detach: true })).reason, "nothing-to-review");

  const stuck = stalledFleet(t, [stalled("a")], { deps: { stallReviewRunStaleMs: 1, stallReviewTurn: () => new Promise(() => {}) } });
  await stuck.sup.runScheduledStallReview({ detach: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  stuck.sup.stallReviewer.deps.stallReviewTurn = async (turn) => turn.submit([cannotTellRow(turn.candidates[0].handle)]);
  // The stuck run stops counting as one, so the next is let through.
  const next = await stuck.run();
  assert.equal(next.reviewed, 1);
});

test("the daily limit on turns and the model budget pause both stop a run before any model is asked", async (t) => {
  const sessions = () => ["a", "b", "c", "d", "e", "g"].map((id, index) => stalled(id, { daysAgo: 2 + index }));
  const capped = stalledFleet(t, sessions(), { deps: { stallReviewDailyTurns: 1 } });
  assert.equal((await capped.run()).reviewed, 4);
  capped.clock.now += 10 * MIN;
  const over = await capped.run();
  assert.deepEqual({ deferred: over.deferred, reason: over.reason, waiting: over.waiting, turnsToday: over.turnsToday }, { deferred: true, reason: "daily-limit", waiting: 2, turnsToday: 1 });
  assert.equal(capped.calls.length, 1);
  // The count is per day and survives a restart.
  assert.deepEqual(new FleetStore({ dir: capped.sup.store.dir }).stallReviewRuns().turns, 1);
  capped.clock.now += DAY;
  assert.equal((await capped.run()).reviewed, 2);
  assert.equal(capped.sup.store.stallReviewRuns().turns, 1);

  const metered = [];
  const paused = stalledFleet(t, sessions(), { deps: { modelBudget: () => ({ exceeded: true, spentUsd: 5, dailyUsdLimit: 5 }) } });
  paused.sup.usage.model = (stage, record) => metered.push([stage, record]);
  const held = await paused.run();
  assert.deepEqual({ deferred: held.deferred, reason: held.reason }, { deferred: true, reason: "model-budget" });
  assert.equal(paused.calls.length, 0);
  assert.deepEqual(metered, [["stall-review", { skipped: "budget" }]]);
  assert.equal(paused.sup.store.stallReviewRuns().turns, 0);

  // A turn that runs is metered once, with how many sessions it covered.
  const counted = stalledFleet(t, sessions());
  const usage = [];
  counted.sup.usage.model = (stage, record) => usage.push([stage, record]);
  await counted.run();
  assert.deepEqual(usage, [["stall-review", { calls: 1, items: 4, ok: true, model: null }]]);
});

// ---------- nothing is acted on ----------

test("a full run sends nothing to any agent, creates no card, archives nothing and posts nothing to any chat, whatever the verdicts", async (t) => {
  const verdicts = {
    a: { verdict: "needs_owner", need: "The owner has to choose the copy: the agent asked \"Short or long?\"" },
    b: { verdict: "can_continue", nextStep: "The agent would rerun the failing test and push the fix." },
    c: { verdict: "finished" },
    d: { verdict: "replaced" },
    e: { verdict: "needs_someone_else", need: "A reviewer other than the author has to approve the pull request." },
    g: { verdict: "blocked_until", until: "The usage limit resets on 19 December at 09:00 UTC" }
  };
  const f = stalledFleet(t, Object.keys(verdicts).map((id, index) => stalled(id, { daysAgo: 2 + index })), {
    rows: (candidate) => verdicts[Object.keys(verdicts).find((id) => f.handleOf(id) === candidate.handle)]
  });
  const journal = () => (fs.existsSync(f.sup.store.journalPath) ? fs.readFileSync(f.sup.store.journalPath, "utf8") : "");
  const before = { effects: f.sideEffects(), journal: journal(), ledger: JSON.stringify(f.sup.store.state.ledger), archived: JSON.stringify(f.sup.store.state.createdSessions), preferences: JSON.stringify(f.sup.store.preferences()) };
  assert.equal((await f.run()).reviewed, 4);
  assert.equal((await f.run()).reviewed, 2);
  assert.deepEqual(f.sideEffects(), before.effects);
  assert.deepEqual(f.sideEffects(), { actions: 0, cards: 0, chatPosts: 0, chatNotices: 0, pushes: 0, sends: 0, requestsToAnotherComputer: 0 });
  assert.equal(journal(), before.journal, "no action was recorded");
  assert.equal(JSON.stringify(f.sup.store.state.ledger), before.ledger, "no nudge was counted");
  assert.equal(JSON.stringify(f.sup.store.state.createdSessions), before.archived);
  assert.equal(JSON.stringify(f.sup.store.preferences()), before.preferences);
  // The next step of a session that can continue is stored and shown, and
  // said to be unsent.
  const canContinue = f.rowOf("b").stallReview;
  assert.equal(canContinue.nextStep, verdicts.b.nextStep);
  assert.equal(canContinue.nextStepNote, "Stored for the owner. Nothing was sent to the agent.");
  // The rows keep the state and the reason the fixed rules gave them.
  for (const id of Object.keys(verdicts)) {
    assert.equal(f.rowOf(id).state, "idle-no-pr", id);
    assert.equal(f.rowOf(id).reason, "no PR", id);
  }
});

test("a computer paired worker-only reviews its own sessions and posts nothing; a session another computer hosts is not reviewed here", async (t) => {
  const f = stalledFleet(t, [stalled("mine"), stalled("hosted-elsewhere", { daysAgo: 4 }), stalled("marked-remote", { daysAgo: 5 })]);
  writeNodeConfig({ remote: "http://100.64.0.9:43210", token: null, nodeToken: "n", nodeEnrollmentConfirmed: true }, f.dir);
  // The check-in on this computer falls back to the fixed form; the review does not.
  assert.equal(f.sup.checkinComposerInForce().reason, "worker-only-node");
  // The same chat as another computer's Paseo server lists it, and one this
  // process saw marked as not local.
  const snapshot = f.sup.store.snapshot;
  f.sup.store.recordSnapshot({ ...snapshot, threads: snapshot.threads.map((row) => (row.key === paseoKey("hosted-elsewhere") ? { ...row, key: "paseo:srv_other.hosted-elsewhere" } : row)) });
  f.sup.lastThreads.set(paseoKey("marked-remote"), { key: paseoKey("marked-remote"), kind: "paseo", meta: { isLocalHost: false } });
  const before = f.sideEffects();
  const summary = await f.run();
  assert.deepEqual({ listed: summary.listed, reviewed: summary.reviewed }, { listed: 1, reviewed: 1 });
  assert.deepEqual(f.calls[0].candidates.map((candidate) => candidate.handle), [f.handleOf("mine")]);
  assert.equal(f.rowOf("mine").stallReview.verdict, "cannot_tell");
  assert.deepEqual(Object.keys(f.sup.store.stallReviews()), [paseoKey("mine")]);
  assert.deepEqual(f.sideEffects(), before);
  assert.equal(f.sideEffects().requestsToAnotherComputer, 0);
  assert.equal(f.sideEffects().chatPosts, 0);
});

// ---------- switching it off ----------

test("the owner's setting and the operator's variable each switch the review off: no run, no model, no reading shown", async (t) => {
  assert.equal(defaultPreferences().stallReview, "agent");
  assert.equal(normalizePreferences({ stallReview: "sometimes" }).stallReview, "agent");
  assert.equal(applyPreferencePatch(defaultPreferences(), { stallReview: "off" }).stallReview, "off");
  assert.deepEqual(stallReviewInForce({ stallReview: "agent" }, { env: {} }), { mode: "agent", reason: "owner-setting" });
  assert.deepEqual(stallReviewInForce({ stallReview: "off" }, { env: {} }), { mode: "off", reason: "owner-setting" });
  for (const value of ["off", "0", "false", "no", " OFF "]) assert.deepEqual(stallReviewInForce({ stallReview: "agent" }, { env: { OPENAGI_SUPERVISOR_STALL_REVIEW: value } }), { mode: "off", reason: "environment" }, value);
  // The variable cannot switch on what the owner switched off.
  assert.equal(stallReviewInForce({ stallReview: "off" }, { env: { OPENAGI_SUPERVISOR_STALL_REVIEW: "agent" } }).mode, "off");

  const env = {};
  const f = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 })], { deps: { env } });
  await f.run();
  assert.equal(f.rowOf("a").stallReview.verdict, "cannot_tell");
  assert.deepEqual(f.sup.getState().stallReview.mode, "agent");

  env.OPENAGI_SUPERVISOR_STALL_REVIEW = "off";
  appendToTimeline(f.paseoHome, 1, [typed(f.clock.now - 30 * MIN, "Use the short copy.")]);
  assert.deepEqual(await f.run(), { skipped: true, reason: "stall-review-off", offBy: "environment" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.rowOf("a").stallReview, undefined, "no reading is shown while it is off");
  assert.deepEqual(f.sup.getState().stallReview, { mode: "off", reason: "environment", lastRun: f.sup.getState().stallReview.lastRun });
  assert.equal(fleetStatus(f.sup).notMoving, undefined);

  delete env.OPENAGI_SUPERVISOR_STALL_REVIEW;
  f.sup.updatePreferences({ stallReview: "off" }, { by: "owner" });
  assert.deepEqual(await f.run(), { skipped: true, reason: "stall-review-off", offBy: "owner-setting" });
  assert.equal(f.calls.length, 1);
  f.sup.updatePreferences({ stallReview: "agent" }, { by: "owner" });
  assert.equal((await f.run()).reviewed, 1, "back on, the changed session is read");
});

// ---------- what is kept ----------

test("readings, failures and the day's turn count survive a restart, and the table is bounded", async (t) => {
  const first = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 }), stalled("fails", { daysAgo: 5 })], { rows: (candidate) => (candidate.handle === first.handleOf("fails") ? null : { verdict: "needs_owner", need: "The owner has to choose the copy." }) });
  await first.run();
  const kept = first.reviewOf("a");
  first.sup.stop();

  const again = stalledFleet(t, [], { dir: first.dir, paseoHome: first.paseoHome, rows: (candidate) => (candidate.handle === again.handleOf("fails") ? null : {}) });
  assert.deepEqual(again.reviewOf("a"), kept);
  assert.equal(again.rowOf("a").stallReview.need, "The owner has to choose the copy.");
  assert.equal(again.sup.store.stallReviewFailure(paseoKey("fails")).count, 1);
  assert.equal(again.sup.store.stallReviewRuns().turns, 1);
  // Nothing changed while it was down: the restart costs no model call, and
  // the failed session is still waiting out its back-off.
  const idle = await again.run();
  assert.equal(idle.reason, "waiting-out-failures");
  assert.equal(again.calls.length, 0);

  // What is read back is only what this code wrote.
  const review = { ...kept };
  const table = normalizeStallReviews({
    good: review,
    "no-hash": { ...review, hash: "" },
    "unknown-verdict": { ...review, verdict: "stuck" },
    "too-long": { ...review, stands: "x".repeat(STALL_FIELD_MAX.stands + 1) },
    "claims-confirmed": { ...review, verdict: "finished", confirmed: true, record: null },
    "left-long-ago": { ...review, offListAt: ago(15 * DAY) }
  }, NOW);
  assert.deepEqual(Object.keys(table).sort(), ["claims-confirmed", "good"]);
  assert.equal(table["claims-confirmed"].confirmed, false, "confirmed is never read back without its record");
  const many = Object.fromEntries(Array.from({ length: STALL_REVIEWS_MAX + 20 }, (_, index) => [`k${index}`, { ...review, reviewedAt: iso(NOW - index * MIN), offListAt: index % 2 ? ago(DAY) : null }]));
  const bounded = normalizeStallReviews(many, NOW);
  assert.equal(Object.keys(bounded).length, STALL_REVIEWS_MAX);
  assert.ok(Object.values(bounded).filter((entry) => !entry.offListAt).length === (STALL_REVIEWS_MAX + 20) / 2, "readings of sessions still on the list are kept first");
});

test("a reading is not shown for a session that is running again or has left the list, and comes back unread when the session returns unchanged", async (t) => {
  const f = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 })]);
  await f.run();
  const setRow = (id, patch) => {
    const snapshot = f.sup.store.snapshot;
    f.sup.store.recordSnapshot({ ...snapshot, threads: snapshot.threads.map((row) => (row.key === paseoKey(id) ? { ...row, ...patch } : row)) });
  };
  setRow("a", { state: "running" });
  assert.equal(f.rowOf("a").stallReview, undefined);
  assert.equal(f.rowOf("b").stallReview.verdict, "cannot_tell");
  // The next pass finds it off the list.
  f.clock.now += 10 * MIN;
  assert.equal((await f.run()).listed, 1);
  assert.ok(f.reviewOf("a").offListAt);
  setRow("a", { state: "idle-no-pr" });
  assert.equal(f.rowOf("a").stallReview, undefined, "not shown again before a pass has seen it back");
  f.clock.now += 10 * MIN;
  const back = await f.run();
  assert.equal(back.reason, "nothing-to-review", "the same evidence is not read a second time");
  assert.equal(f.reviewOf("a").offListAt, null);
  assert.equal(f.rowOf("a").stallReview.verdict, "cannot_tell");
  assert.equal(f.calls.length, 1);
});

// ---------- what the owner sees ----------

test("the session row and the thread detail carry the reading beside the fixed rule's own label, marked as the Supervisor's reading", async (t) => {
  const f = stalledFleet(t, [stalled("a", { row: { blockers: ["no PR"] } })], {
    rows: () => ({ verdict: "needs_owner", title: "Signup form copy", need: "The owner has to choose the copy: the agent asked \"Short or long?\"" })
  });
  assert.equal(f.rowOf("a").stallReview, undefined);
  await f.run();
  const row = f.rowOf("a");
  assert.deepEqual(row.stallReview, {
    source: STALL_READING_NOTE,
    verdict: "needs_owner",
    inWords: "Needs you",
    title: "Signup form copy",
    asked: cannotTellRow("x").asked,
    stands: cannotTellRow("x").stands,
    whyNotMoving: cannotTellRow("x").whyNotMoving,
    need: "The owner has to choose the copy: the agent asked \"Short or long?\"",
    reason: cannotTellRow("x").reason,
    missing: cannotTellRow("x").missing,
    line: "The owner has to choose the copy: the agent asked \"Short or long?\"",
    reviewedAt: iso(NOW)
  });
  // The old label is still there, unchanged.
  assert.equal(row.reason, "no PR");
  assert.deepEqual(row.blockers, ["no PR"]);
  assert.equal(row.state, "idle-no-pr");
  const detail = f.sup.threadDetail(paseoKey("a"));
  assert.deepEqual(detail.stallReview, row.stallReview);
  assert.equal(detail.reason, "no PR");
  // The tool that returns one thread returns the reading whole.
  const thread = fleetThread(f.sup, { key: paseoKey("a") }).thread;
  assert.deepEqual(thread.stallReview, row.stallReview);
  assert.equal(thread.reason, "no PR");
});

test("fleet_status carries a short 'not moving' list from every read session, needs-the-owner first, beyond its 60-row cap", async (t) => {
  // 70 quiet rows that outrank the stalled ones in the status list.
  const filler = Array.from({ length: 70 }, (_, index) => ({ key: `codex:filler-${index}`, kind: "codex", title: `filler ${index}`, state: "needs-human", reason: "asks a question", lastActivityAt: ago(index * MIN) }));
  const verdicts = {
    done: { verdict: "finished" },
    waits: { verdict: "needs_someone_else", need: "A reviewer other than the author has to approve the pull request." },
    yours: { verdict: "needs_owner", need: "The owner has to choose the copy." },
    unsure: {}
  };
  const f = stalledFleet(t, Object.keys(verdicts).map((id, index) => stalled(id, { daysAgo: 2 + index, row: { state: "done", watch: { group: "working" }, lastActivityAt: ago(30 * DAY) } })), {
    extraRows: filler, rows: (candidate) => verdicts[Object.keys(verdicts).find((id) => f.handleOf(id) === candidate.handle)]
  });
  await f.run();
  const status = fleetStatus(f.sup);
  assert.equal(status.threads.length, 60);
  assert.equal(status.threads.some((row) => row.stallReview), false, "none of the read sessions is among the 60 rows shown");
  const list = status.notMoving;
  assert.equal(list.source, STALL_READING_NOTE);
  assert.equal(list.total, 4);
  assert.deepEqual(list.byVerdict, { needs_owner: 1, needs_someone_else: 1, cannot_tell: 1, finished: 1 });
  assert.deepEqual(list.sessions.map((session) => session.verdict), ["needs_owner", "needs_someone_else", "cannot_tell", "finished"]);
  assert.deepEqual(list.sessions[0], {
    key: paseoKey("yours"), title: "Signup form fix", sessionTitle: "yours", verdict: "needs_owner", inWords: "Needs you",
    line: "The owner has to choose the copy.", reviewedAt: iso(NOW)
  });
  assert.equal(list.sessions[3].inWords, "Finished (not confirmed)");
  assert.equal(list.waitingForAReading, 0);

  // A row that is shown carries the reading in short, beside its own reason.
  const shown = fleetStatus(stalledFleet(t, [stalled("a")], { rows: () => verdicts.yours }).sup);
  assert.equal(shown.notMoving, undefined, "before any run there is no list");
  const one = stalledFleet(t, [stalled("a")], { rows: () => verdicts.yours });
  await one.run();
  const compact = fleetStatus(one.sup).threads.find((row) => row.key === paseoKey("a"));
  assert.deepEqual(compact.stallReview, { source: "Supervisor's reading", inWords: "Needs you", title: "Signup form fix", line: "The owner has to choose the copy.", reviewedAt: iso(NOW) });
  assert.equal(compact.reason, "no PR");
  assert.deepEqual(fleetStatus(one.sup).preferences.stallReview, "agent");

  // The list is short: what does not fit is counted, never dropped silently.
  const rows = Array.from({ length: 45 }, (_, index) => ({ key: `k${index}`, title: `t${index}`, stallReview: stallReviewView({ verdict: index === 44 ? "needs_owner" : "cannot_tell", title: "Work", missing: "Something.", reviewedAt: iso(NOW - index * MIN) }) }));
  const capped = notMovingList(rows);
  assert.equal(capped.sessions.length, 40);
  assert.equal(capped.notShown, 5);
  assert.equal(capped.sessions[0].key, "k44", "what needs the owner leads, however old its reading");
  assert.equal(notMovingList([]), null);
  assert.equal(notMovingList(rows, { review: { mode: "off" } }), null);
});

test("a row that is one provider session of a chat shows the chat's reading and is not listed a second time", () => {
  const view = stallReviewView({ verdict: "cannot_tell", title: "Work", missing: "Something.", reviewedAt: iso(NOW) }, { ofTheWholeChat: true });
  assert.equal(view.ofTheWholeChat, "This row is one provider session of a chat. The reading is of the whole chat.");
  const list = notMovingList([{ key: "chat", title: "chat", stallReview: stallReviewView({ verdict: "cannot_tell", title: "Work", missing: "Something.", reviewedAt: iso(NOW) }) }, { key: "part", title: "part", stallReview: view }]);
  assert.equal(list.total, 1);
  assert.deepEqual(list.sessions.map((session) => session.key), ["chat"]);
});
