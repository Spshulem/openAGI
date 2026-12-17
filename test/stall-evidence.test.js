// The evidence a stalled-session review reads, end to end: one chat read as
// one unit from every provider session it ran on, each user-side message
// labelled as far as a record proves who wrote it, clocks named for what
// they prove, one bounded bundle per chat that passes a secret gate, and the
// list of sessions the owner can see not moving. Nothing here sends anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { shortHash } from "../src/fleet/contracts.js";
import { STALL_BUNDLE_CHARS, buildStallEvidence, createStallReader, closeStallReader, laterSessionsOf, listOwnerVisibleStalls, readSessionFacts, stallHandle } from "../src/fleet/stall-evidence.js";
import { SECRET_GATE_MARK } from "../src/fleet/stall-secret-gate.js";
import {
  API_ID, DAY, HOUR, MIB, NOW, agent, ago, appendToTimeline, boxId, codexLine, codexToolOutput, failed, iso, paseoKey, readerFor, tmp, user,
  writeClaudeSession, writeCodex, writeCodexSession, writePaseoHome
} from "./support/stall-fixtures.js";

const TYPED = "typed here by the owner (proven)";
const ROUTED = "the owner's words, routed in by OpenAGI";
const NOT_PROVEN = "not proven";
const UNKNOWN = "unknown";
const OWNER_PATH = "OpenAGI's owner-message path; who wrote the words is not on record";
const LABEL_PATH = "OpenAGI, behind the Supervisor's label; who wrote the words is not on record";
const ANSWER_RELAY = "OpenAGI's answer relay; whether the owner or the Supervisor's automatic answering gave it is not on record";
// One of the Supervisor's stock messages, as its playbook renders it.
const MERGE_NUDGE = "[OpenAGI supervisor] Ready to merge? If not, get it ready. Left on #7 at 9f3c2ab: 1 failing check.";
const KEEP_ALIVE = "[OpenAGI supervisor] Supervisor keep-alive check: unfinished in-scope work remains in this session.";
const SUPERVISOR = "the Supervisor";
const AUTOMATIC = "an automatic answer by the Supervisor";

// A message the owner typed into the Paseo app's message box at `ms`.
const typed = (ms, text) => user(iso(ms), text, { id: boxId(ms) });
// A message a program sent through Paseo's programming interface.
const sentByProgram = (at, text) => user(at, text, { id: API_ID });
// Session files a program opened: nothing in them proves a person typed.
const BY_PROGRAM = { originator: "codex_cli_rs", source: "vscode" };
const BY_OPENAGI = { originator: "openagi-direct", source: "exec" };

const paseoRow = (agentId, extra = {}) => ({ key: paseoKey(agentId), kind: "paseo", title: agentId, state: "idle-no-pr", lastAgentText: "text", ...extra });
const from = (messages) => messages.map((message) => message.from);

// ---------- who each message is from, in each kind of record ----------

test("the same conversation read as a Codex rollout, a Claude project file and a Paseo timeline gives the same facts, and the Supervisor's messages never count as the owner's", async (t) => {
  const dir = tmp(t);
  const messages = [
    user(ago(5 * DAY), "Move the billing export to the new warehouse."),
    agent(ago(5 * DAY - 60_000), "The export job is migrated. Row counts match on staging."),
    user(ago(3 * DAY), KEEP_ALIVE),
    agent(ago(3 * DAY - 60_000), "Nothing is left in scope. Production cutover needs the owner's go-ahead."),
    user(ago(2 * DAY), MERGE_NUDGE)
  ];
  const paseoHome = writePaseoHome(dir, [{ id: "timeline", messages: messages.map((message, index) => (index === 0 ? { ...message, id: boxId(NOW - 5 * DAY) } : message)) }]);
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot: { threads: [] } };
  const claudeFile = path.join(dir, "claude.jsonl");
  fs.writeFileSync(claudeFile, messages.map((message, index) => JSON.stringify(message.from === "user"
    ? { type: "user", message: { role: "user", content: message.text }, timestamp: message.at, cwd: "/work/app", ...(index === 0 ? { origin: { kind: "human" }, entrypoint: "cli", promptSource: "typed" } : {}) }
    : { type: "assistant", message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: message.text }] }, timestamp: message.at })).join("\n") + "\n");
  const facts = {
    // Opened in the Codex terminal app, with no other program attached.
    codex: await readSessionFacts({ key: "codex:c1", kind: "codex", meta: { file: writeCodex(dir, "codex", messages) } }, context),
    claude: await readSessionFacts({ key: "claude:c1", kind: "claude", meta: { file: claudeFile } }, context),
    paseo: await readSessionFacts(paseoRow("timeline"), context)
  };
  for (const [kind, read] of Object.entries(facts)) {
    assert.equal(read.available, true, kind);
    assert.deepEqual(read.owner.typed.map((message) => message.text), ["Move the billing export to the new warehouse."], kind);
    assert.deepEqual(read.owner.words.map((message) => message.author), ["owner-typed-here"], kind);
    assert.equal(read.first.text, "Move the billing export to the new warehouse.", kind);
    assert.equal(read.supervisor.countInRead, 2, kind);
    assert.deepEqual(read.supervisor.nearEnd.map((message) => message.marks.prefix), ["[OpenAGI supervisor]", "[OpenAGI supervisor]"], kind);
    assert.deepEqual(read.unproven, [], kind);
    // Each clock says what it proves. The Supervisor's two later messages
    // move only the Supervisor's clock.
    assert.deepEqual(read.clocks.ownerTypedHereProven, { at: ago(5 * DAY), reliable: true }, kind);
    assert.deepEqual(read.clocks.ownerWordsLastArrived, { at: ago(5 * DAY), reliable: true }, kind);
    assert.equal(read.clocks.lastUnprovenUserSideMessage, null, kind);
    assert.equal(read.clocks.supervisorLastWrote.at, ago(2 * DAY), kind);
    assert.equal(read.clocks.agentLastReallySpoke.at, ago(3 * DAY - 60_000), kind);
    assert.deepEqual(read.spine.map((message) => message.author), ["owner-typed-here", "agent", "not-proven", "agent", "not-proven"], kind);
  }
  // The basis says which record proves it.
  assert.match(facts.codex.owner.typed[0].basis, /opened in the Codex terminal app and no other program is attached/);
  assert.match(facts.claude.owner.typed[0].basis, /Claude's own row records a person/);
  assert.match(facts.paseo.owner.typed[0].basis, /only the Paseo app's message box writes/);
  assert.match((await readSessionFacts({ key: "coding:chat_1", kind: "coding" }, context)).reason, /no transcript reader for "coding" sessions/);
});

// ---------- one chat, one unit ----------

const CLAUDE_HALF = "11111111-2222-4333-8444-555555555555";
const CODEX_HALF = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const ENVELOPE = `Context from earlier turns in this chat.\n${"USER: Build the importer.\nASSISTANT: The importer reads the first two tables.\n".repeat(6)}\nCurrent user message follows:\nNow add the third table.`;

// A Paseo chat that ran on Claude and was switched to Codex: its earlier
// transcript is under the agent record's previous sessions.
function writeSwitchedChat(dir) {
  const asked = NOW - 6 * DAY;
  const again = NOW - 3 * DAY;
  writeClaudeSession(dir, CLAUDE_HALF, [
    user(iso(asked + 1_000), "Build the importer."),
    agent(iso(asked + 60_000), "The importer reads the first two tables."),
    failed(iso(asked + HOUR), "API Error: 400 unknown provider for model claude-test")
  ]);
  writeCodexSession(dir, CODEX_HALF, [
    user(iso(again + 2_000), ENVELOPE),
    agent(iso(again + 60_000), "The third table is added. Blocked on: credentials for the fourth.")
  ], BY_PROGRAM);
  return writePaseoHome(dir, [{
    id: "switched",
    messages: [
      typed(asked, "Build the importer."),
      agent(iso(asked + 60_000), "The importer reads the first two tables."),
      typed(again, "Now add the third table."),
      agent(iso(again + 60_000), "The third table is added. Blocked on: credentials for the fourth.")
    ],
    record: { provider: "codex", title: "Importer", persistence: { sessionId: CODEX_HALF }, previousSessions: [{ provider: "claude", sessionId: CLAUDE_HALF }] }
  }]);
}

test("a Paseo chat that switched provider is one unit read from every session it ran on, and its earlier half is not a session of its own", async (t) => {
  const dir = tmp(t);
  const paseoHome = writeSwitchedChat(dir);
  const chat = paseoRow("switched", { title: "Importer", state: "needs-human" });
  const deadHalf = { key: `claude:${CLAUDE_HALF}`, kind: "claude", title: "Importer", state: "infra-blocked", lastAgentText: "API Error: 400" };
  const liveHalf = { key: `codex:${CODEX_HALF}`, kind: "codex", title: "Importer", state: "idle-no-pr", lastAgentText: "text" };
  const snapshot = { threads: [deadHalf, chat, liveHalf] };
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot };

  const facts = await readSessionFacts(chat, context);
  assert.deepEqual(facts.sources.map((source) => [source.kind, source.role]), [
    ["claude-project", "a previous session of the same chat"],
    ["codex-rollout", "the session the chat is on now"],
    ["paseo-timeline", "Paseo's timeline of the whole chat"]
  ]);
  // Both halves' messages, each proven by Paseo's row for the same message
  // and timed by the provider's own record.
  assert.deepEqual(facts.owner.typed.map((message) => [message.text, message.source, message.at]), [
    ["Build the importer.", "claude-project", ago(6 * DAY - 1_000)],
    ["Now add the third table.", "codex-rollout", ago(3 * DAY - 2_000)]
  ]);
  assert.equal(facts.agent.lastReal.text, "The third table is added. Blocked on: credentials for the fourth.");
  // The error that ended the first half is not where the chat stands.
  assert.equal(facts.agent.errorsAfter, null);
  assert.equal(facts.counts.messagesRead, 5);

  const list = await listOwnerVisibleStalls(snapshot, context);
  assert.deepEqual(list.stalls.map((entry) => [entry.handle, entry.providerSessionsInTheChat, entry.wish.from]), [[stallHandle(chat.key), 2, TYPED]]);
  assert.deepEqual(list.partOfAnotherChat, [
    { handle: stallHandle(deadHalf.key), title: "Importer", kind: "claude", state: "infra-blocked", relation: "a previous session of the same chat", pointsTo: stallHandle(chat.key), pointsToTitle: "Importer", pointsToKind: "paseo" },
    { handle: stallHandle(liveHalf.key), title: "Importer", kind: "codex", state: "idle-no-pr", relation: "the provider session the chat is on now", pointsTo: stallHandle(chat.key), pointsToTitle: "Importer", pointsToKind: "paseo" }
  ]);
  assert.deepEqual(list.leftOut, {});

  // Asked for the dead half, the reader answers with the whole chat.
  const bundle = await buildStallEvidence(deadHalf, context);
  assert.equal(bundle.handle, stallHandle(chat.key));
  assert.equal(bundle.session.supervisorState, "needs-human");
  assert.match(bundle.session.madeOf, /^2 provider sessions, read together as one conversation: claude \(a previous session of the same chat\); codex \(the one the chat is on now\)\.$/);
  assert.deepEqual(bundle.session.alsoListedByTheSupervisorAs.map((part) => part.state), ["infra-blocked", "idle-no-pr"]);
  assert.deepEqual(bundle.transcript.ownersWords.map((message) => [message.from, message.text]), [[TYPED, "Build the importer."], [TYPED, "Now add the third table."]]);
  // A half of the chat is never offered as a session related to it.
  assert.deepEqual(bundle.relatedSessions, { sessions: [], notShown: 0 });
  assert.deepEqual((await readSessionFacts(deadHalf, context)).partOf, { key: chat.key, role: "previous" });

  // Where Paseo's chat has no row of its own, the row of its latest provider
  // session stands for the whole chat, and the chat is still listed once.
  const without = { now: NOW, reader: context.reader, state: {}, snapshot: { threads: [deadHalf, { ...liveHalf, state: "done", watch: { group: "quiet" } }] } };
  const judgedByItsLatest = await listOwnerVisibleStalls(without.snapshot, without);
  assert.deepEqual([judgedByItsLatest.stalls, judgedByItsLatest.leftOut], [[], { "recorded as done and quiet": 1 }]);
  assert.deepEqual(judgedByItsLatest.partOfAnotherChat.map((part) => [part.handle, part.pointsTo, part.pointsToKind]), [[stallHandle(deadHalf.key), stallHandle(liveHalf.key), "codex"]]);
  const alone = { now: NOW, reader: context.reader, state: {}, snapshot: { threads: [deadHalf] } };
  const standsIn = await listOwnerVisibleStalls(alone.snapshot, alone);
  assert.deepEqual(standsIn.stalls.map((entry) => [entry.handle, entry.providerSessionsInTheChat]), [[stallHandle(deadHalf.key), 2]]);
  assert.deepEqual(standsIn.partOfAnotherChat, []);
});

test("a first message taken from a failover envelope is marked, and Paseo's row for the same message still proves it", async (t) => {
  const dir = tmp(t);
  // The chat's first half was never brought to this machine.
  writeCodexSession(dir, CODEX_HALF, [user(ago(3 * DAY - 2_000), ENVELOPE), agent(ago(3 * DAY - 60_000), "The third table is added.")], BY_PROGRAM);
  const paseoHome = writePaseoHome(dir, [{ id: "half", messages: [], record: { provider: "codex", persistence: { sessionId: CODEX_HALF }, previousSessions: [{ provider: "claude", sessionId: CLAUDE_HALF }] } }]);
  const row = paseoRow("half");
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot: { threads: [row] } });
  const first = bundle.transcript.firstMessage;
  assert.equal(first.text, "Now add the third table.");
  assert.equal(first.from, NOT_PROVEN);
  assert.ok(first.facts.takenFromAnEnvelope.charactersBeforeIt > 200);
  assert.match(first.why, /taken from the end of an envelope that quotes earlier turns/);
  assert.match(first.why, /opened by a program through Codex's app server/);
  // Its reply is the agent's last report, which the bundle shows once.
  assert.equal(first.agentReplyAfterIt.text, "[the agent's last real message: shown under agentLastRealMessage]");
  assert.equal(bundle.transcript.agentLastRealMessage.text, "The third table is added.");
  assert.match(bundle.session.madeOf, /claude \(a previous session of the same chat, transcript not on this machine\)/);
});

// ---------- the sessions the owner can see not moving ----------

test("the main list follows the owner's wish however it arrived, the second group holds what is not proven, and every other row is counted by reason", async (t) => {
  const dir = tmp(t);
  const asked = NOW - 3 * DAY;
  const replied = agent(ago(2 * DAY), "Blocked on: the owner's choice of copy.");
  const stalled = [user(iso(asked), "Fix the signup form."), replied];
  const codexRow = (name, messages, extra = {}, meta = {}) => ({ key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, name, messages, meta) }, ...extra });
  const relay = "[OpenAGI supervisor] Owner answer: use the short copy. Continue with that.";
  const chartered = "[OpenAGI supervisor] [Project Charter: Signup]\nGoal: A signup form that converts.\n\nwhy are you stopped?";
  const paseoHome = writePaseoHome(dir, [
    { id: "typed-in-paseo", messages: [typed(asked, "Fix the signup form."), replied] },
    { id: "sent-by-a-program", messages: [sentByProgram(iso(asked), "Fix the signup form."), replied] },
    { id: "typed-long-ago", messages: [typed(NOW - 20 * DAY, "Fix the signup form."), agent(ago(19 * DAY), "Done."), sentByProgram(iso(asked), "Status check: don't start new work."), replied] },
    { id: "started-by-an-agent", messages: [typed(asked, "Fix the signup form."), replied], record: { labels: { "paseo.parent-agent-id": "parent-1" } } },
    { id: "opened-by-the-supervisor", messages: [user(iso(asked), "Own the signup form rewrite and report back."), replied], record: { labels: { "openagi.created_by": "supervisor" } } }
  ]);
  const threads = [
    // The main list: the owner's wish is on record, typed or routed.
    paseoRow("typed-in-paseo", { state: "pr-not-ready", pr: { ref: "acme/app#7", state: "OPEN" } }),
    codexRow("typed-in-codex", stalled, { state: "needs-human" }),
    codexRow("relayed", [user(ago(9 * DAY), "Own the signup form."), agent(ago(8 * DAY), "Which copy?"), user(iso(asked), relay), replied], {}, BY_OPENAGI),
    codexRow("watch-only", stalled, { decision: { action: "none", reason: "watch-only chat: reports only" } }),
    codexRow("finished-notice", stalled, { state: "stopped" }),
    codexRow("error-lines", [...stalled, failed(ago(DAY), "API Error: 503 auth_unavailable"), failed(ago(2 * HOUR), "API Error: 503 auth_unavailable")]),
    codexRow("never-answered", [user(iso(asked), "Fix the signup form."), failed(iso(asked + 60_000), "API Error: 400 unknown provider for model x")], { lastAgentText: "API Error: 400 unknown provider for model x" }),

    // The second group: the only recent messages are not proven the owner's.
    paseoRow("sent-by-a-program"),
    paseoRow("typed-long-ago"),
    paseoRow("opened-by-the-supervisor"),
    codexRow("opened-by-a-program", stalled, {}, BY_PROGRAM),
    codexRow("behind-a-charter", [user(ago(9 * DAY), KEEP_ALIVE), agent(ago(8 * DAY), "Taken over."), user(iso(asked), chartered), replied], {}, BY_OPENAGI),
    // Words behind the Supervisor's bare label that are not one of its stock
    // messages: the owner's own words are passed on this way too.
    codexRow("passed-on-behind-the-label", [user(iso(asked), "[OpenAGI supervisor] go for your rec, and use the short copy on the signup form"), replied], {}, BY_OPENAGI),

    // Left out.
    codexRow("running", stalled, { state: "running" }),
    codexRow("agent-running", stalled, { agentStatus: "running" }),
    codexRow("done-and-quiet", stalled, { state: "done", watch: { group: "quiet" } }),
    codexRow("recovery", stalled, { title: "[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed] Fix the signup form." }),
    codexRow("recovery-by-its-first-message", [user(iso(asked), "[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed]\nFix the signup form."), replied], {}, BY_OPENAGI),
    codexRow("sub-agent", stalled, {}, { source: { subagent: { thread_spawn: { parent_thread_id: "p" } } } }),
    paseoRow("started-by-an-agent"),
    codexRow("supervisor-only", [user(iso(asked), "[OpenAGI supervisor] Automatic provider failover: continuing \"Signup form\" on codex."), agent(ago(2 * DAY), "Continuing.")], {}, BY_OPENAGI),
    codexRow("answered-automatically", [user(ago(9 * DAY), KEEP_ALIVE), agent(ago(8 * DAY), "Which copy?"), user(iso(asked), relay), replied], {}, BY_OPENAGI),
    // Known not to be the owner's: another agent's nudge by its own first
    // line, and the prompt an app sends an agent it restarted.
    codexRow("another-agents-nudge", [user(iso(asked), "Nudge from the release-audit session: please post your status on the signup form."), replied], {}, BY_PROGRAM),
    codexRow("restart-prompt", [user(iso(asked), "Resume working."), replied], {}, BY_PROGRAM),
    codexRow("wish-long-ago", [user(ago(20 * DAY), "Fix the signup form."), agent(ago(19 * DAY), "Done.")]),
    codexRow("agent-spoke-today", [user(iso(asked), "Fix the signup form."), agent(ago(2 * HOUR), "Still working on it.")]),
    codexRow("no-agent-text", [user(iso(asked), "Fix the signup form.")], { lastAgentText: "" }),
    { key: "codex:no-transcript", kind: "codex", title: "no-transcript", state: "idle-no-pr", lastAgentText: "text" },
    { key: "coding:chat_1", kind: "coding", title: "native chat", state: "idle-no-pr", lastAgentText: "text" }
  ];
  const state = {
    questions: [
      { id: "q1", threadKey: "codex:finished-notice", kind: "completed", status: "open" },
      { id: "q2", threadKey: "codex:typed-in-codex", kind: "agent-ask", status: "open" },
      { id: "q3", threadKey: "codex:typed-in-codex", kind: "completed", status: "resolved" }
    ],
    // The Supervisor's own record of a session it created.
    createdSessions: { "codex:opened-by-a-program": { createdAt: ago(4 * DAY), source: "owner-start-session" } }
  };
  // The automatic answer is in the action log, five minutes before its relay.
  const actionLog = [
    { id: "a0", kind: "decisions", playbook: "idle-report", threadKey: "codex:other", status: "done", at: ago(12 * DAY) },
    { id: "a1", kind: "nudge", playbook: "auto-slice:continue", threadKey: "codex:answered-automatically", status: "sent", at: iso(asked - 5 * 60_000) }
  ];
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state, actionLog };
  const list = await listOwnerVisibleStalls({ threads }, context);

  const named = (entries) => Object.fromEntries(entries.map((entry) => [entry.title, entry]));
  const main = named(list.stalls);
  assert.deepEqual(Object.keys(main).sort(), ["error-lines", "finished-notice", "never-answered", "relayed", "typed-in-codex", "typed-in-paseo", "watch-only"]);
  assert.deepEqual(
    { ...main["typed-in-codex"], key: undefined, transcriptBytes: undefined, wish: undefined },
    {
      handle: stallHandle("codex:typed-in-codex"), key: undefined, title: "typed-in-codex", state: "needs-human", kind: "codex", providerSessionsInTheChat: 1, hoursSinceTheWish: 72, wish: undefined,
      hoursSinceAgentReallySpoke: 48, agentClockReliable: true, endsOnProviderError: false, watchOnly: false, openCards: ["agent-ask"], onlyNoticeCardsOpen: false, pullRequest: null, transcriptBytes: undefined
    }
  );
  assert.equal(main["typed-in-codex"].wish.from, TYPED);
  assert.deepEqual([main["typed-in-paseo"].wish.from, main["typed-in-paseo"].wish.facts.paseoRow], [TYPED, "message-box"]);
  assert.deepEqual(main["typed-in-paseo"].pullRequest, { ref: "acme/app#7", state: "OPEN" });
  // The owner never typed in this session: the wish came through the Supervisor.
  assert.equal(main.relayed.wish.from, ROUTED);
  assert.match(main.relayed.wish.basis, /^Relayed by the Supervisor as the owner's answer; the action log shows no automatic answer/);
  assert.equal(main["watch-only"].watchOnly, true);
  assert.deepEqual([main["finished-notice"].openCards, main["finished-notice"].onlyNoticeCardsOpen], [["completed"], true]);
  // The silence is measured from the agent's last real message, not from
  // the error line written two hours ago.
  assert.deepEqual([main["error-lines"].endsOnProviderError, main["error-lines"].hoursSinceAgentReallySpoke], [true, 48]);
  assert.deepEqual([main["never-answered"].endsOnProviderError, main["never-answered"].hoursSinceAgentReallySpoke], [true, null]);

  const second = named(list.notProven);
  assert.deepEqual(Object.keys(second).sort(), ["behind-a-charter", "opened-by-a-program", "opened-by-the-supervisor", "passed-on-behind-the-label", "sent-by-a-program", "typed-long-ago"]);
  for (const entry of list.notProven) assert.equal(entry.wish.from, NOT_PROVEN, entry.title);
  assert.equal(second["sent-by-a-program"].wish.sender, UNKNOWN);
  assert.match(second["sent-by-a-program"].wish.why, /through Paseo's programming interface, not the message box/);
  // The owner's own typing is 20 days old; what arrived since is not proven.
  assert.equal(second["typed-long-ago"].hoursSinceTheWish, 72);
  assert.match(second["opened-by-the-supervisor"].wish.why, /The Supervisor opened this session\./);
  assert.match(second["opened-by-a-program"].wish.why, /The Supervisor opened this session\. The session was opened by a program through Codex's app server/);
  assert.equal(second["behind-a-charter"].wish.sender, OWNER_PATH);
  // Nothing says who wrote the words behind the label, and nothing here
  // says the owner did not.
  assert.equal(second["passed-on-behind-the-label"].wish.sender, LABEL_PATH);
  assert.match(second["passed-on-behind-the-label"].wish.why, /passes on the owner's own words this way; no record on this machine says which this is/);

  assert.deepEqual(list.leftOut, {
    running: 2,
    "recorded as done and quiet": 1,
    "a recovery thread the Supervisor started": 2,
    "a sub-agent": 2,
    "no message that could carry the owner's wish: only the Supervisor's own messages, other agents' messages and app inserts": 4,
    "the last message that could carry the owner's wish is more than 14 days old": 1,
    "the agent spoke within the last 24 hours": 1,
    "no agent text": 1,
    "no transcript could be read": 2
  });
  assert.deepEqual([list.complete, list.notReadYet, list.partOfAnotherChat, list.cost.rows], [true, 0, [], threads.length]);

  // An automatic answer stays labelled automatic in the bundle, and the
  // Supervisor's own brief stays the Supervisor's.
  const automatic = (await buildStallEvidence(threads.find((row) => row.title === "answered-automatically"), { ...context, snapshot: { threads } })).transcript;
  assert.deepEqual(automatic.supervisorMessagesNearTheEnd.map((message) => [message.from, message.sender]), [[NOT_PROVEN, SUPERVISOR], [NOT_PROVEN, AUTOMATIC]]);
  // Another agent's nudge is shown as that, in the recent stretch, and is
  // not counted among the messages that may be the owner's.
  const nudged = (await buildStallEvidence(threads.find((row) => row.title === "another-agents-nudge"), { ...context, snapshot: { threads } })).transcript;
  assert.deepEqual([nudged.unprovenUserSideMessagesInTheRead, nudged.clocks.lastUnprovenUserSideMessage.at], [0, null]);
  assert.equal(nudged.firstMessage.sender, "another session or agent");
  assert.match(automatic.supervisorMessagesNearTheEnd[1].why, /an automatic answer for this session at .* \(auto-slice:continue\); the owner did not give it/);
  assert.deepEqual([automatic.ownersWords, automatic.unprovenUserSideMessages], [[], []]);

  // A second pass re-reads nothing: every reading is still good for its
  // file's size and modification time and its timeline's length.
  assert.ok(list.cost.transcriptFilesRead >= 14, `the first pass read ${list.cost.transcriptFilesRead} files`);
  // The sub-agent's timeline is never opened: its record says what it is.
  assert.equal(list.cost.paseoTimelinesRead, 4);
  const warm = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual([warm.stalls, warm.notProven, warm.leftOut], [list.stalls, list.notProven, list.leftOut]);
  assert.deepEqual([warm.cost.transcriptFilesRead, warm.cost.paseoTimelinesRead, warm.cost.bytesRead], [0, 0, 0]);

  // The agent speaks again in one session: only that file is read again,
  // and the session leaves the list.
  fs.appendFileSync(threads[1].meta.file, `${codexLine(agent(ago(HOUR), "The copy is in. Done."))}\n`);
  const after = await listOwnerVisibleStalls({ threads }, context);
  assert.equal(after.cost.transcriptFilesRead, 1);
  assert.equal(after.stalls.some((entry) => entry.title === "typed-in-codex"), false);
  assert.equal(after.leftOut["the agent spoke within the last 24 hours"], 2);
});

test("the same words arriving in several sessions within 90 seconds is a fact on each of them, whichever is read first", async (t) => {
  const dir = tmp(t);
  const sentAt = NOW - 2 * DAY;
  const chat = (id, offset, words = "Please post where this stands today.") => ({
    id,
    messages: [typed(NOW - 20 * DAY, `Build feature ${id}.`), agent(ago(19 * DAY), "Built."), user(iso(sentAt + offset), words), agent(iso(sentAt + offset + 60_000), "Nothing left to resume.")]
  });
  const paseoHome = writePaseoHome(dir, [chat("one", 0), chat("two", 20_000), chat("three", 70_000), chat("late", 10 * 60_000), chat("other-words", 5_000, "Please summarise where this stands.")]);
  const threads = ["one", "two", "three", "late", "other-words"].map((id) => paseoRow(id));
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {} };
  const list = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual(list.stalls, []);
  const second = Object.fromEntries(list.notProven.map((entry) => [entry.title, entry.wish]));
  assert.deepEqual(Object.keys(second).sort(), ["late", "one", "other-words", "three", "two"]);
  for (const id of ["one", "two", "three"]) {
    assert.equal(second[id].facts.sameWordsInOtherSessionsWithin90Seconds, 2, id);
    assert.match(second[id].why, /The same words arrived in 2 other sessions within 90 seconds, as a broadcast or an automatic prompt does\./, id);
  }
  // Ten minutes later is not the same burst, and other words are not the same words.
  assert.equal(second.late.facts.sameWordsInOtherSessionsWithin90Seconds, undefined);
  assert.equal(second["other-words"].facts.sameWordsInOtherSessionsWithin90Seconds, undefined);
  // The bundle says it on the message.
  const bundle = await buildStallEvidence(threads[0], { ...context, snapshot: { threads } });
  assert.equal(bundle.transcript.unprovenUserSideMessages.at(-1).facts.sameWordsInOtherSessionsWithin90Seconds, 2);
  assert.equal(bundle.transcript.ownersWordsInTheRead, 1);
});

test("a message whose only time is the time of an import cannot place a session in either list, unless the message box id carries when it was typed", async (t) => {
  const dir = tmp(t);
  const importedAt = "2026-12-14T01:48:29.738Z";
  const typedAt = NOW - 6 * DAY;
  const paseoHome = writePaseoHome(dir, [
    { id: "imported", messages: [user(importedAt, "Fix the calendar sync."), agent(importedAt, "The sync is fixed.")] },
    { id: "imported-from-the-box", messages: [user(importedAt, "Fix the calendar sync.", { id: boxId(typedAt) }), agent(importedAt, "The sync is fixed.")] }
  ]);
  const threads = [paseoRow("imported"), paseoRow("imported-from-the-box")];
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot: { threads } };
  const list = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual(list.leftOut, { "the last message that could carry the owner's wish cannot be dated (its time is an import time)": 1 });
  assert.deepEqual(list.stalls.map((entry) => [entry.title, entry.hoursSinceTheWish, entry.agentClockReliable, entry.wish.facts.timeTakenFrom]), [["imported-from-the-box", 144, false, "the message box id"]]);

  const undated = await buildStallEvidence(threads[0], context);
  assert.match(undated.transcript.firstMessage.timeUnreliable, /imported, not when the message was written/);
  assert.deepEqual([undated.transcript.clocks.lastUnprovenUserSideMessage.reliable, undated.transcript.clocks.agentLastReallySpoke.reliable], [false, false]);
  assert.match(undated.transcript.clocks.agentLastReallySpoke.note, /The real time is this or earlier/);
  const dated = await buildStallEvidence(threads[1], context);
  assert.deepEqual(dated.transcript.clocks.ownerTypedHereProven, { at: iso(typedAt), reliable: true, hoursAgo: 144 });
});

test("a provider transcript's real times are used where Paseo's timeline holds only the time of an import", async (t) => {
  const dir = tmp(t);
  const importedAt = "2026-12-14T01:48:29.738Z";
  const sessionId = "11111111-2222-4333-8444-555555555555";
  writeClaudeSession(dir, sessionId, [user(ago(8 * DAY), "Fix the calendar sync."), agent(ago(8 * DAY - 60_000), "The sync is fixed and verified on staging.")]);
  const paseoHome = writePaseoHome(dir, [{
    id: "with-native",
    messages: [user(importedAt, "Fix the calendar sync.", { id: boxId(NOW - 8 * DAY - 500) }), agent(importedAt, "The sync is fixed and verified on staging.")],
    record: { persistence: { sessionId } }
  }]);
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot: { threads: [] } };
  const facts = await readSessionFacts(paseoRow("with-native"), context);
  // Paseo's row proves the message box; the provider's record gives the time.
  assert.deepEqual(facts.owner.typed.map((message) => [message.source, message.paseo, message.at, message.clock]), [["claude-project", "message-box", ago(8 * DAY), "transcript"]]);
  assert.deepEqual(facts.clocks.agentLastReallySpoke, { at: ago(8 * DAY - 60_000), reliable: true });
  assert.equal(facts.userSide.length, 1);
});

// ---------- the conversation a bundle shows ----------

test("a bundle quotes the owner's last messages with the agent's reply to each, and shows the agent's last report whole", async (t) => {
  const dir = tmp(t);
  const report = `REPORT-START ${"The third warehouse table still differs by a few rows. ".repeat(110)}REPORT-END Blocked on: the owner's choice of cutover night.`;
  assert.ok(report.length > 6_000);
  const messages = [user(ago(13 * DAY), "Move every nightly export job."), agent(ago(13 * DAY - 60_000), "Starting with the billing export.")];
  for (let index = 0; index < 70; index += 1) messages.push(agent(ago(12 * DAY - index * 60_000), `Checkpoint ${index}: verified one more table against the old job.`));
  messages.push(
    user(ago(5 * DAY), "Is the invoices table done?"),
    agent(ago(5 * DAY - 60_000), "Yes: invoices matched on the first run."),
    agent(ago(5 * DAY - 120_000), "I have also re-run it against last month's data."),
    user(ago(3 * DAY), "Anything left?"),
    agent(ago(3 * DAY - 60_000), report)
  );
  const row = { key: "codex:window", kind: "codex", title: "Warehouse export", state: "needs-human", meta: { file: writeCodex(dir, "window", messages) } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  assert.ok(JSON.stringify(bundle).length <= STALL_BUNDLE_CHARS, `the bundle is ${JSON.stringify(bundle).length} characters`);
  const shown = bundle.transcript;

  // The owner's last messages, each with what the agent said next and how
  // its turn closed.
  assert.deepEqual(shown.ownersWords.map((message) => [message.from, message.text, message.agentReplyAfterIt.text]), [
    [TYPED, "Move every nightly export job.", "Starting with the billing export."],
    [TYPED, "Is the invoices table done?", "Yes: invoices matched on the first run."],
    // The reply is the last report: pointed to, not repeated with a cut.
    [TYPED, "Anything left?", "[the agent's last real message: shown under agentLastRealMessage]"]
  ]);
  assert.equal(shown.ownersWords[1].agentLastMessageBeforeTheNextUserSideMessage.text, "I have also re-run it against last month's data.");
  assert.equal(shown.ownersWords[0].agentLastMessageBeforeTheNextUserSideMessage.text, "Checkpoint 69: verified one more table against the old job.");
  assert.equal(shown.ownersWordsInTheRead, 3);
  assert.equal(shown.firstMessage.text, "Move every nightly export job.");

  // The last report is whole: nothing is cut out of its middle.
  assert.equal(shown.agentLastRealMessage.text, report);
  assert.equal(shown.agentLastRealMessage.shownWhole, true);

  // The recent stretch does not print again what is quoted above it, and
  // counts what it leaves out against every message read.
  assert.equal(shown.messagesRead, messages.length);
  const stretch = shown.recent;
  assert.deepEqual(stretch.messages.at(-1), { from: "agent", at: ago(3 * DAY - 60_000), text: "[shown above under agentLastRealMessage]" });
  assert.deepEqual(stretch.messages.at(-2), { from: TYPED, at: ago(3 * DAY), text: "[shown above under ownersWords]" });
  assert.equal(stretch.messages.at(-3).text, "[shown above as the agent's reply to a quoted message]");
  assert.equal(stretch.messages.at(-4).text, "[shown above as the agent's reply to a quoted message]");
  assert.equal(stretch.messages.at(-7).text, "Checkpoint 68: verified one more table against the old job.");
  assert.ok(stretch.messages.length >= 10 && stretch.messages.length < messages.length);
  assert.equal(stretch.messages.length + stretch.olderMessagesNotShown, messages.length);
  assert.deepEqual([stretch.reachesTheStartOfTheConversation, stretch.olderMessagesNotShownIsAtLeast], [false, undefined]);
  // Every label is explained once, at the top.
  assert.deepEqual(Object.keys(bundle.whoWroteAMessage), [TYPED, ROUTED, NOT_PROVEN, "agent", "provider-error"]);
});

test("a last report too long for the bundle loses its start, never its middle or its end", async (t) => {
  const dir = tmp(t);
  const report = `REPORT-START ${"Table after table was checked against the old job and matched. ".repeat(600)}REPORT-END Blocked on: the owner's choice of cutover night.`;
  assert.ok(report.length > STALL_BUNDLE_CHARS);
  const messages = [user(ago(9 * DAY), `FIRST-REQUEST ${"Please move every nightly export job. ".repeat(300)}FIRST-REQUEST-END`)];
  for (let index = 0; index < 30; index += 1) messages.push(agent(ago(8 * DAY - index * 60_000), `Checkpoint ${index}: ${"verified one more table against the old job. ".repeat(20)}`));
  messages.push(user(ago(3 * DAY), "Anything left?"), agent(ago(3 * DAY - 60_000), report));
  const row = { key: "codex:long", kind: "codex", title: "Warehouse export", state: "needs-human", meta: { file: writeCodex(dir, "long", messages) } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  assert.ok(JSON.stringify(bundle).length <= STALL_BUNDLE_CHARS, `the bundle is ${JSON.stringify(bundle).length} characters`);
  const last = bundle.transcript.agentLastRealMessage;
  assert.equal(last.shownWhole, false);
  assert.match(last.text, /^\[… the first [\d,]+ characters of this message are not shown …\]\n/);
  assert.match(last.text, /REPORT-END Blocked on: the owner's choice of cutover night\.$/);
  // What is kept is one unbroken end of the report.
  const kept = last.text.slice(last.text.indexOf("\n") + 1);
  assert.ok(kept.length > 12_000, `${kept.length} characters of the report are kept`);
  assert.ok(report.endsWith(kept));
  assert.equal(last.text.includes("characters left out here"), false);
  // Older material gave way first: a long request is cut in its middle with
  // a visible mark, and the recent stretch is left out and counted.
  assert.match(bundle.transcript.firstMessage.text, /^FIRST-REQUEST [\s\S]*characters left out here[\s\S]*FIRST-REQUEST-END$/);
  assert.deepEqual([bundle.transcript.recent.messages, bundle.transcript.recent.olderMessagesNotShown], [[], messages.length]);
});

// A goal check as the Supervisor sends one: what it still wants done stands
// in the middle, between the goal and the standing instructions.
const goalCheck = (before, after) => `[OpenAGI supervisor] Goal completion check for "Move every nightly export job to the new warehouse and keep the old job running until the tables match.": The previous sub-step finished, but in-scope milestones are still open. ${"The goal is tracked until every milestone is closed. ".repeat(before)}Remaining open milestones: MIDDLE-FACT the cutover of the invoices table is the one step left. ${"Keep progressing every safe in-scope step until the full goal is done. ".repeat(after)}If a genuine owner step blocks progress, say so.`;

// A message of the Supervisor's as a bundle holds it: its label is kept
// beside the text, not in it.
const unlabelled = (text) => text.replace("[OpenAGI supervisor] ", "");

test("a bundle short of room keeps the recent conversation: the Supervisor's repeated messages give way before it, and room a step leaves over goes back to it", async (t) => {
  const dir = tmp(t);
  const long = (label, words) => `${label} ${"word ".repeat(words)}${label}-END`;
  const messages = [];
  for (let index = 0; index < 3; index += 1) messages.push(user(ago(10 * DAY - index * HOUR), long(`REQUEST-${index}`, 400)), agent(ago(10 * DAY - index * HOUR - 60_000), long(`REPLY-${index}`, 400)));
  for (let index = 0; index < 40; index += 1) messages.push(agent(ago(9 * DAY - index * 60_000), `Checkpoint ${index}: ${"verified one more table against the old job. ".repeat(4)}`));
  // Six messages of the Supervisor's own near the end: three long
  // keep-alives, a goal check, and two short keep-alives.
  for (let index = 0; index < 3; index += 1) messages.push(user(ago(8 * DAY - index * HOUR), `${KEEP_ALIVE} ${"Continue with the next safe step. ".repeat(30)}`));
  const check = goalCheck(2, 1);
  assert.ok(check.length > 500 && check.length < 600, `the goal check is ${check.length} characters`);
  messages.push(user(ago(8 * DAY - 3 * HOUR), check), user(ago(8 * DAY - 4 * HOUR), KEEP_ALIVE), user(ago(8 * DAY - 5 * HOUR), KEEP_ALIVE));
  messages.push(agent(ago(7 * DAY), long("LAST-REPORT", 1_000)));
  const row = { key: "codex:crowded", kind: "codex", title: "Warehouse export", state: "needs-human", meta: { file: writeCodex(dir, "crowded", messages) } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  const size = JSON.stringify(bundle).length;
  assert.ok(size <= STALL_BUNDLE_CHARS, `the bundle is ${size} characters`);
  const shown = bundle.transcript;
  // What says most about the session is all there: the owner's three
  // requests, and the agent's last report whole.
  assert.equal(shown.ownersWords.length, 3);
  assert.equal(shown.agentLastRealMessage.shownWhole, true);
  // The Supervisor's six messages give way first: the last three are
  // shown, short, and the goal check loses its middle there.
  assert.equal(shown.supervisorMessagesInTheRead, 6);
  assert.equal(shown.supervisorMessagesNearTheEnd.length, 3);
  const [checkAbove, ...keepAlivesAbove] = shown.supervisorMessagesNearTheEnd.map((message) => message.text);
  assert.match(checkAbove, /characters left out here/);
  assert.equal(checkAbove.includes("MIDDLE-FACT"), false);
  assert.deepEqual(keepAlivesAbove, [unlabelled(KEEP_ALIVE), unlabelled(KEEP_ALIVE)]);
  // The recent conversation is still there, and counted against the whole.
  const recent = shown.recent;
  assert.ok(recent.messages.length >= 5, `${recent.messages.length} recent messages are shown`);
  assert.equal(recent.messages.length + recent.olderMessagesNotShown, messages.length);
  assert.deepEqual(recent.messages.at(-1), { from: "agent", at: ago(7 * DAY), text: "[shown above under agentLastRealMessage]" });
  // A keep-alive whose copy above is whole is not printed a second time.
  assert.deepEqual(recent.messages.slice(-3, -1).map((message) => message.text), Array(2).fill("[shown above under supervisorMessagesNearTheEnd]"));
  // The goal check's copy above is cut, so it is printed here, with the
  // milestone only its middle names.
  assert.equal(recent.messages.at(-4).text, unlabelled(check));
  // The room the fitting step left over was spent on the recent messages.
  assert.ok(STALL_BUNDLE_CHARS - size < 1_500, `${STALL_BUNDLE_CHARS - size} characters of the bound are unused`);
});

test("a Supervisor message is pointed to from the recent conversation only where its copy above is whole: a cut copy would leave its middle nowhere", async (t) => {
  const dir = tmp(t);
  // Long enough that its copy in the Supervisor's own list is cut even in a
  // bundle with room to spare.
  const check = goalCheck(5, 10);
  assert.ok(check.length > 1_000 && check.length < 2_000, `the goal check is ${check.length} characters`);
  const messages = [
    user(ago(6 * DAY), "Move every nightly export job to the new warehouse."),
    agent(ago(6 * DAY - 60_000), "Started: three of four tables are moved."),
    user(ago(5 * DAY), check),
    agent(ago(5 * DAY - 60_000), "Working on it."),
    user(ago(4 * DAY), KEEP_ALIVE),
    agent(ago(4 * DAY - 60_000), "Nothing has changed since my last message.")
  ];
  const row = { key: "codex:small", kind: "codex", title: "Warehouse export", state: "needs-human", meta: { file: writeCodex(dir, "small", messages) } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  assert.ok(JSON.stringify(bundle).length < STALL_BUNDLE_CHARS / 2, "the bundle has room to spare");
  const above = bundle.transcript.supervisorMessagesNearTheEnd.map((message) => message.text);
  assert.equal(above.length, 2);
  assert.match(above[0], /characters left out here/);
  assert.equal(above[0].includes("MIDDLE-FACT"), false);
  assert.equal(above[1], unlabelled(KEEP_ALIVE));
  const recent = bundle.transcript.recent.messages.map((message) => message.text);
  // The goal check is printed whole in the recent conversation; the
  // keep-alive, whole above, is a pointer.
  assert.equal(recent[2], unlabelled(check));
  assert.equal(recent[4], "[shown above under supervisorMessagesNearTheEnd]");
});

test("a bundle says when the search for the owner's messages stopped at the read budget, which is not the same as finding none", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "deep.jsonl");
  const lines = [JSON.stringify({ timestamp: ago(30 * DAY), type: "session_meta", payload: { id: "s", cwd: "/work/app", originator: "codex-tui", source: "cli" } })];
  lines.push(codexLine(user(ago(6 * DAY), "Fix the flaky upload test.")));
  for (let index = 0; index < 12; index += 1) lines.push(codexToolOutput(512 * 1024));
  lines.push(codexLine(agent(ago(4 * DAY), "Blocked on: a runner with network access.")));
  fs.writeFileSync(file, lines.join("\n") + "\n");
  const row = { key: "codex:deep", kind: "codex", title: "Upload test", state: "needs-human", lastAgentText: "text", meta: { file } };
  const none = { key: "codex:none", kind: "codex", title: "No request", state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, "none", [agent(ago(4 * DAY), "Nightly report: nothing changed.")]) } };
  const threads = [row, none];

  // With the whole file read, the request is found.
  const whole = { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads } };
  assert.deepEqual((await listOwnerVisibleStalls({ threads }, whole)).stalls.map((entry) => entry.title), ["Upload test"]);

  // With two megabytes to spend, the read stops before it.
  const tight = { now: NOW, reader: readerFor(t, dir, { budget: { maxBytes: 2 * MIB } }), state: {}, snapshot: { threads } };
  const list = await listOwnerVisibleStalls({ threads }, tight);
  assert.deepEqual([list.stalls, list.notProven], [[], []]);
  assert.deepEqual(list.leftOut, {
    "the owner's messages were not found within the read budget: unknown, not absent": 1,
    "no message that could carry the owner's wish: only the Supervisor's own messages, other agents' messages and app inserts": 1
  });
  const bundle = await buildStallEvidence(row, tight);
  assert.match(bundle.transcript.searchStoppedEarly, /^The read stopped at the byte budget in the session the chat is on now\. Older messages were not read/);
  assert.equal(bundle.transcript.ownersWordsNote, "None was found within the read budget. That is unknown, not absent.");
  assert.equal(bundle.transcript.recent.olderMessagesNotShownIsAtLeast, true);
  assert.equal(bundle.transcript.clocks.ownerWordsLastArrived.note, "None in the part of the conversation that was read.");
  // The head of the file is always read, so the first message is still there.
  assert.equal(bundle.transcript.firstMessage.text, "Fix the flaky upload test.");
  const absent = await buildStallEvidence(none, tight);
  assert.equal(absent.transcript.ownersWordsNote, "No message in this conversation is proven to be the owner's or was routed in as the owner's words.");
  assert.equal(absent.transcript.firstMessageNote, "The conversation holds no user-side message that could carry a request.");
  assert.equal(absent.transcript.searchStoppedEarly, undefined);
});

// ---------- the secret gate ----------

test("every string in a bundle goes through the product's secret redaction and then the stricter gate, and the bundle counts what the gate replaced", async (t) => {
  const dir = tmp(t);
  const openAiKey = `sk-proj-${"a1B2c3D4".repeat(5)}`;
  const githubToken = `ghp_${"Zz9Yy8Xx7W".repeat(3)}`;
  const slackToken = `xoxb-${"1234567890-".repeat(3)}abcdef`;
  // A key with a prefix the shared redaction does not know, pasted in a sentence.
  const pasted = `zq-live-${"q7Lk29mXp4Rt81zB6nW3ydH5sjK0uaV8".repeat(2).slice(0, 38)}`;
  const sessionId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const key = `codex:${sessionId}`;
  const file = writeCodex(dir, "secrets", [
    user(ago(3 * DAY), `Use this for the deploy: OPENAI_API_KEY=${openAiKey} and for the mailer use this key: ${pasted}`),
    agent(ago(3 * DAY - 60_000), `I pushed with ${githubToken} and stored ${pasted} for the mailer. Log: /tmp/codex/${sessionId}/deploy.log. Blocked on: a second approver.`),
    failed(ago(2 * DAY), `API Error: 401 Authorization: Bearer ${"t0k3nT0K3N".repeat(3)} was rejected`)
  ]);
  const row = { key, kind: "codex", title: `Deploy with ${slackToken}`, state: "stopped", reason: `last error mentioned ${githubToken}`, meta: { file }, error: { kind: "auth", text: `Bearer ${"t0k3nT0K3N".repeat(3)}` } };
  const state = { questions: [{ id: "q1", threadKey: key, kind: "agent-ask", title: `Approve ${githubToken}?`, status: "resolved", answer: `use ${openAiKey}`, createdAt: ago(2 * DAY) }] };
  const actionLog = [{ id: "a1", playbook: "unblock-snag", threadKey: key, status: "blocked", detail: `refused: ${slackToken}`, at: ago(DAY) }];
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state, actionLog, snapshot: { threads: [row] } });
  const text = JSON.stringify(bundle);
  for (const secret of [openAiKey, githubToken, slackToken, "t0k3nT0K3N", pasted, pasted.slice(8, 28)]) assert.equal(text.includes(secret), false, `the bundle still holds ${secret.slice(0, 8)}…`);
  assert.match(bundle.transcript.ownersWords[0].text, /OPENAI_API_KEY=\[redacted\]/);
  assert.ok(bundle.transcript.ownersWords[0].text.endsWith(`use this key: ${SECRET_GATE_MARK}`));
  assert.match(bundle.transcript.agentLastRealMessage.text, /I pushed with \[redacted\] and stored \[REDACTED: looks like a secret\] for the mailer\./);
  assert.match(bundle.session.title, /Deploy with \[redacted\]/);
  assert.match(bundle.supervisorAlreadyTried.cards[0].ended, /answered: use \[redacted\]/);
  assert.match(bundle.supervisorAlreadyTried.messages[0].whyNotDelivered[0].reason, /refused: \[redacted\]/);
  // The pasted key stood in the owner's message and in the agent's report,
  // which the bundle shows once each.
  assert.equal(bundle.safety.secretsReplacedByTheGate, text.split(SECRET_GATE_MARK).length - 1);
  assert.ok(bundle.safety.secretsReplacedByTheGate >= 2);
  // The session's own id inside a quoted line is replaced by its handle.
  assert.equal(text.includes(sessionId), false);
  assert.match(bundle.transcript.agentLastRealMessage.text, new RegExp(`Log: /tmp/codex/${stallHandle(key)}/deploy\\.log`));
  assert.ok(bundle.safety.ownIdsReplacedByTheHandle >= 1);
  assert.match(bundle.handle, /^S-[0-9a-f]{8}$/);
});

test("a key that sits where a long message is cut is redacted whole, not left as a piece", async (t) => {
  const dir = tmp(t);
  const key = `sk-proj-${"a1B2c3D4".repeat(5)}`;
  // A request this long is shown with its middle left out; the key sits
  // across the place where the cut falls.
  const request = `${"Check the export again today. ".repeat(100).slice(0, 2_389)} ${key} ${"Nothing else changed since. ".repeat(120)}`;
  const report = `${"The export ran clean. ".repeat(1_200)}Blocked on: nothing.`;
  const row = { key: "codex:cut-key", kind: "codex", title: "Export report", state: "idle-no-pr", meta: { file: writeCodex(dir, "cut-key", [user(ago(3 * DAY), request), agent(ago(2 * DAY), report)]) } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  assert.match(bundle.transcript.ownersWords[0].text, /characters left out here/);
  assert.equal(JSON.stringify(bundle).includes("sk-proj"), false);
  assert.equal(JSON.stringify(bundle).includes("a1B2c3D4"), false);
});

// ---------- pull requests ----------

test("a bundle's pull request names each field for what it holds and carries the author, the dates on record and where the reference came from", async (t) => {
  const dir = tmp(t);
  const file = writeCodex(dir, "pr", [
    user(ago(4 * DAY), "Get the export pull request merged. It builds on #41, and acme/tools#9 has the script."),
    agent(ago(3 * DAY), "Blocked on: an approving review. See also https://github.com/acme/app/pull/40 and PR 77, and #12 in the tracker.")
  ]);
  const pr = { ref: "acme/app#42", title: "Move the billing export", state: "OPEN", isDraft: false, head: "9f3c2ab", ci: { state: "FAILURE", failing: [{ name: "unit" }, "lint"], pending: [] }, mergeState: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", changedFiles: 3, files: ["src/export.js"] };
  const row = { key: "codex:pr", kind: "codex", title: "Billing export", repo: "acme/app", state: "pr-not-ready", pr, meta: { file } };
  const other = { key: "codex:other", kind: "codex", title: "Tools", state: "done", pr: { ref: "acme/tools#9", title: "Export script", state: "OPEN", isDraft: true } };
  const state = {
    lastPrReads: {
      "acme/app#42": { ref: "acme/app#42", state: "OPEN", mergeState: "BLOCKED", mergeable: "MERGEABLE", headOid: "9f3c2ab4d5e6f708192a3b4c5d6e7f8091a2b3c4", baseRef: "main", author: "owner-account", authoredByViewer: true, readAt: ago(40 * 60_000) },
      "acme/app#41": { ref: "acme/app#41", title: "Export groundwork", state: "MERGED", mergedAt: ago(6 * DAY), readAt: ago(5 * DAY) },
      "other/repo#77": { ref: "other/repo#77", title: "Unrelated", state: "OPEN", readAt: ago(DAY) }
    },
    terminalPrs: { "acme/app#40": { state: "CLOSED", closedAt: ago(7 * DAY), verifiedAt: ago(7 * DAY - HOUR) } }
  };
  const snapshot = { at: ago(90 * 60_000), threads: [row, other] };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state, snapshot });

  const shown = bundle.pullRequest;
  assert.deepEqual(
    { ...shown, referenceFrom: undefined, authorNote: undefined },
    {
      ref: "acme/app#42", title: "Move the billing export", referenceFrom: undefined, state: "OPEN", draft: false,
      author: "owner-account", openedFromTheAccountTheSupervisorUses: true, authorNote: undefined, baseBranch: "main",
      // Neither the read nor the row holds the branch it was opened from, so
      // nothing ties it to this session's own work.
      headBranch: "not in the Supervisor's record", openedFromThisSessionsBranch: null, headCommit: "9f3c2ab", changedFiles: 3, files: ["src/export.js"],
      checks: "FAILURE", failingChecks: ["unit", "lint"],
      // GitHub's merge state and its conflict flag are two things: this one
      // is blocked, and its branch does not conflict.
      mergeState: "BLOCKED", conflictsWithBase: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", mergedAt: null, closedAt: null,
      readAt: ago(40 * 60_000), readFrom: "the Supervisor's last stored read, a session's row", mayHaveChangedSinceRead: true
    }
  );
  assert.match(shown.referenceFrom, /The Supervisor attached it to this session/);
  assert.match(shown.authorNote, /GitHub does not count an approving review from a pull request's own author/);

  // The pull requests the conversation names, as far as the Supervisor's
  // own stored reads know them. No call to GitHub is made for this.
  const named = bundle.pullRequestsNamedInTheConversation;
  // The ones the agent's last report names come first.
  assert.deepEqual(named.onRecord.map((entry) => [entry.named, entry.ref, entry.state, entry.mergedAt ?? entry.closedAt ?? null, entry.recordedIn]), [
    ["acme/app#40", "acme/app#40", "CLOSED", ago(7 * DAY), "its record of merged and closed pull requests"],
    ["acme/tools#9", "acme/tools#9", "OPEN", null, "a session's row"],
    ["#41", "acme/app#41", "MERGED", ago(6 * DAY), "the Supervisor's last stored read"]
  ]);
  assert.match(named.onRecord[2].matchedBy, /its number, in this session's own repository/);
  // A bare number is a pull request of the session's own repository. The
  // same number in another repository is other work: "PR 77" is named and
  // not on record, and other/repo#77 is not offered in its place.
  assert.deepEqual([named.moreOnRecordNotShown, named.notOnRecord], [0, ["#77"]]);
  // Only a session with no repository on record is given the pull requests
  // on record with that number, and told how weak the match is.
  const noRepo = { ...row, key: "codex:no-repo", repo: null, pr: null };
  const byNumber = (await buildStallEvidence(noRepo, { now: NOW, reader: readerFor(t, dir), state, snapshot: { at: snapshot.at, threads: [noRepo, other] } })).pullRequestsNamedInTheConversation;
  const weak = byNumber.onRecord.find((entry) => entry.named === "#77");
  assert.equal(weak.ref, "other/repo#77");
  assert.match(weak.matchedBy, /its number alone: the conversation did not name the repository, and this session has none on record/);

  // Without an author on record the bundle says so, and a merged pull
  // request shows its date from whichever record has one.
  const merged = { key: "codex:merged", kind: "codex", title: "Groundwork", repo: "acme/app", state: "done", pr: { ref: "acme/app#41", state: "MERGED", mergeState: "UNKNOWN" }, meta: { file } };
  const settled = (await buildStallEvidence(merged, { now: NOW, reader: readerFor(t, dir), state, snapshot: { at: snapshot.at, threads: [merged] } })).pullRequest;
  assert.deepEqual([settled.author, settled.openedFromTheAccountTheSupervisorUses, settled.baseBranch, settled.conflictsWithBase], ["not in the Supervisor's record", undefined, "not in the Supervisor's record", "not in the Supervisor's record"]);
  assert.deepEqual([settled.state, settled.mergedAt, settled.mayHaveChangedSinceRead], ["MERGED", ago(6 * DAY), undefined]);
});

test("a pull request is tied to a session only when it was opened from the session's working branch in the session's own repository: a branch of the same name in another repository ties nothing, and neither does a trunk's name", async (t) => {
  const dir = tmp(t);
  const file = writeCodex(dir, "branch", [user(ago(4 * DAY), "Get the export merged."), agent(ago(3 * DAY), "Blocked on: an approving review.")]);
  const tied = async (session, headRef = "fix/export") => {
    const state = { lastPrReads: { "acme/app#42": { ref: "acme/app#42", state: "MERGED", headRef, mergedAt: ago(DAY), readAt: ago(HOUR) } } };
    const row = { key: "codex:branch", kind: "codex", title: "Export", state: "idle-no-pr", pr: { ref: "acme/app#42", state: "MERGED" }, meta: { file }, ...session };
    return (await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state, snapshot: { threads: [row] } })).pullRequest.openedFromThisSessionsBranch;
  };
  assert.equal(await tied({ repo: "acme/app", branch: "fix/export" }), true);
  assert.equal(await tied({ repo: "Acme/App", branch: "fix/export" }), true, "a repository's name is the same in any letter case");
  // A branch of the same name in another repository is other work.
  assert.equal(await tied({ repo: "acme/tools", branch: "fix/export" }), false);
  assert.equal(await tied({ repo: "acme/app", branch: "fix/other" }), false);
  // With no repository on record for the session, a matching branch name
  // proves nothing either way; a different one still shows it is other work.
  assert.equal(await tied({ repo: null, branch: "fix/export" }), null);
  assert.equal(await tied({ repo: null, branch: "fix/other" }), false);
  assert.equal(await tied({ repo: "acme/app", branch: null }), null);
  // Every repository has a main, and a session sits on it before it
  // branches: a pull request whose head is a trunk (one from a fork, one
  // for a release) is tied to no session by that name, even in the same
  // repository, which for some sessions is taken from the pull request.
  for (const trunk of ["main", "master", "develop", "staging", "dev", "production", "trunk", "release", "Main", "MASTER"]) assert.equal(await tied({ repo: "acme/app", branch: trunk }, trunk), null, trunk);
  assert.equal(await tied({ repo: "acme/tools", branch: "main" }, "main"), false);
  assert.equal(await tied({ repo: "acme/app", branch: "fix/export" }, "main"), false);
});

// ---------- reach ----------

test("a usage limit recorded on one session is carried to every session on the same Codex account", async (t) => {
  const dir = tmp(t);
  const account = { model_provider: "openai", creator_account_id: "acct-11112222-3333" };
  const stalled = [user(ago(3 * DAY), "Fix the signup form."), agent(ago(2 * DAY), "Blocked on: the usage limit.")];
  const codexRow = (name, meta, extra = {}) => ({ key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", meta: { file: writeCodex(dir, name, stalled, meta) }, ...extra });
  const resetAt = iso(NOW + 30 * HOUR);
  const limited = codexRow("hit-the-limit", account, { state: "infra-blocked", error: { kind: "usage-limit", text: "You've hit your usage limit.", resetAt } });
  const alsoLimited = codexRow("also-hit-it", account, { error: { kind: "usage-limit", text: "You've hit your usage limit.", resetAt: iso(NOW + 20 * HOUR) } });
  const sameAccount = codexRow("same-account", account);
  const otherProvider = codexRow("other-provider", { ...account, model_provider: "codex-lb" });
  const otherAccount = codexRow("other-account", { model_provider: "openai", creator_account_id: "acct-99998888-7777" });
  const expired = codexRow("limit-lifted", { model_provider: "openai", creator_account_id: "acct-99998888-7777" }, { error: { kind: "usage-limit", resetAt: ago(HOUR) } });
  const threads = [limited, alsoLimited, sameAccount, otherProvider, otherAccount, expired];
  const context = { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads } };

  const reach = (await buildStallEvidence(sameAccount, context)).reach;
  assert.equal(reach.error, null);
  assert.equal(reach.codexAccount.modelProvider, "openai");
  // The latest reset on record for the account, and where it was recorded.
  assert.equal(reach.codexAccount.usageLimitUntil, resetAt);
  assert.equal(reach.codexAccount.usageLimitRecordedOn, "2 sessions on this account, none of them this one");
  assert.match(reach.codexAccount.usageLimitNote, /A usage limit belongs to the account, not to the session that hit it/);
  // The account is named by a handle, never by its id.
  assert.match(reach.codexAccount.account, /^A-[0-9a-f]{6}$/);
  assert.equal(JSON.stringify(reach).includes("acct-11112222"), false);

  const own = (await buildStallEvidence(limited, context)).reach;
  assert.deepEqual([own.error.usageLimitResetsAt, own.codexAccount.usageLimitUntil, own.codexAccount.usageLimitRecordedOn], [resetAt, resetAt, "2 sessions on this account"]);
  assert.equal(own.codexAccount.account, reach.codexAccount.account);
  // Another provider or another account is not under this limit, and a
  // limit whose reset time has passed is no limit.
  for (const row of [otherProvider, otherAccount]) {
    const other = (await buildStallEvidence(row, context)).reach.codexAccount;
    assert.equal(other.usageLimitUntil, undefined, row.title);
    assert.notEqual(other.account, reach.codexAccount.account, row.title);
  }
});

const closedChat = "Paseo chat is active, closed, or unavailable";

test("a bundle carries what the Supervisor already tried for the chat and how the chat can be reached", async (t) => {
  const dir = tmp(t);
  const workingFolder = path.join(dir, "checkout");
  fs.mkdirSync(workingFolder);
  const paseoHome = writePaseoHome(dir, [{
    id: "closed-chat",
    messages: [typed(NOW - 4 * DAY, "Get the export pull request merged."), agent(ago(3 * DAY), "Blocked on: an approving review from the owner.")],
    record: { provider: "codex", cwd: workingFolder, lastStatus: "closed", createdAt: ago(10 * DAY) }
  }]);
  const key = paseoKey("closed-chat");
  const row = {
    key, kind: "paseo", title: "Billing export", repo: "acme/app", branch: "export", state: "infra-blocked", reason: "usage limit", route: "paseo-send", provider: "codex", model: "gpt-test",
    paseoClosed: true, decision: { action: "wait", reason: "watch-only chat: the owner asked not to be interrupted" }, error: { kind: "usage-limit", text: "You've hit your usage limit.", resetAt: iso(NOW + 5 * HOUR) }
  };
  const state = {
    questions: [
      { id: "q1", threadKey: key, kind: "agent-ask", title: "Approve the export pull request?", status: "expired", expiredAt: ago(2 * DAY), createdAt: ago(3 * DAY) },
      { id: "q2", threadKeys: [key], kind: "ready", title: "acme/app #42 ready. Needs approve.", status: "resolved", answer: "not yet", createdAt: ago(2 * DAY) },
      { id: "q3", threadKey: key, kind: "session-error", title: "Billing export hit a usage limit", status: "open", createdAt: ago(DAY) },
      { id: "q4", threadKey: "codex:unrelated", kind: "agent-ask", title: "Not this session's card", status: "open", createdAt: ago(DAY) }
    ],
    ledger: { [key]: { attemptsWithoutProgress: 4, lastNudgeAt: ago(DAY), nudges: [{ at: ago(2 * DAY), playbook: "merge-ready", status: "sent" }, { at: ago(DAY), playbook: "merge-ready", status: "sent" }], undelivered: { count: 3, since: ago(2 * DAY), lastAt: ago(DAY), reason: closedChat } } },
    consideredAsks: { [key]: { at: ago(3 * DAY), closedAt: NOW - 2 * DAY, outcome: "expired", reason: null } },
    unavailableModelRoutes: { "srv_test:codex/gpt-test": { serverId: "srv_test", provider: "codex", model: "gpt-test", at: ago(HOUR), until: iso(NOW + 2 * HOUR), reason: "usage limit" } },
    // Held in state and in the log both: counted once.
    actions: [{ id: "a3", playbook: "context-request", threadKey: key, status: "blocked", route: "paseo-send", detail: closedChat, at: ago(20 * HOUR) }]
  };
  const actionLog = [
    { id: "a1", playbook: "context-request", threadKey: key, status: "sent", route: "paseo-send", at: ago(3 * DAY) },
    { id: "a2", playbook: "context-request", threadKey: key, status: "blocked", route: "paseo-send", detail: closedChat, at: ago(30 * HOUR) },
    { id: "a3", playbook: "context-request", threadKey: key, status: "blocked", route: "paseo-send", detail: closedChat, at: ago(20 * HOUR) },
    { id: "a4", kind: "decisions", playbook: "merge-ready", threadKey: key, status: "done", verdict: "wait", reason: "the agent is waiting on a review", at: ago(10 * HOUR) },
    { id: "a5", playbook: "context-request", threadKey: "codex:unrelated", status: "sent", at: ago(DAY) },
    // Recorded after the moment the evidence is taken for.
    { id: "a6", playbook: "context-request", threadKey: key, status: "sent", at: iso(NOW + HOUR) }
  ];
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir, { paseoHome }), state, actionLog, snapshot: { at: ago(90 * 60_000), threads: [row] } });

  const tried = bundle.supervisorAlreadyTried;
  assert.deepEqual(tried.messages, [{
    type: "context-request", attempts: 3, delivered: 1, notDelivered: 2, firstAt: ago(3 * DAY), lastAt: ago(20 * HOUR),
    whyNotDelivered: [{ reason: `blocked: ${closedChat}`, times: 2 }], otherReasonsNotShown: 0
  }]);
  assert.deepEqual(tried.judgments, [{ type: "merge-ready", kind: "decisions", times: 1, verdicts: { wait: 1 }, lastAt: ago(10 * HOUR), lastReason: "the agent is waiting on a review" }]);
  assert.deepEqual(tried.cards.map((card) => [card.kind, card.ended]), [
    ["agent-ask", `expired with no answer at ${ago(2 * DAY)}`],
    ["ready", "answered: not yet"],
    ["session-error", "still open"]
  ]);
  assert.deepEqual(tried.ledger, {
    attemptsWithoutProgress: 4, lastMessageAt: ago(DAY), messages: [{ type: "merge-ready (sent)", times: 2, lastAt: ago(DAY) }],
    undelivered: { times: 3, since: ago(2 * DAY), lastAt: ago(DAY), reason: closedChat }
  });
  assert.deepEqual(tried.closedAsk, { closedAt: ago(2 * DAY), outcome: "expired", reason: null });
  assert.equal(tried.actionLogStartsAt, ago(3 * DAY));

  const reach = bundle.reach;
  assert.equal(reach.route, "paseo-send");
  assert.equal(reach.paseoChatClosed, true);
  assert.match(reach.paseoClosedNote, /a message the owner sends reopens it/);
  assert.deepEqual({ ...reach.workingFolder, checkedAt: undefined }, { path: workingFolder, exists: true, checkedAt: undefined });
  assert.equal(reach.watchOnly, true);
  assert.equal(reach.error.usageLimitResetsAt, iso(NOW + 5 * HOUR));
  assert.deepEqual(reach.model, { provider: "codex", model: "gpt-test", listedUnavailable: true, unavailableUntil: iso(NOW + 2 * HOUR), unavailableReason: "usage limit" });
  assert.deepEqual([bundle.session.supervisorState, bundle.session.chatCreated, bundle.session.openedBy], ["infra-blocked", ago(10 * DAY), "Paseo; its record does not say on whose instruction"]);
  assert.equal(JSON.stringify(bundle).includes(key), false);
});

test("a bundle stays within its bound when the Supervisor's record of a session is very long", async (t) => {
  const dir = tmp(t);
  const key = "codex:noisy";
  const file = writeCodex(dir, "noisy", [user(ago(4 * DAY), "Fix the flaky upload test."), agent(ago(4 * DAY - 60_000), `Blocked on: a runner with network access. ${"More detail. ".repeat(900)}`)]);
  const actionLog = [];
  for (let type = 0; type < 30; type += 1) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      actionLog.push({ id: `a-${type}-${attempt}`, playbook: `playbook-${type}`, threadKey: key, status: "blocked", detail: `reason ${attempt} for playbook ${type}: ${"the chat was closed. ".repeat(30)}`, at: ago(DAY + type * HOUR + attempt * 60_000) });
      actionLog.push({ id: `d-${type}-${attempt}`, kind: "decisions", playbook: `playbook-${type}`, threadKey: key, status: "done", verdict: "send", reason: "keep-alive approved ".repeat(40), at: ago(DAY + type * HOUR + attempt * 60_000) });
    }
  }
  const questions = Array.from({ length: 40 }, (_, index) => ({ id: `q${index}`, threadKey: key, kind: "agent-ask", title: `Question ${index}: ${"which runner should this use? ".repeat(20)}`, status: "expired", expiredAt: ago(index * HOUR), createdAt: ago((index + 30) * HOUR) }));
  const row = { key, kind: "codex", title: "Flaky upload test ".repeat(60), state: "needs-human", reason: "waiting on the owner ".repeat(80), meta: { file } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: { questions }, actionLog, snapshot: { threads: [row] } });
  assert.ok(JSON.stringify(bundle).length <= STALL_BUNDLE_CHARS, `the bundle is ${JSON.stringify(bundle).length} characters`);
  const tried = bundle.supervisorAlreadyTried;
  // What is not shown is counted, never dropped in silence.
  assert.equal(tried.messages.length + tried.earlierMessageTypesNotShown, 30);
  assert.equal(tried.cards.length + tried.earlierCardsNotShown, 40);
  assert.equal(tried.judgments.length + tried.earlierJudgmentsNotShown, 30);
  assert.deepEqual([tried.messages[0].attempts, tried.messages[0].delivered, tried.messages[0].notDelivered], [8, 0, 8]);
  assert.equal(tried.messages[0].whyNotDelivered.length + tried.messages[0].otherReasonsNotShown, 8);
  assert.match(bundle.session.title, /characters left out here/);
  // The agent's last report is still whole.
  assert.equal(bundle.transcript.agentLastRealMessage.shownWhole, true);

  // Under a much smaller bound the report gives up its start and the other
  // long texts their middle, and the bound still holds.
  const small = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: { questions }, actionLog, snapshot: { threads: [row] }, maxChars: 9_000 });
  assert.ok(JSON.stringify(small).length <= 9_000, `the small bundle is ${JSON.stringify(small).length} characters`);
  const report = small.transcript.agentLastRealMessage;
  assert.equal(report.shownWhole, false);
  assert.match(report.text, /^\[… the first [\d,]+ characters of this message are not shown …\]\n[\s\S]*More detail\.$/);
  assert.equal(report.text.includes("characters left out here"), false);
});

test("a session with no readable transcript still gets a bundle that says so", async (t) => {
  const row = { key: "codex:nowhere", kind: "codex", title: "Lost session", state: "idle-no-pr" };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, tmp(t)), state: {}, snapshot: { threads: [row] } });
  assert.deepEqual(bundle.transcript, { unavailable: "no transcript for this session was found on this machine" });
  assert.equal(bundle.pullRequest, null);
  assert.equal(bundle.reach.routeNote, "The Supervisor has no way recorded to message this session.");
  assert.deepEqual(bundle.safety, { secretsReplacedByTheGate: 0, ownIdsReplacedByTheHandle: 0, idsOfOtherSessionsReplacedByTheirHandles: 0 });
});

// ---------- other sessions ----------

test("every related session is given with what relates it, and a later session in the same folder under the same title is said to be that and no more: no record says it continues this one", async (t) => {
  const dir = tmp(t);
  const folder = "/work/export";
  const typedThere = NOW - 30 * HOUR;
  const paseoHome = writePaseoHome(dir, [
    { id: "original", messages: [typed(NOW - 6 * DAY, "Get the billing export merged."), agent(ago(5 * DAY), "Half done."), failed(ago(4 * DAY), "API Error: 400 unknown provider for model claude-test")], record: { cwd: folder, createdAt: ago(10 * DAY) } },
    {
      id: "continuation",
      messages: [
        sentByProgram(ago(4 * DAY - HOUR), "[OpenAGI supervisor] Automatic provider failover: continuing \"Billing export\" on codex."),
        agent(ago(4 * DAY - 2 * HOUR), "Continuing the export."),
        typed(typedThere, "Use the staging bucket for the dry run."),
        agent(iso(typedThere + 60_000), "The dry run passed on staging. Blocked on: an approving review.")
      ],
      record: { provider: "codex", cwd: folder, createdAt: ago(4 * DAY - HOUR), labels: { "openagi.created_by": "supervisor" } }
    },
    { id: "same-folder", messages: [user(ago(9 * DAY), "Tidy the export docs."), agent(ago(9 * DAY - 60_000), "Docs tidied.")], record: { cwd: folder, createdAt: ago(9 * DAY) } },
    { id: "same-pr", messages: [user(ago(8 * DAY), "Review the export pull request."), agent(ago(8 * DAY - 60_000), "Reviewed: two comments left.")], record: { cwd: "/work/review", createdAt: ago(8 * DAY) } }
  ]);
  const pr = { ref: "acme/app#42", state: "OPEN" };
  const original = paseoRow("original", { title: "Billing export", state: "infra-blocked", pr });
  const continuation = paseoRow("continuation", { title: "Billing export", state: "needs-human" });
  const sameFolder = paseoRow("same-folder", { title: "Export docs", state: "done" });
  const samePr = paseoRow("same-pr", { title: "Export review", state: "idle-no-pr", pr });
  const sameTitle = { key: "codex:missing", kind: "codex", title: "billing  export", state: "stopped" };
  const unrelated = { key: "codex:unrelated", kind: "codex", title: "Something else", state: "done" };
  const snapshot = { threads: [original, continuation, sameFolder, samePr, sameTitle, unrelated] };
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: { lastPrReads: { "acme/app#42": { ref: "acme/app#42", state: "OPEN", readAt: ago(HOUR) } } }, snapshot };

  const related = (await buildStallEvidence(original, context)).relatedSessions;
  assert.equal(related.notShown, 0);
  assert.deepEqual(related.sessions.map((entry) => [entry.handle, entry.relation, entry.state]), [
    [stallHandle(continuation.key), "the same working folder and a matching title, created later with the label that the Supervisor created it (no record says it was created to continue this one)", "needs-human"],
    [stallHandle(samePr.key), "the same pull request", "idle-no-pr"],
    [stallHandle(sameFolder.key), "the same working folder", "done"],
    [stallHandle(sameTitle.key), "the same title only (weak: nothing else links them)", "stopped"]
  ]);
  // No record names two of these sessions together, so none is said to be
  // tied: not the later session, and not the one that only names the same
  // pull request (neither is on the branch it was opened from).
  for (const entry of related.sessions) assert.equal(entry.tiedByARecord, undefined, entry.relation);
  // The work may have moved to the later session, so the bundle shows what
  // the owner last said there and where its agent left off.
  const moved = related.sessions[0];
  assert.equal(moved.created, ago(4 * DAY - HOUR));
  assert.deepEqual([moved.lastOwnerWords.from, moved.lastOwnerWords.text, moved.lastOwnerWords.at], [TYPED, "Use the staging bucket for the dry run.", iso(typedThere)]);
  assert.deepEqual(moved.agentLastRealMessage, { at: iso(typedThere + 60_000), text: "The dry run passed on staging. Blocked on: an approving review." });
  assert.equal(moved.endsOnProviderError, false);
  // A related session's clocks come from its own transcript.
  assert.deepEqual(related.sessions[1].agentLastReallySpoke, { at: ago(8 * DAY - 60_000), reliable: true });
  assert.deepEqual(related.sessions[1].pullRequest, { ref: "acme/app#42", state: "OPEN", mergedAt: null, closedAt: null });
  assert.equal(related.sessions[1].lastOwnerWords, undefined);
  assert.match(related.sessions[3].transcript, /no transcript for this session was found/);

  // Seen from the later session, the original is the earlier one, in the
  // same words: what is recorded, not why.
  const back = (await buildStallEvidence(continuation, context)).relatedSessions.sessions;
  assert.deepEqual(back.map((entry) => entry.relation), [
    "the same working folder and a matching title, created earlier; this one carries the label that the Supervisor created it (no record says this one was created to continue it)",
    "the same working folder", "the same title only (weak: nothing else links them)"
  ]);
  assert.equal(back[0].agentLastRealMessage.text, "Half done.");
  assert.equal(back[0].endsOnProviderError, true);

  // What a "replaced" verdict could name: the later session, with no tie,
  // what Paseo's record says of its creation, and when its agent last spoke.
  assert.deepEqual(await laterSessionsOf(original, context), [{
    key: continuation.key, handle: stallHandle(continuation.key), title: "Billing export", created: ago(4 * DAY - HOUR), createdUnderTheSupervisorsLabel: true,
    tie: null, sameFolderAndMatchingTitle: true, agentLastReallySpoke: { at: iso(typedThere + 60_000), reliable: true }
  }]);
  assert.deepEqual(await laterSessionsOf(continuation, context), [], "the earlier session is not a later one");
});

test("another session is tied to this one only by a record that names both: the Supervisor's failover record, Paseo's record of previous sessions, or one pull request opened from the branch both are on", async (t) => {
  const dir = tmp(t);
  const asked = NOW - 6 * DAY;
  const firstSession = "0199aa11-0000-7000-8000-00000000000a";
  const chat = (id, record = {}) => ({ id, messages: [typed(asked, "Get the billing export merged."), agent(iso(asked + HOUR), `Half done in ${id}.`)], record: { cwd: `/work/${id}`, createdAt: ago(10 * DAY), ...record } });
  const paseoHome = writePaseoHome(dir, [
    chat("failed"), chat("carries-on"), chat("carries-on-again"),
    chat("switched", { persistence: { sessionId: firstSession } }),
    chat("lists-it", { persistence: { sessionId: "0199aa11-0000-7000-8000-00000000000b" }, previousSessions: [{ provider: "claude", sessionId: firstSession }] }),
    chat("on-the-branch"), chat("also-on-the-branch"), chat("same-branch-name-elsewhere"), chat("only-names-it")
  ]);
  const pr = { ref: "acme/app#42", state: "OPEN" };
  const onBranch = (id, extra = {}) => paseoRow(id, { repo: "acme/app", branch: "fix/export", pr, ...extra });
  const rows = Object.fromEntries([
    paseoRow("failed"), paseoRow("carries-on"), paseoRow("carries-on-again"), paseoRow("switched"), paseoRow("lists-it"),
    onBranch("on-the-branch"), onBranch("also-on-the-branch"), onBranch("same-branch-name-elsewhere", { repo: "acme/tools" }), onBranch("only-names-it", { branch: "fix/docs" })
  ].map((row) => [row.title, row]));
  const state = {
    lastPrReads: { "acme/app#42": { ref: "acme/app#42", state: "OPEN", headRef: "fix/export", readAt: ago(HOUR) } },
    // As the Supervisor records a failover: the key of the session that
    // failed, the key of the one it created to carry on, and when.
    providerFailovers: {
      [rows.failed.key]: { newKey: rows["carries-on"].key, failureSig: "sig", at: ago(4 * DAY) },
      [rows["carries-on"].key]: { newKey: rows["carries-on-again"].key, failureSig: "sig", at: ago(3 * DAY) }
    }
  };
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state, snapshot: { threads: Object.values(rows) } };
  const later = async (id) => (await laterSessionsOf(rows[id], context)).map((session) => [session.handle, session.tie]);
  const handle = (id) => stallHandle(rows[id].key);

  assert.deepEqual(await later("failed"), [
    [handle("carries-on"), { kind: "failover", at: ago(4 * DAY), hops: 1 }],
    [handle("carries-on-again"), { kind: "failover", at: ago(3 * DAY), hops: 2 }]
  ]);
  // A tie runs one way: the session that carries on is not carried on by
  // the one that failed.
  assert.deepEqual(await later("carries-on-again"), []);
  assert.deepEqual(await later("switched"), [[handle("lists-it"), { kind: "previous-sessions" }]]);
  assert.deepEqual(await later("lists-it"), []);
  // One pull request ties two sessions only when the Supervisor's read ties
  // it to each: opened from the branch the session is on, in its repository.
  assert.deepEqual(await later("on-the-branch"), [[handle("also-on-the-branch"), { kind: "pull-request", ref: "acme/app#42" }]]);
  assert.deepEqual(await later("same-branch-name-elsewhere"), []);
  assert.deepEqual(await later("only-names-it"), []);

  // The bundle says the tie in the record's own terms, from either side.
  const related = async (id) => Object.fromEntries((await buildStallEvidence(rows[id], context)).relatedSessions.sessions.map((entry) => [entry.handle, entry]));
  const fromFailed = await related("failed");
  assert.equal(fromFailed[handle("carries-on")].relation, "a recorded continuation of this chat (see tiedByARecord)");
  assert.equal(fromFailed[handle("carries-on")].tiedByARecord, "The Supervisor's failover record of 2026-12-13 names the other session as the one that carries this session on.");
  assert.equal(fromFailed[handle("carries-on-again")].tiedByARecord, "The Supervisor's failover record of 2026-12-14 names the other session as the one that carries this session on, through a chain of failovers.");
  const fromCarriesOn = await related("carries-on");
  assert.equal(fromCarriesOn[handle("failed")].relation, "the chat this one is a recorded continuation of (see tiedByARecord)");
  assert.equal(fromCarriesOn[handle("failed")].tiedByARecord, "The Supervisor's failover record of 2026-12-13 names this session as the one that carries the other session on.");
  assert.equal((await related("switched"))[handle("lists-it")].tiedByARecord, "Paseo's record of the other session lists a provider session of this session among its previous sessions.");
  assert.equal((await related("lists-it"))[handle("switched")].tiedByARecord, "Paseo's record of this session lists a provider session of the other session among its previous sessions.");
  const fromTheBranch = await related("on-the-branch");
  assert.equal(fromTheBranch[handle("also-on-the-branch")].tiedByARecord, "Pull request acme/app#42 was opened from the branch both sessions are on, in the repository both work in.");
  for (const id of ["same-branch-name-elsewhere", "only-names-it"]) {
    assert.equal(fromTheBranch[handle(id)].relation, "the same pull request", id);
    assert.equal(fromTheBranch[handle(id)].tiedByARecord, undefined, id);
  }
});

test("the same text forwarded to another session within a few minutes is said on the message, with whether it was answered there", async (t) => {
  const dir = tmp(t);
  const sentAt = NOW - 3 * DAY;
  const ownersText = "Stop adding features to the importer. I only want the three tables we agreed on, then a pull request I can read in ten minutes.";
  const forward = (note) => `[OpenAGI supervisor] [Project Charter: Importer]\nGoal: A small importer.\n\n${note}\n\n${ownersText}`;
  const toFirst = forward("The owner asked me to pass this on to the importer session.");
  const toSecond = forward("Passing on the owner's words; this session owns the importer tests.");
  const codexRow = (name, messages) => ({ key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, name, messages, BY_OPENAGI) } });
  const answered = codexRow("answered", [user(ago(9 * DAY), "[OpenAGI supervisor] Take over the importer."), agent(ago(9 * DAY - 60_000), "Taken over."), user(iso(sentAt), toFirst), agent(iso(sentAt + 60_000), "Understood: three tables, then a short pull request.")]);
  const silent = codexRow("silent", [user(ago(9 * DAY), "[OpenAGI supervisor] Take over the importer tests."), agent(ago(9 * DAY - 60_000), "Taken over."), user(iso(sentAt + 3 * 60_000), toSecond), failed(iso(sentAt + 4 * 60_000), "API Error: 503 auth_unavailable")]);
  const later = codexRow("an-hour-later", [user(ago(9 * DAY), "[OpenAGI supervisor] Take over the importer docs."), agent(ago(9 * DAY - 60_000), "Taken over."), user(iso(sentAt + HOUR), toFirst), agent(iso(sentAt + HOUR + 60_000), "Noted.")]);
  const threads = [answered, silent, later];
  // The action log records the first send as the owner's own text.
  const actionLog = [{ id: "s1", playbook: "owner-message", threadKey: answered.key, status: "sent", at: iso(sentAt), messageHash: shortHash(toFirst), answeredBy: "owner", answeredVia: "fleet_send_message (verbatim)" }];
  const context = { now: NOW, reader: readerFor(t, dir), state: {}, actionLog, snapshot: { threads } };
  const list = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual([list.stalls.map((entry) => entry.title), list.notProven.map((entry) => entry.title).sort()], [["answered"], ["an-hour-later", "silent"]]);

  const inSilent = (await buildStallEvidence(silent, context)).transcript.unprovenUserSideMessages.at(-1);
  assert.equal(inSilent.sender, OWNER_PATH);
  assert.equal(inSilent.replyNote, "No agent message followed it, only 1 provider error line.");
  assert.deepEqual(inSilent.sameTextWentToOtherSessions, [{
    session: stallHandle(answered.key),
    at: iso(sentAt),
    same: "the text after a first paragraph that differs",
    answeredThere: { at: iso(sentAt + 60_000), text: "Understood: three tables, then a short pull request." }
  }]);

  const inAnswered = (await buildStallEvidence(answered, context)).transcript.ownersWords.at(-1);
  assert.equal(inAnswered.from, ROUTED);
  assert.match(inAnswered.basis, /forwarded word for word by the Supervisor's forward tool; a first line before it is the Supervisor's note/);
  assert.deepEqual(inAnswered.sameTextWentToOtherSessions, [{
    session: stallHandle(silent.key),
    at: iso(sentAt + 3 * 60_000),
    same: "the text after a first paragraph that differs",
    answeredThere: "no agent message follows it there in the part that was read"
  }]);
  // An hour apart is not the same forward.
  assert.equal((await buildStallEvidence(later, context)).transcript.unprovenUserSideMessages.at(-1).sameTextWentToOtherSessions, undefined);
});

test("a text is said to have gone to other sessions only when it is long enough to be somebody's own, wherever the other copy stands, and the sessions not shown are counted", async (t) => {
  const dir = tmp(t);
  const sentAt = NOW - 3 * DAY;
  const ownersText = "Stop adding features to the importer. I only want the three tables we agreed on, then a pull request I can read in ten minutes.";
  const codexRow = (name, messages) => ({ key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, name, messages, BY_OPENAGI) } });
  const done = (at) => agent(iso(at + 60_000), "Understood.");
  // The forward this fact was built for: the same text after a first
  // paragraph that differs. In the other session it stands behind one of
  // the Supervisor's stock openings, where it is not taken for a wish.
  const charterForward = codexRow("charter-forward", [user(iso(sentAt), `[OpenAGI supervisor] [Project Charter: Importer]\nGoal: A small importer.\n\nPassing on the owner's words.\n\n${ownersText}`), done(sentAt)]);
  const stockForward = codexRow("stock-forward", [user(iso(sentAt - 98_000), `[OpenAGI supervisor] Owner workflow precedent: the importer stays small.\n\n${ownersText}`), done(sentAt - 98_000)]);
  // Stock words and a generic relay reach sessions that have nothing to do
  // with each other.
  const finishA = codexRow("finish-a", [user(iso(sentAt), "finish"), done(sentAt)]);
  const finishB = codexRow("finish-b", [user(iso(sentAt + 30_000), "finish"), agent(iso(sentAt + 90_000), "Merged the docs pull request.")]);
  const relay = "[OpenAGI supervisor] Owner answer: use the short copy on the signup form. Continue with that.";
  const relayA = codexRow("relay-a", [user(iso(sentAt), relay), done(sentAt)]);
  const relayB = codexRow("relay-b", [user(iso(sentAt + 30_000), relay), done(sentAt + 30_000)]);
  // One long text sent to six sessions: three are shown, the rest counted.
  const broadcast = `Please stop work on the old dashboard and read the migration note before you touch any table. ${ownersText}`;
  const many = Array.from({ length: 6 }, (_, index) => codexRow(`broadcast-${index}`, [user(iso(sentAt + index * 10_000), broadcast), done(sentAt + index * 10_000)]));
  const threads = [charterForward, stockForward, finishA, finishB, relayA, relayB, ...many];
  const context = { now: NOW, reader: readerFor(t, dir), state: {}, actionLog: [{ id: "a0", playbook: "idle-report", threadKey: "codex:other", status: "sent", at: ago(12 * DAY) }], snapshot: { threads } };
  await listOwnerVisibleStalls({ threads }, context);
  const lastQuoted = async (row) => {
    const shown = (await buildStallEvidence(row, context)).transcript;
    return shown.ownersWords.at(-1) ?? shown.unprovenUserSideMessages.at(-1);
  };

  assert.deepEqual((await lastQuoted(charterForward)).sameTextWentToOtherSessions, [{
    session: stallHandle(stockForward.key),
    at: iso(sentAt - 98_000),
    same: "the text after a first paragraph that differs",
    // The reply there is kept only beside a message that could carry a wish.
    answeredThere: "not kept in the read of that session"
  }]);
  for (const row of [finishA, finishB, relayA, relayB]) assert.equal((await lastQuoted(row)).sameTextWentToOtherSessions, undefined, row.title);

  const first = await lastQuoted(many[0]);
  assert.equal(first.sameTextWentToOtherSessions.length, 3);
  assert.equal(first.otherSessionsItWentToNotShown, 2);
  assert.equal(first.sameTextWentToOtherSessions[0].same, "the whole message");
  assert.deepEqual(first.sameTextWentToOtherSessions[0].answeredThere, { at: iso(sentAt + 70_000), text: "Understood." });
});

test("a relay older than the action log puts a session on the main list only when its answer has words of its own; a bare yes or continue goes to the second group", async (t) => {
  const dir = tmp(t);
  const logStarts = NOW - 2 * DAY;
  const replied = (at) => agent(iso(at + 60_000), "Blocked on: the owner's choice of copy.");
  const relayed = (name, at, answer) => ({
    key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", lastAgentText: "text",
    meta: { file: writeCodex(dir, name, [user(iso(at - DAY), KEEP_ALIVE), agent(iso(at - DAY + 60_000), "Which copy?"), user(iso(at), `[OpenAGI supervisor] Owner answer: ${answer}. Continue with that.`), replied(at)], BY_OPENAGI) }
  });
  const threads = [
    relayed("generic-before-the-log", NOW - 5 * DAY, "keep going"),
    relayed("yes-before-the-log", NOW - 4 * DAY, "yes"),
    relayed("specific-before-the-log", NOW - 5 * DAY, "use the short copy, and keep the old footer"),
    // Where the log reaches, it would show an automatic answer.
    relayed("generic-since-the-log", NOW - 36 * HOUR, "continue")
  ];
  const actionLog = [{ id: "a0", kind: "nudge", playbook: "idle-report", threadKey: "codex:other", status: "sent", at: iso(logStarts) }];
  const list = await listOwnerVisibleStalls({ threads }, { now: NOW, reader: readerFor(t, dir), state: {}, actionLog });
  const main = Object.fromEntries(list.stalls.map((entry) => [entry.title, entry.wish]));
  const second = Object.fromEntries(list.notProven.map((entry) => [entry.title, entry.wish]));
  assert.deepEqual([Object.keys(main).sort(), Object.keys(second).sort()], [["generic-since-the-log", "specific-before-the-log"], ["generic-before-the-log", "yes-before-the-log"]]);

  assert.equal(second["generic-before-the-log"].sender, ANSWER_RELAY);
  assert.match(second["generic-before-the-log"].why, /is one the Supervisor's automatic answering also gives\. No record says which this was/);
  // On the main list, the entry says whether a record stands behind the wish.
  assert.equal(main["specific-before-the-log"].facts.noRecordConfirmsWhoGaveIt, true);
  assert.match(main["specific-before-the-log"].basis, /No record confirms who gave it: the action log here starts/);
  assert.equal(main["generic-since-the-log"].facts.noRecordConfirmsWhoGaveIt, undefined);
  assert.match(main["generic-since-the-log"].basis, /the action log shows no automatic answer for this session at that time/);
});

test("a turn Paseo put in again with its tag is a copy of the message its timeline holds, not a message more", async (t) => {
  const dir = tmp(t);
  const sessionId = "22222222-3333-4444-8555-666666666666";
  const first = NOW - 3 * DAY;
  const second = first + 40 * 60_000;
  const tag = (ms, kind = "user-message") => `<paseo-message kind="${kind}" message-id="${boxId(ms)}" length="24"/>`;
  writeClaudeSession(dir, sessionId, [
    // Typed while the agent was idle: the provider has it once, and then
    // again 11 milliseconds later as Paseo's own copy.
    user(iso(first), "Add the export column."),
    user(iso(first + 11), `Add the export column.\n${tag(first)}`),
    agent(iso(first + 60_000), "The column is added."),
    // Two messages typed while the agent was busy reach it glued together.
    user(iso(second + 5 * 60_000), `Also add a test for it.\n${tag(second)}\nAnd update the changelog.\n${tag(second + 60_000)}`),
    agent(iso(second + 6 * 60_000), "Test added and changelog updated. Blocked on: a review.")
  ]);
  const paseoHome = writePaseoHome(dir, [{
    id: "copies",
    messages: [
      typed(first, "Add the export column."),
      agent(iso(first + 60_000), "The column is added."),
      typed(second, "Also add a test for it."),
      typed(second + 60_000, "And update the changelog."),
      agent(iso(second + 6 * 60_000), "Test added and changelog updated. Blocked on: a review.")
    ],
    record: { persistence: { sessionId } }
  }]);
  const row = paseoRow("copies");
  const context = { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot: { threads: [row] } };
  const facts = await readSessionFacts(row, context);
  // Three messages were typed, and three are counted: each once.
  assert.deepEqual(facts.owner.typed.map((message) => message.text), ["Add the export column.", "Also add a test for it.", "And update the changelog."]);
  assert.deepEqual(facts.unproven, []);
  assert.equal(facts.clocks.lastUnprovenUserSideMessage, null);
  assert.equal(facts.clocks.ownerTypedHereProven.at, iso(second + 60_000));
  // The copies stay where they stand in the conversation, shown for what
  // they are and with the tags taken out of their words.
  const copies = facts.spine.filter((message) => message.copyOfPaseoRows);
  assert.deepEqual(copies.map((message) => [message.author, message.text, message.facts.copyOfMessagesInPaseoTimeline]), [
    ["owner-typed-here", "Add the export column.", 1],
    ["owner-typed-here", "Also add a test for it.\n\nAnd update the changelog.", 2]
  ]);
  assert.match(copies[1].basis, /Paseo handed the agent this text with its tag for a message from the app's user/);
  const bundle = await buildStallEvidence(row, context);
  assert.deepEqual([bundle.transcript.ownersWordsInTheRead, bundle.transcript.unprovenUserSideMessagesInTheRead], [3, 0]);
  assert.equal(JSON.stringify(bundle).includes("paseo-message"), false);
});

test("the agent's reply to a quoted message keeps its end, where it says what it concluded and what it needs", async (t) => {
  const dir = tmp(t);
  const reply = `REPLY-START ${"I checked one more table against the old job and it matched. ".repeat(80)}Next action for the owner: choose the cutover night. REPLY-END`;
  assert.ok(reply.length > 4_000);
  const row = {
    key: "codex:reply-end", kind: "codex", title: "Warehouse export", state: "needs-human",
    meta: { file: writeCodex(dir, "reply-end", [user(ago(6 * DAY), "Where does the export stand?"), agent(ago(6 * DAY - 60_000), reply), user(ago(3 * DAY), "Anything left?"), agent(ago(3 * DAY - 60_000), "Nothing but the cutover night.")]) }
  };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  const shown = bundle.transcript.ownersWords[0].agentReplyAfterIt.text;
  assert.match(shown, /^\[… the first [\d,]+ characters of this message are not shown …\]\n/);
  assert.match(shown, /Next action for the owner: choose the cutover night\. REPLY-END$/);
  assert.equal(shown.includes("characters left out here"), false);
});

test("two chats on one account in a folder many sessions share are related when they were opened within a day of each other", async (t) => {
  const dir = tmp(t);
  const account = { model_provider: "openai", creator_account_id: "acct-11112222-3333", cwd: "/work/shared-checkout" };
  const otherAccount = { ...account, creator_account_id: "acct-99998888-7777" };
  const opened = NOW - 5 * DAY;
  const codexRow = (name, at, meta) => ({ key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, name, [user(iso(at), `Work on ${name}.`), agent(iso(at + 60_000), `Blocked on: a decision about ${name}.`)], meta) } });
  const mine = codexRow("retrieval-finish", opened, account);
  const owning = codexRow("retrieval-architecture", opened - 6 * HOUR, account);
  const laterOnTheAccount = codexRow("three-days-later", opened + 3 * DAY, account);
  const sameDayOtherAccount = codexRow("same-day-other-account", opened + HOUR, otherAccount);
  // The folder is a repository's main checkout: more sessions share it than
  // a shared folder alone says anything about.
  const crowd = Array.from({ length: 6 }, (_, index) => codexRow(`crowd-${index}`, opened - (10 + index) * DAY, otherAccount));
  const threads = [mine, owning, laterOnTheAccount, sameDayOtherAccount, ...crowd];
  const context = { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads } };
  // The account and the opening time are known for the chats a pass has read.
  await listOwnerVisibleStalls({ threads }, context);
  const related = (await buildStallEvidence(mine, context)).relatedSessions;
  assert.deepEqual(related.sessions.map((entry) => [entry.handle, entry.relation]), [
    [stallHandle(owning.key), "the same account and working folder, opened within a day of this one (weak: many sessions share this folder)"]
  ]);
  assert.equal(related.sessions[0].agentLastReallySpoke.at, iso(opened - 6 * HOUR + 60_000));
});

test("a pull request is found in the Supervisor's records whatever letter case each record wrote its repository in", async (t) => {
  const dir = tmp(t);
  const file = writeCodex(dir, "case", [
    user(ago(4 * DAY), "Get Acme/App#446 merged, and check the older one, #440."),
    agent(ago(3 * DAY), "Blocked on: a review of Acme/App#446. https://github.com/Acme/App/pull/440 is closed.")
  ]);
  const row = { key: "codex:case", kind: "codex", title: "Case", repo: "Acme/App", state: "pr-not-ready", pr: { ref: "Acme/App#450", state: "OPEN" }, meta: { file } };
  const state = {
    // The stored reads keep the case each was written in; the record of
    // merged and closed pull requests is keyed in lower case.
    lastPrReads: {
      "Acme/App#446": { ref: "Acme/App#446", title: "Export", state: "OPEN", readAt: ago(2 * DAY) },
      "Acme/App#450": { ref: "Acme/App#450", state: "OPEN", readAt: ago(2 * DAY) }
    },
    terminalPrs: {
      "acme/app#446": { state: "MERGED", mergedAt: ago(DAY), verifiedAt: ago(DAY) },
      "acme/app#440": { state: "CLOSED", closedAt: ago(9 * DAY), verifiedAt: ago(9 * DAY) },
      "acme/app#450": { state: "MERGED", mergedAt: ago(HOUR), verifiedAt: ago(HOUR) }
    }
  };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state, snapshot: { at: ago(HOUR), threads: [row] } });
  // The session's own pull request takes its merge from the lower-case record.
  assert.deepEqual([bundle.pullRequest.state, bundle.pullRequest.mergedAt], ["MERGED", ago(HOUR)]);
  const named = bundle.pullRequestsNamedInTheConversation;
  // One pull request, once, with both records behind it; and one that only
  // the lower-case record holds is on record too.
  assert.deepEqual(named.onRecord.map((entry) => [entry.ref, entry.state, entry.recordedIn]), [
    ["Acme/App#440", "CLOSED", "its record of merged and closed pull requests"],
    ["Acme/App#446", "MERGED", "the Supervisor's last stored read, its record of merged and closed pull requests"]
  ]);
  assert.deepEqual(named.notOnRecord, []);
});

test("every time a bundle shows that is the time of an import says so: how far back the read went and the agent's replies too", async (t) => {
  const dir = tmp(t);
  const importedAt = "2026-12-14T01:59:53.000Z";
  const typedAt = NOW - 6 * DAY;
  const paseoHome = writePaseoHome(dir, [{ id: "imported", messages: [user(importedAt, "Fix the calendar sync.", { id: boxId(typedAt) }), agent(importedAt, "The sync is fixed.")] }]);
  const row = paseoRow("imported");
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {}, snapshot: { threads: [row] } });
  const read = bundle.transcript.readFrom[0];
  assert.equal(read.readBackTo, importedAt);
  assert.match(read.readBackToNote, /when the history was imported, not when the message was written/);
  assert.equal(read.readBackToIsImportTime, undefined);
  // The message has its time from the message box id; the reply beside it
  // has only the import's.
  const quoted = bundle.transcript.ownersWords[0];
  assert.equal(quoted.at, iso(typedAt));
  assert.equal(quoted.agentReplyAfterIt.at, importedAt);
  assert.match(quoted.agentReplyAfterIt.timeUnreliable, /The real time is this or earlier/);

  // A read whose oldest row has a real time carries no such note.
  const real = { key: "codex:real", kind: "codex", title: "Real", state: "idle-no-pr", meta: { file: writeCodex(dir, "real", [user(ago(3 * DAY), "Fix the signup form."), agent(ago(2 * DAY), "Fixed.")]) } };
  const plain = await buildStallEvidence(real, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [real] } });
  assert.equal(plain.transcript.readFrom[0].readBackToNote, undefined);
  assert.equal(plain.transcript.ownersWords[0].agentReplyAfterIt.timeUnreliable, undefined);
});

test("a cut never falls inside the session's own id, and a block an app put before a message is said to have been dropped", async (t) => {
  const dir = tmp(t);
  const sessionId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const key = `codex:${sessionId}`;
  // A request this long is shown with its middle left out. The path with
  // the session's id sits across the place where the cut falls, wherever in
  // the id that is.
  for (const lead of [2_380, 2_392, 2_404]) {
    const request = `${"Check the export again today. ".repeat(100).slice(0, lead)} /tmp/codex/${sessionId}/deploy.log ${"Nothing else changed since. ".repeat(120)}`;
    const file = writeCodex(dir, `cut-id-${lead}`, [user(ago(3 * DAY), request), agent(ago(2 * DAY), "Blocked on: nothing.")]);
    const row = { key, kind: "codex", title: "Export report", state: "idle-no-pr", meta: { file } };
    const text = JSON.stringify(await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } }));
    assert.match(text, /characters left out here/);
    for (const piece of sessionId.split("-")) assert.equal(text.includes(piece), false, `a piece of the session's id is left with ${lead} characters before it`);
  }

  const wrapped = `<environment_context>\n<cwd>/work/app</cwd>\n</environment_context>\n\nFix the login page.`;
  const row = { key: "codex:wrapped", kind: "codex", title: "Login", state: "idle-no-pr", meta: { file: writeCodex(dir, "wrapped", [user(ago(3 * DAY), wrapped), agent(ago(2 * DAY), "Blocked on: a design.")]) } };
  const quoted = (await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } })).transcript.ownersWords[0];
  assert.equal(quoted.text, "Fix the login page.");
  assert.equal(quoted.facts.contextBlockDroppedFromItsStart, true);
});

test("another session's id in a quoted line is replaced by that session's handle, for the sessions of the same turn and the ones the bundle names, so no block says which session a handle stands for", async (t) => {
  const dir = tmp(t);
  const id = (last) => `0f8fad${last}-d9cb-469f-a165-7086772895${last}`;
  const session = (last, title, messages) => ({ key: `codex:${id(last)}`, kind: "codex", title, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, `s-${last}`, messages) } });
  const quiet = [user(ago(3 * DAY), "Tidy the docs."), agent(ago(2 * DAY), "Blocked on: nothing.")];
  const sameTurn = session("b1", "Docs", quiet);
  const related = session("c2", "Export report", quiet);
  // The agent's report names both: a log path with one id, a thread key
  // with the other.
  const mine = session("a0", "Export report", [
    user(ago(3 * DAY), "Check the export again today."),
    agent(ago(2 * DAY), `The docs session wrote /tmp/codex/${id("b1")}/build.log, and codex:${id("c2")} has the earlier export run. Blocked on: nothing.`)
  ]);
  const context = { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [mine, sameTurn, related] } };

  // Alone, the bundle names the session with the same title as related, so
  // that one's id is replaced; the other session is not known by a handle.
  const alone = await buildStallEvidence(mine, context);
  assert.deepEqual(alone.relatedSessions.sessions.map((entry) => entry.handle), [stallHandle(related.key)]);
  assert.equal(JSON.stringify(alone).includes(id("c2")), false);
  assert.equal(alone.safety.idsOfOtherSessionsReplacedByTheirHandles, 1);

  // In a turn with the docs session, its id is replaced as well.
  const bundle = await buildStallEvidence(mine, { ...context, sameTurnKeys: [mine.key, sameTurn.key] });
  const text = JSON.stringify(bundle);
  for (const last of ["b1", "c2"]) {
    assert.equal(text.includes(id(last)), false, `the id that ends in ${last} is still in the bundle`);
    assert.equal(text.includes(id(last).split("-").at(-1)), false);
  }
  assert.equal(bundle.transcript.agentLastRealMessage.text, `The docs session wrote /tmp/codex/${stallHandle(sameTurn.key)}/build.log, and ${stallHandle(related.key)} has the earlier export run. Blocked on: nothing.`);
  assert.deepEqual(bundle.safety, { secretsReplacedByTheGate: 0, ownIdsReplacedByTheHandle: 0, idsOfOtherSessionsReplacedByTheirHandles: 2 });
});

// ---------- the cost of a pass ----------

// Many small sessions: half in Codex files, half in Paseo timelines.
function writeManySessions(dir, count) {
  const stalled = (index) => [user(ago(3 * DAY), `Fix form ${index}.`), agent(ago(2 * DAY), `Blocked on: the copy for form ${index}.`)];
  const agents = [];
  const threads = [];
  for (let index = 0; index < count; index += 1) {
    if (index % 2) {
      agents.push({ id: `chat-${index}`, messages: [typed(NOW - 3 * DAY, `Fix form ${index}.`), agent(ago(2 * DAY), `Blocked on: the copy for form ${index}.`)] });
      threads.push(paseoRow(`chat-${index}`));
    } else {
      threads.push({ key: `codex:s${index}`, kind: "codex", title: `s${index}`, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, `s${index}`, stalled(index)) } });
    }
  }
  return { threads, paseoHome: writePaseoHome(dir, agents), agents };
}

test("a pass stops reading at its time budget, says how many rows it did not get to, and the next pass carries on from there", async (t) => {
  const dir = tmp(t);
  const { threads, paseoHome } = writeManySessions(dir, 40);
  const whole = await listOwnerVisibleStalls({ threads }, { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {} });
  assert.deepEqual([whole.stalls.length, whole.complete, whole.notReadYet], [40, true, 0]);

  // A clock the test moves: every look at it is one millisecond of work.
  let ticks = 0;
  const reader = readerFor(t, dir, { paseoHome, clock: () => (ticks += 1) });
  const context = { now: NOW, reader, state: {}, passBudgetMs: 30 };
  const first = await listOwnerVisibleStalls({ threads }, context);
  assert.equal(first.complete, false);
  assert.ok(first.notReadYet > 0 && first.notReadYet < 40, `${first.notReadYet} rows were not read`);
  // A row not read yet is in no list and under no reason: it is not known.
  assert.equal(first.stalls.length + first.notReadYet, 40);
  assert.deepEqual([first.notProven, first.leftOut], [[], {}]);

  // Each pass reads on from where the last one stopped, and what was read
  // is not read again.
  const passes = [first];
  while (!passes.at(-1).complete && passes.length < 20) passes.push(await listOwnerVisibleStalls({ threads }, context));
  assert.ok(passes.length >= 2 && passes.at(-1).complete, `${passes.length} passes`);
  for (let index = 1; index < passes.length; index += 1) assert.ok(passes[index].notReadYet < passes[index - 1].notReadYet, `pass ${index}`);
  const read = passes.reduce((sum, pass) => sum + pass.cost.transcriptFilesRead + pass.cost.paseoTimelinesRead, 0);
  assert.equal(read, 40);
  assert.deepEqual(passes.at(-1).stalls, whole.stalls);

  // With no time at all a pass reads nothing and says so.
  let frozen = 0;
  const none = await listOwnerVisibleStalls({ threads }, { now: NOW, reader: readerFor(t, dir, { paseoHome, clock: () => (frozen += 1) }), state: {}, passBudgetMs: 0 });
  assert.deepEqual([none.stalls.length, none.notReadYet, none.complete, none.cost.transcriptFilesRead], [0, 40, false, 0]);
});

test("a pass gives the event loop a turn between rows", async (t) => {
  const dir = tmp(t);
  const { threads, paseoHome } = writeManySessions(dir, 60);
  // Every look at the clock is ten milliseconds of work, so the reader's
  // 20 millisecond slice is used up every other look.
  let ticks = 0;
  const reader = readerFor(t, dir, { paseoHome, clock: () => (ticks += 10) });
  let turns = 0;
  let running = true;
  const spin = () => { if (running) { turns += 1; setImmediate(spin); } };
  setImmediate(spin);
  const list = await listOwnerVisibleStalls({ threads }, { now: NOW, reader, state: {}, passBudgetMs: 10 ** 9 });
  running = false;
  assert.equal(list.stalls.length, 60);
  // Other work ran while the pass was under way: at least once per row.
  assert.ok(turns >= 60, `the event loop got ${turns} turns during the pass`);
  assert.ok(list.cost.longestWorkWithoutATurnMs <= 60, `the longest stretch without a turn was ${list.cost.longestWorkWithoutATurnMs} ms on the test's clock`);
});

test("readings kept in the data directory make the first pass after a restart a warm one, and hold no secret the gate replaced", async (t) => {
  const dir = tmp(t);
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  const { threads, paseoHome } = writeManySessions(dir, 12);
  const pasted = `zq-live-${"q7Lk29mXp4Rt81zB6nW3ydH5sjK0uaV8".repeat(2).slice(0, 38)}`;
  threads.push({ key: "codex:with-key", kind: "codex", title: "with-key", state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, "with-key", [user(ago(3 * DAY), `Deploy the mailer, use this key: ${pasted}`), agent(ago(2 * DAY), "Deployed. Blocked on: DNS.")]) } });

  const before = createStallReader({ home: dir, paseoHome, dataDir });
  const cold = await listOwnerVisibleStalls({ threads }, { now: NOW, reader: before, state: {} });
  closeStallReader(before);
  assert.deepEqual([cold.stalls.length, cold.cost.transcriptFilesRead, cold.cost.paseoTimelinesRead, cold.cost.readingsFromDisk], [13, 7, 6, 0]);

  // The service restarts: a new reader, the same data directory.
  const after = readerFor(t, dir, { paseoHome, dataDir });
  const context = { now: NOW, reader: after, state: {} };
  const warm = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual(warm.stalls, cold.stalls);
  assert.deepEqual([warm.cost.transcriptFilesRead, warm.cost.paseoTimelinesRead, warm.cost.bytesRead, warm.cost.readingsFromDisk], [0, 0, 0, 13]);

  // The store is private and holds the texts as the gate left them.
  const store = path.join(dataDir, "stall-readings");
  assert.equal(fs.statSync(store).mode & 0o777, 0o700);
  const files = fs.readdirSync(store);
  assert.equal(files.length, 13);
  for (const name of files) {
    assert.equal(fs.statSync(path.join(store, name)).mode & 0o777, 0o600, name);
    assert.equal(fs.readFileSync(path.join(store, name), "utf8").includes(pasted), false, name);
  }
  assert.equal(files.some((name) => fs.readFileSync(path.join(store, name), "utf8").includes(SECRET_GATE_MARK)), true);

  // A timeline that grew and a file that grew are read again; nothing else is.
  appendToTimeline(paseoHome, 1, [agent(ago(HOUR), "The copy is in. Done.")]);
  fs.appendFileSync(threads[0].meta.file, `${codexLine(agent(ago(HOUR), "The copy is in. Done."))}\n`);
  const grown = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual([grown.cost.transcriptFilesRead, grown.cost.paseoTimelinesRead], [1, 1]);
  assert.equal(grown.stalls.length, 11);
  assert.equal(grown.leftOut["the agent spoke within the last 24 hours"], 2);
});
