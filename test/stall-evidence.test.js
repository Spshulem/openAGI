// The evidence a stalled-session review reads: a transcript reader that works
// on a file of any size, who wrote each user-side message, the agent's last
// real message apart from provider error lines, clocks that say when they
// cannot be trusted, one bounded bundle per session, and the list of
// sessions the owner can see not moving. Nothing here sends anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  STALL_BUNDLE_CHARS,
  attributeUserMessage,
  buildStallEvidence,
  closeStallReader,
  createStallReader,
  foldActionLog,
  isProviderErrorLine,
  listOwnerVisibleStalls,
  readSessionFacts,
  readTranscriptFile,
  stallHandle
} from "../src/fleet/stall-evidence.js";

const NOW = Date.parse("2026-12-17T05:40:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;
const NOT_RECORDED = "relayed by the Supervisor; whether the owner gave it is not recorded";
const iso = (ms) => new Date(ms).toISOString();
const ago = (ms) => iso(NOW - ms);
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "stall-evidence-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// ---------- small synthetic transcripts, one writer per session kind ----------

// A message as { from: "user" | "agent" | "error", at, text }.
const user = (at, text) => ({ from: "user", at, text });
const agent = (at, text) => ({ from: "agent", at, text });
const failed = (at, text) => ({ from: "error", at, text });

const codexLine = (message) => JSON.stringify({
  timestamp: message.at,
  type: "event_msg",
  payload: message.from === "user" ? { type: "user_message", message: message.text } : { type: "agent_message", message: message.text }
});
const codexMeta = (extra = {}) => JSON.stringify({ timestamp: ago(30 * DAY), type: "session_meta", payload: { id: "s", cwd: "/work/app", source: "cli", ...extra } });
// A tool result: megabytes of these sit between messages in a real rollout.
const codexToolOutput = (bytes) => JSON.stringify({ timestamp: ago(DAY), type: "response_item", payload: { type: "function_call_output", call_id: "c", output: "x".repeat(bytes) } });

function writeCodex(dir, name, messages, meta = {}) {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, [codexMeta(meta), ...messages.map(codexLine)].join("\n") + "\n");
  return file;
}

const claudeLine = (message) => JSON.stringify(message.from === "user"
  ? { type: "user", message: { role: "user", content: message.text }, timestamp: message.at, cwd: "/work/app", ...(message.row ?? {}) }
  : {
    type: "assistant",
    message: { role: "assistant", model: message.from === "error" ? "<synthetic>" : "claude-test", content: [{ type: "text", text: message.text }] },
    timestamp: message.at,
    // Claude Code flags the row it writes in place of a failed request.
    ...(message.from === "error" ? { isApiErrorMessage: true } : {})
  });

function writeClaude(dir, name, messages) {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, messages.map(claudeLine).join("\n") + "\n");
  return file;
}

// A Paseo home: its database with one timeline per agent, and one agent
// record per agent. `agents` is [{ id, messages, record }].
function writePaseoHome(dir, agents) {
  const paseoHome = path.join(dir, ".paseo");
  fs.mkdirSync(path.join(paseoHome, "agents", "project"), { recursive: true });
  const db = new DatabaseSync(path.join(paseoHome, "paseo.db"));
  db.exec(`
    CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, subagent_id TEXT, next_seq INTEGER NOT NULL);
    CREATE TABLE timeline_rows (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, item_type TEXT NOT NULL, retired_by INTEGER, row TEXT NOT NULL);
    CREATE TABLE timeline_text (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq INTEGER NOT NULL, text_json TEXT NOT NULL);
  `);
  const scope = db.prepare("INSERT INTO timeline_scopes (id, agent_id, subagent_id, next_seq) VALUES (?, ?, NULL, ?)");
  const row = db.prepare("INSERT INTO timeline_rows (scope_id, seq_start, item_type, retired_by, row) VALUES (?, ?, ?, NULL, ?)");
  agents.forEach((entry, index) => {
    const scopeId = index + 1;
    scope.run(scopeId, entry.id, entry.messages.length + 1);
    entry.messages.forEach((message, seq) => {
      const type = message.from === "user" ? "user_message" : "assistant_message";
      row.run(scopeId, seq + 1, type, JSON.stringify({ item: { type, text: message.text }, timestamp: message.at }));
    });
    fs.writeFileSync(path.join(paseoHome, "agents", "project", `${entry.id}.json`), JSON.stringify({ provider: "claude", cwd: "/work/app", lastStatus: "idle", labels: {}, ...(entry.record ?? {}) }));
  });
  db.close();
  return paseoHome;
}

const paseoKey = (agentId) => `paseo:srv_test.${agentId}`;

function readerFor(t, dir, options = {}) {
  const reader = createStallReader({ home: dir, paseoHome: path.join(dir, ".paseo"), ...options });
  t.after(() => closeStallReader(reader));
  return reader;
}

// The same conversation written as each of the three session kinds, read
// back through the reader a scan uses. Returns { kind: facts }.
async function factsForEachKind(t, messages) {
  const dir = tmp(t);
  const paseoHome = writePaseoHome(dir, [{ id: "agent-timeline", messages }]);
  const reader = readerFor(t, dir, { paseoHome });
  return {
    codex: await readSessionFacts({ key: "codex:c1", kind: "codex", meta: { file: writeCodex(dir, "codex", messages) } }, reader),
    claude: await readSessionFacts({ key: "claude:c1", kind: "claude", meta: { file: writeClaude(dir, "claude", messages) } }, reader),
    paseo: await readSessionFacts({ key: paseoKey("agent-timeline"), kind: "paseo" }, reader)
  };
}

// ---------- who wrote a user-side message ----------

test("a user-side message is the owner's only when nothing in its raw text marks it as the Supervisor's or an insert", () => {
  const who = (text, row = null) => attributeUserMessage(text, row);
  assert.deepEqual(who("fix the login page"), { author: "owner", text: "fix the login page" });
  // The owner types brackets and pastes markup too.
  assert.equal(who("[Image #1] what is wrong in this screenshot?").author, "owner");
  assert.equal(who("<table><tr><td>Q3</td></tr></table> what do these numbers say?").author, "owner");
  // What an app puts in front of the typed words is taken off, and the words stay the owner's.
  assert.deepEqual(who("<environment_context>\n<cwd>/work/app</cwd>\n</environment_context>\n\nfix the login page"), { author: "owner", text: "fix the login page" });

  // Every bracketed OpenAGI prefix found on the machine this was built on.
  for (const text of [
    "[OpenAGI supervisor] Supervisor keep-alive check: unfinished in-scope work remains in this session.",
    "[OpenAGI supervisor] [OpenAGI Supervisor] Before your question goes to the owner, it needs context.",
    "[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed after a rollout error]\nContinue the export work.",
    "[OpenAGI owner-requested Codex recovery] Sales call debrief: draft the follow-up."
  ]) {
    const found = who(text);
    assert.equal(found.author, "supervisor", text);
    assert.match(found.prefix, /^\[OpenAGI /);
  }
  assert.equal(who("[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed after a rollout error]\nContinue.").prefix, "[OpenAGI Auto-Recovery]");
  // A charter header is what the Supervisor's code puts before a message it delivers.
  const chartered = who("[Project Charter: Billing]\nGoal: Move the export to the new warehouse.\n\nVerify last night's row counts.");
  assert.deepEqual(chartered, { author: "supervisor", text: "Verify last night's row counts.", prefix: "[Project Charter]", charter: true });

  for (const text of [
    "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
    "<paseo-system version=\"1\" kind=\"agent-message\" source-agent-id=\"a1\">hello</paseo-system>",
    "<system-reminder>Remember the plan file.</system-reminder>",
    "[Request interrupted by user]",
    "[SYSTEM NOTIFICATION - NOT USER INPUT] A background task finished.",
    "[Context before automatic provider failover from claude/claude-test to codex/gpt-test]\nUSER: fix the login page"
  ]) assert.equal(who(text).author, "automation", text);
  // Claude records where a row came from, whatever its words are.
  assert.equal(who("Caveat: the messages below were generated by the user while running local commands.", { isMeta: true }).author, "automation");
  assert.equal(who("The background build finished.", { origin: { kind: "task-notification" } }).author, "automation");
  assert.equal(who("   "), null);
});

test("the Supervisor's messages are never counted as the owner's, in a Codex rollout, a Claude project file and a Paseo timeline", async (t) => {
  const facts = await factsForEachKind(t, [
    user(ago(5 * DAY), "Move the billing export to the new warehouse."),
    agent(ago(5 * DAY - 60_000), "The export job is migrated. Row counts match on staging."),
    user(ago(3 * DAY), "[OpenAGI supervisor] Supervisor keep-alive check: unfinished in-scope work remains in this session."),
    agent(ago(3 * DAY - 60_000), "Nothing is left in scope. Production cutover needs the owner's go-ahead."),
    user(ago(2 * DAY), "[OpenAGI supervisor] Ready to merge? If not, get it ready.")
  ]);
  for (const [kind, read] of Object.entries(facts)) {
    assert.equal(read.available, true, kind);
    assert.equal(read.owner.countInRead, 1, kind);
    assert.deepEqual(read.owner.last.map((message) => message.text), ["Move the billing export to the new warehouse."], kind);
    assert.equal(read.owner.first.text, "Move the billing export to the new warehouse.", kind);
    assert.equal(read.supervisor.countInRead, 2, kind);
    assert.deepEqual(read.supervisor.nearEnd.map((message) => message.prefix), ["[OpenAGI supervisor]", "[OpenAGI supervisor]"], kind);
    // The owner's clock stays at the owner's message: the Supervisor's two
    // later messages move only the Supervisor's clock.
    assert.equal(read.clocks.ownerLastTyped.at, ago(5 * DAY), kind);
    assert.equal(read.clocks.supervisorLastWrote.at, ago(2 * DAY), kind);
    assert.equal(read.clocks.agentLastReallySpoke.at, ago(3 * DAY - 60_000), kind);
    assert.deepEqual(read.recent.map((message) => message.author), ["owner", "agent", "supervisor", "agent", "supervisor"], kind);
  }
});

// ---------- a file of any size ----------

// More than 20 MB: the owner's first message at the head, 10 MB of tool
// output, the owner's last three messages, then 17 MB more of tool output
// with the agent's messages in it. Written in pieces so the test never holds
// the file either.
function writeHugeCodex(dir) {
  const file = path.join(dir, "huge.jsonl");
  const fd = fs.openSync(file, "w");
  const put = (line) => fs.writeSync(fd, `${line}\n`);
  const filler = codexToolOutput(256 * 1024);
  put(codexMeta());
  put(codexLine(user(ago(13 * DAY), "The very first request: move the billing export.")));
  put(codexLine(agent(ago(13 * DAY - 60_000), "Starting on the export.")));
  for (let index = 0; index < 40; index += 1) put(filler);
  put(codexLine(user(ago(4 * DAY), "First of the last three.")));
  put(codexLine(user(ago(4 * DAY - 60_000), "Second of the last three.")));
  put(codexLine(user(ago(4 * DAY - 120_000), "The last thing the owner typed.")));
  for (let index = 0; index < 68; index += 1) {
    put(filler);
    put(codexLine(agent(ago(3 * DAY - index * 60_000), `Progress note ${index}: still verifying row counts.`)));
  }
  put(codexLine(agent(ago(2 * DAY), "Blocked on: the owner's go-ahead for the production cutover.")));
  fs.closeSync(fd);
  return file;
}

test("a transcript of more than 20 MB is read in bounded pieces from both ends, not loaded whole", (t) => {
  const file = writeHugeCodex(tmp(t));
  const size = fs.statSync(file).size;
  assert.ok(size > 20 * MIB, `the generated file is ${size} bytes`);

  const read = readTranscriptFile(file, "codex");
  assert.equal(read.available, true);
  // The last owner message is 17 MB before the end of the file.
  assert.deepEqual(read.owner.last.map((message) => message.text), ["First of the last three.", "Second of the last three.", "The last thing the owner typed."]);
  assert.equal(read.owner.last.at(-1).at, ago(4 * DAY - 120_000));
  // The backward read stopped once it had the three, 10 MB short of the
  // start; the first message came from a separate read of the head.
  assert.equal(read.scan.tailStoppedBy, "enough");
  assert.equal(read.scan.readWholeTranscript, false);
  assert.ok(read.scan.bytesRead < size - 6 * MIB, `read ${read.scan.bytesRead} of ${size} bytes`);
  assert.equal(read.owner.first.text, "The very first request: move the billing export.");
  assert.equal(read.owner.firstKnown, true);
  assert.equal(read.agent.lastReal.text, "Blocked on: the owner's go-ahead for the production cutover.");
  assert.equal(read.cwd, "/work/app");

  // With a small byte budget the read stops short and says so. What it did
  // not reach is reported as not found, and the head is still read.
  const bounded = readTranscriptFile(file, "codex", { maxBytes: 2 * MIB });
  assert.equal(bounded.scan.tailStoppedBy, "the byte budget");
  assert.ok(bounded.scan.bytesRead <= 4 * MIB, `read ${bounded.scan.bytesRead} bytes`);
  assert.deepEqual(bounded.owner.last, []);
  assert.equal(bounded.owner.first.text, "The very first request: move the billing export.");
  assert.equal(bounded.agent.lastReal.text, "Blocked on: the owner's go-ahead for the production cutover.");

  // A clock that has already run out stops the read before its first piece.
  let tick = 0;
  const outOfTime = readTranscriptFile(file, "codex", { maxMs: 5, clock: () => (tick += 10) });
  assert.equal(outOfTime.scan.tailStoppedBy, "the time budget");
  assert.equal(outOfTime.scan.tailBytesRead, 0);
});

test("a Claude project file of several megabytes gives the same facts when its messages sit between large tool results", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "large-claude.jsonl");
  const toolResult = JSON.stringify({ type: "user", message: { role: "user", content: [{ tool_use_id: "t1", type: "tool_result", content: "y".repeat(300 * 1024) }] }, timestamp: ago(DAY) });
  const lines = [claudeLine(user(ago(6 * DAY), "Audit the signup flow."))];
  for (let index = 0; index < 12; index += 1) lines.push(toolResult, claudeLine(agent(ago(5 * DAY - index * 60_000), `Step ${index} of the audit is done.`)));
  lines.push(claudeLine(agent(ago(4 * DAY), "The audit is finished: two findings, both in the report.")));
  fs.writeFileSync(file, lines.join("\n") + "\n");
  const read = readTranscriptFile(file, "claude");
  assert.ok(read.scan.transcriptBytes > 3 * MIB);
  assert.equal(read.owner.first.text, "Audit the signup flow.");
  assert.equal(read.agent.lastReal.text, "The audit is finished: two findings, both in the report.");
  // A tool result is under the user role in the file and is not a message.
  assert.equal(read.owner.countInRead, 1);
  assert.equal(read.recentReachesStart, true);
});

// ---------- the agent's last real message ----------

test("provider error lines after a \"Blocked on:\" message are kept apart from the agent's last real message", async (t) => {
  const facts = await factsForEachKind(t, [
    user(ago(6 * DAY), "Ship the release notes page."),
    agent(ago(5 * DAY), "Blocked on: the owner's approval of the release date."),
    failed(ago(4 * DAY), "API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-test)"),
    failed(ago(3 * DAY), "API Error: 400 unknown provider for model claude-test"),
    failed(ago(2 * DAY), "API Error: 400 unknown provider for model claude-test")
  ]);
  for (const [kind, read] of Object.entries(facts)) {
    assert.equal(read.agent.lastReal.text, "Blocked on: the owner's approval of the release date.", kind);
    assert.equal(read.agent.errorsAfter.count, 3, kind);
    assert.equal(read.agent.errorsAfter.firstAt, ago(4 * DAY), kind);
    assert.equal(read.agent.errorsAfter.last.text, "API Error: 400 unknown provider for model claude-test", kind);
    // The agent last really spoke five days ago, not two.
    assert.equal(read.clocks.agentLastReallySpoke.at, ago(5 * DAY), kind);
    assert.equal(read.clocks.lastErrorLine.at, ago(2 * DAY), kind);
    assert.deepEqual(read.recent.map((message) => message.author), ["owner", "agent", "error", "error", "error"], kind);
  }
});

test("a line is a provider error by how it opens, and an agent's own sentence about an error is not one", () => {
  for (const line of [
    "API Error: 503 auth_unavailable: no auth available",
    "API Error: 400 unknown provider for model claude-test",
    "API Error: Request rejected (429) · All credentials are cooling down",
    "[System Error] Invalid prompt: your prompt was flagged",
    "You've hit your session limit · resets 3:00pm (America/Los_Angeles)",
    "You’ve hit your usage limit. Try again at 4:12 PM.",
    "Selected model is at capacity. Please try a different model.",
    "exceeded retry limit, last status: 429 Too Many Requests",
    "Prompt is too long"
  ]) assert.equal(isProviderErrorLine(line), true, line);
  for (const line of [
    "The build failed with an API Error: 503 from the staging gateway, so I retried it.",
    "Blocked on: the provider returning 503 for every request.",
    "No response requested."
  ]) assert.equal(isProviderErrorLine(line), false, line);
});

test("the placeholder Claude Code writes when the agent had nothing to say is neither its last real message nor an error", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "placeholder.jsonl");
  fs.writeFileSync(file, [
    claudeLine(user(ago(3 * DAY), "Run the full suite before pushing.")),
    claudeLine(agent(ago(3 * DAY - 60_000), "Waiting for the full suite before pushing.")),
    JSON.stringify({ type: "assistant", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] }, timestamp: ago(2 * DAY) })
  ].join("\n") + "\n");
  const read = readTranscriptFile(file, "claude");
  assert.equal(read.agent.lastReal.text, "Waiting for the full suite before pushing.");
  assert.equal(read.agent.errorsAfter, null);
});

// ---------- one message recorded more than once ----------

test("one typed message that a Codex rollout records twice is one message, timed when Codex says it was made", (t) => {
  const dir = tmp(t);
  const made = NOW - 3 * DAY;
  const file = path.join(dir, "twice.jsonl");
  fs.writeFileSync(file, [
    codexMeta(),
    // The response item carries the attachment's tag after the words and
    // the moment the message was made; the event carries the words alone.
    JSON.stringify({
      timestamp: iso(made + 400),
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "will this fix it:\n<image name=[Image #1] path=/tmp/shot.png>\n</image>" }],
        internal_chat_message_metadata_passthrough: { create_time: made / 1000, content_item_kinds: ["user.text"] }
      }
    }),
    JSON.stringify({ timestamp: iso(made + 404), type: "event_msg", payload: { type: "user_message", message: "will this fix it:" } }),
    // What Codex injects under the user role is not typed text.
    JSON.stringify({
      timestamp: iso(made + 500),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\nAlways run the tests." }], internal_chat_message_metadata_passthrough: { create_time: made / 1000, content_item_kinds: ["agents_md.instructions"] } }
    }),
    codexLine(agent(iso(made + 60_000), "Yes: the patch covers that case.")),
    JSON.stringify({ timestamp: iso(made + 60_500), type: "event_msg", payload: { type: "task_complete", last_agent_message: "Yes: the patch covers that case." } })
  ].join("\n") + "\n");
  const read = readTranscriptFile(file, "codex");
  assert.equal(read.owner.countInRead, 1);
  assert.equal(read.owner.last[0].at, iso(made));
  assert.match(read.owner.last[0].text, /^will this fix it:/);
  assert.deepEqual(read.recent.map((message) => message.author), ["owner", "automation", "agent"]);
});

test("a resumed Codex rollout stamps every replayed row with the moment of the replay, and the real times are kept", (t) => {
  const dir = tmp(t);
  const replayedAt = ago(2 * HOUR);
  const item = (role, text, madeMs) => JSON.stringify({
    timestamp: replayedAt,
    type: "response_item",
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }], internal_chat_message_metadata_passthrough: { create_time: madeMs / 1000, ...(role === "user" ? { content_item_kinds: ["user.text"] } : {}) } }
  });
  const file = path.join(dir, "resumed.jsonl");
  fs.writeFileSync(file, [codexMeta(), item("user", "Draft the investor update.", NOW - 9 * DAY), item("assistant", "The draft is in docs/update.md.", NOW - 9 * DAY + 60_000)].join("\n") + "\n");
  const read = readTranscriptFile(file, "codex");
  assert.equal(read.owner.last[0].at, ago(9 * DAY));
  assert.equal(read.agent.lastReal.at, ago(9 * DAY - 60_000));
});

// ---------- honest clocks ----------

test("a Paseo timeline stamp from the import hour is marked unreliable, and the native transcript's real time is used when there is one", async (t) => {
  const dir = tmp(t);
  // Every row of an imported history carries the moment of the import.
  const importedAt = "2026-12-14T01:48:29.738Z";
  const imported = [user(importedAt, "Fix the calendar sync."), agent(importedAt, "The sync is fixed and verified on staging.")];
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const paseoHome = writePaseoHome(dir, [
    { id: "with-native", messages: imported, record: { cwd: "/work/app", persistence: { sessionId } } },
    { id: "timeline-only", messages: imported },
    { id: "written-live", messages: [user(ago(3 * DAY), "Fix the calendar sync."), agent(ago(3 * DAY - 60_000), "The sync is fixed and verified on staging.")] },
    // An import outside the known hour still shows: its rows share one stamp.
    { id: "other-import", messages: [user("2026-12-08T08:00:00.000Z", "Fix the calendar sync."), agent("2026-12-08T08:00:00.000Z", "The sync is fixed and verified on staging.")] }
  ]);
  fs.mkdirSync(path.join(dir, ".claude", "projects", "-work-app"), { recursive: true });
  writeClaude(path.join(dir, ".claude", "projects", "-work-app"), sessionId, [user(ago(8 * DAY), "Fix the calendar sync."), agent(ago(8 * DAY - 60_000), "The sync is fixed and verified on staging.")]);
  const reader = readerFor(t, dir, { paseoHome });
  const read = (agentId) => readSessionFacts({ key: paseoKey(agentId), kind: "paseo" }, reader);

  const native = await read("with-native");
  assert.deepEqual(native.sources.map((source) => [source.kind, source.lead]), [["claude-project", true], ["paseo-timeline", false]]);
  assert.deepEqual(native.clocks.ownerLastTyped, { at: ago(8 * DAY), reliable: true });
  assert.deepEqual(native.clocks.agentLastReallySpoke, { at: ago(8 * DAY - 60_000), reliable: true });

  const timelineOnly = await read("timeline-only");
  assert.equal(timelineOnly.clocks.ownerLastTyped.at, importedAt);
  assert.equal(timelineOnly.clocks.ownerLastTyped.reliable, false);
  assert.match(timelineOnly.clocks.ownerLastTyped.note, /imported, not when the message was written/);
  assert.equal(timelineOnly.clocks.agentLastReallySpoke.reliable, false);

  assert.deepEqual((await read("written-live")).clocks.ownerLastTyped, { at: ago(3 * DAY), reliable: true });
  assert.equal((await read("other-import")).clocks.ownerLastTyped.reliable, false);

  // The bundle says it on the message and on the clock.
  const bundle = await buildStallEvidence({ key: paseoKey("timeline-only"), kind: "paseo", title: "Calendar sync" }, { now: NOW, reader });
  assert.match(bundle.transcript.ownerFirstMessage.timeUnreliable, /imported/);
  assert.equal(bundle.transcript.clocks.ownerLastTyped.reliable, false);
});

test("a Paseo timeline holds a long agent message in pieces, and a chat Paseo holds no rows of cannot be read", async (t) => {
  const dir = tmp(t);
  const paseoHome = writePaseoHome(dir, [
    { id: "pieces", messages: [user(ago(3 * DAY), "Summarise the incident."), agent(ago(3 * DAY - 60_000), "")] },
    { id: "empty", messages: [] }
  ]);
  const db = new DatabaseSync(path.join(paseoHome, "paseo.db"));
  const piece = db.prepare("INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (1, 2, ?, ?)");
  piece.run(1, JSON.stringify("The incident began at 02:10 "));
  piece.run(2, JSON.stringify("and ended at 02:45."));
  db.close();
  const reader = readerFor(t, dir, { paseoHome });
  assert.equal((await readSessionFacts({ key: paseoKey("pieces"), kind: "paseo" }, reader)).agent.lastReal.text, "The incident began at 02:10 and ended at 02:45.");
  const empty = await readSessionFacts({ key: paseoKey("empty"), kind: "paseo" }, reader);
  assert.equal(empty.available, false);
  assert.match(empty.reason, /no transcript for this session was found/);
  assert.match((await readSessionFacts({ key: "coding:chat_1", kind: "coding" }, reader)).reason, /no transcript reader for "coding" sessions/);
});

test("a read taken as of a past moment leaves out every later message", (t) => {
  const file = writeCodex(tmp(t), "later", [
    user(ago(3 * DAY), "Start the migration."),
    agent(ago(3 * DAY - 60_000), "The migration is staged."),
    user(iso(NOW + HOUR), "Thanks, go ahead."),
    agent(iso(NOW + 2 * HOUR), "Done: the migration ran.")
  ]);
  const read = readTranscriptFile(file, "codex", { until: NOW });
  assert.equal(read.owner.last.at(-1).text, "Start the migration.");
  assert.equal(read.agent.lastReal.text, "The migration is staged.");
  assert.equal(readTranscriptFile(file, "codex").agent.lastReal.text, "Done: the migration ran.");
});

// ---------- the bundle ----------

const SESSION_KEY = "codex:01a2-relay";
const RELAY = "[OpenAGI supervisor] Owner answer: continue. Continue with that.";

test("an \"Owner answer\" relay is marked automatic only when the action log shows an automatic answer for that session at that time", async (t) => {
  const dir = tmp(t);
  const automaticAt = NOW - 30 * HOUR;
  const file = writeCodex(dir, "relay", [
    user(ago(6 * DAY), "Clean up the onboarding emails."),
    agent(ago(5 * DAY), "Should I also rewrite the welcome email?"),
    // Before the action log begins.
    user(ago(4 * DAY), RELAY),
    agent(ago(4 * DAY - 60_000), "Rewriting the welcome email."),
    user(ago(2 * DAY), RELAY),
    agent(ago(2 * DAY - 60_000), "The welcome email is rewritten. Should I send a test?"),
    user(iso(automaticAt), RELAY),
    agent(iso(automaticAt + 60_000), "Test sent."),
    user(ago(26 * HOUR), "[OpenAGI supervisor] Owner says: Approved, finish the rest."),
    agent(ago(25 * HOUR), "Blocked on: access to the email provider's dashboard.")
  ]);
  // The log as the Supervisor writes it: a record, then an update to it.
  const actionLog = foldActionLog([
    JSON.stringify({ op: "record", id: "a0", kind: "decisions", playbook: "idle-report", threadKey: "codex:other", status: "done", verdict: "wait", at: ago(3 * DAY) }),
    JSON.stringify({ op: "record", id: "a1", kind: "nudge", playbook: "auto-slice:continue", threadKey: SESSION_KEY, status: "blocked", reason: "autonomous preference (continue in scope)", at: iso(automaticAt - 5 * 60_000) }),
    JSON.stringify({ op: "update", id: "a1", status: "sent" }),
    JSON.stringify({ op: "record", id: "a2", playbook: "owner-answer", threadKey: SESSION_KEY, status: "sent", route: "codex-send", at: iso(automaticAt) }),
    "not json"
  ].join("\n"));
  assert.equal(actionLog.find((action) => action.id === "a1").status, "sent");

  const reader = readerFor(t, dir);
  const row = { key: SESSION_KEY, kind: "codex", title: "Onboarding emails", state: "needs-human", meta: { file } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader, actionLog, state: {}, snapshot: { threads: [row] } });
  const relays = bundle.transcript.supervisorMessagesNearTheEnd;
  assert.deepEqual(relays.map((message) => message.relay.kind), ["owner-answer", "owner-answer", "owner-answer", "owner-reply"]);
  assert.deepEqual(relays.slice(0, 3).map((message) => message.relay.answer), ["continue", "continue", "continue"]);
  assert.match(relays[0].relay.basis, new RegExp(`^${NOT_RECORDED} \\(the action log starts `));
  assert.equal(relays[1].relay.basis, NOT_RECORDED);
  assert.match(relays[2].relay.basis, /^automatic: the action log shows an automatic answer for this session at .* \(auto-slice:continue\); the owner did not give it$/);
  assert.match(relays[3].relay.basis, /whether the owner gave it is not recorded$/);
  // A relay is the Supervisor's message. None of them is the owner's.
  assert.equal(bundle.transcript.ownerMessagesInTheRead, 1);
  assert.deepEqual(bundle.transcript.ownerLastMessages.map((message) => message.text), ["Clean up the onboarding emails."]);
  assert.ok(bundle.transcript.recent.messages.filter((message) => message.relay).every((message) => message.from === "supervisor"));
  assert.equal(bundle.transcript.clocks.ownerLastTyped.hoursAgo, 144);
  // The handle names the session without being its key.
  assert.equal(bundle.handle, stallHandle(SESSION_KEY));
  assert.match(bundle.handle, /^S-[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(bundle).includes(SESSION_KEY), false);
});

test("every string in a bundle goes through the product's secret redaction", async (t) => {
  const dir = tmp(t);
  const openAiKey = `sk-proj-${"a1B2c3D4".repeat(5)}`;
  const githubToken = `ghp_${"Zz9Yy8Xx7W".repeat(3)}`;
  const slackToken = `xoxb-${"1234567890-".repeat(3)}abcdef`;
  const file = writeCodex(dir, "secrets", [
    user(ago(3 * DAY), `Use this for the deploy: OPENAI_API_KEY=${openAiKey}`),
    agent(ago(3 * DAY - 60_000), `I pushed with ${githubToken} and it worked. Blocked on: a second approver.`),
    failed(ago(2 * DAY), `API Error: 401 Authorization: Bearer ${"t0k3nT0K3N".repeat(3)} was rejected`)
  ]);
  const key = "codex:secrets";
  const row = { key, kind: "codex", title: `Deploy with ${slackToken}`, state: "stopped", reason: `last error mentioned ${githubToken}`, meta: { file }, error: { kind: "auth", text: `Bearer ${"t0k3nT0K3N".repeat(3)}` } };
  const state = { questions: [{ id: "q1", threadKey: key, kind: "agent-ask", title: `Approve ${githubToken}?`, status: "resolved", answer: `use ${openAiKey}`, createdAt: ago(2 * DAY) }] };
  const actionLog = [{ id: "a1", playbook: "unblock-snag", threadKey: key, status: "blocked", detail: `refused: ${slackToken}`, at: ago(DAY) }];
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state, actionLog, snapshot: { threads: [row] } });
  const text = JSON.stringify(bundle);
  for (const secret of [openAiKey, githubToken, slackToken, "t0k3nT0K3N"]) assert.equal(text.includes(secret), false, `the bundle still holds ${secret.slice(0, 8)}…`);
  assert.match(bundle.transcript.ownerLastMessages[0].text, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(bundle.transcript.agentLastRealMessage.text, /I pushed with \[redacted\]/);
  assert.match(bundle.session.title, /Deploy with \[redacted\]/);
  assert.match(bundle.supervisorAlreadyTried.cards[0].ended, /answered: use \[redacted\]/);
  assert.match(bundle.supervisorAlreadyTried.messages[0].whyNotDelivered[0].reason, /refused: \[redacted\]/);
});

test("a key that sits where a long message is cut is redacted whole, not left as a piece", async (t) => {
  const dir = tmp(t);
  const key = `sk-proj-${"a1B2c3D4".repeat(5)}`;
  // The bundle keeps the first 2,400 characters of this message: the cut
  // would fall ten characters into the key.
  const report = `${"The export ran clean again today. ".repeat(100).slice(0, 2_389)} ${key} ${"Nothing else changed since. ".repeat(120)}`;
  const file = writeCodex(dir, "cut-key", [user(ago(3 * DAY), "Report on the export."), agent(ago(2 * DAY), report)]);
  const row = { key: "codex:cut-key", kind: "codex", title: "Export report", state: "idle-no-pr", meta: { file } };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir), state: {}, snapshot: { threads: [row] } });
  assert.match(bundle.transcript.agentLastRealMessage.text, /characters left out here/);
  assert.equal(JSON.stringify(bundle).includes("sk-proj"), false);
});

test("a long message is cut in its middle with a visible mark, and a long conversation says how many older messages are not shown", async (t) => {
  const dir = tmp(t);
  const longReport = `REPORT-START ${"The third warehouse table still differs by a few rows. ".repeat(600)} REPORT-END Blocked on: the owner's choice of cutover night.`;
  const messages = [user(ago(9 * DAY), `FIRST-REQUEST ${"Please move every nightly export job. ".repeat(400)} FIRST-REQUEST-END`)];
  for (let index = 0; index < 70; index += 1) {
    messages.push(agent(ago(8 * DAY - index * 60_000), `Checkpoint ${index}: ${"verified one more table against the old job. ".repeat(20)}`));
  }
  messages.push(user(ago(3 * DAY), "Anything left?"), agent(ago(3 * DAY - 60_000), longReport));
  const file = writeCodex(dir, "long", messages);
  const row = { key: "codex:long", kind: "codex", title: "Warehouse export", state: "needs-human", meta: { file } };
  const reader = readerFor(t, dir);
  const bundle = await buildStallEvidence(row, { now: NOW, reader, state: {}, snapshot: { threads: [row] } });

  assert.ok(JSON.stringify(bundle).length <= STALL_BUNDLE_CHARS, `the bundle is ${JSON.stringify(bundle).length} characters`);
  const last = bundle.transcript.agentLastRealMessage.text;
  assert.ok(last.length < longReport.length);
  assert.match(last, /^REPORT-START /);
  assert.match(last, /Blocked on: the owner's choice of cutover night\.$/);
  assert.match(last, /\n\[… [\d,]+ characters left out here …\]\n/);
  const first = bundle.transcript.ownerFirstMessage.text;
  assert.match(first, /^FIRST-REQUEST /);
  assert.match(first, /FIRST-REQUEST-END$/);
  assert.match(first, /characters left out here/);

  const stretch = bundle.transcript.recent;
  assert.ok(stretch.messages.length >= 2);
  assert.ok(stretch.olderMessagesNotShown > 0);
  assert.equal(stretch.reachesTheStartOfTheConversation, false);
  // The stretch ends on the conversation's last message, cut the same way.
  assert.equal(stretch.messages.at(-1).from, "agent");
  assert.match(stretch.messages.at(-1).text, /^REPORT-START [\s\S]*characters left out here[\s\S]*cutover night\.$/);
  assert.deepEqual(stretch.messages.at(-2), { from: "owner", at: ago(3 * DAY), text: "Anything left?" });
  // Every message the read kept is either shown or counted.
  const kept = (await readSessionFacts(row, reader)).recent.length;
  assert.ok(kept > stretch.messages.length && kept < messages.length, `the read kept ${kept} messages`);
  assert.equal(stretch.messages.length + stretch.olderMessagesNotShown, kept);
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
});

test("a bundle carries the pull request as last read, what the Supervisor already tried, how the session can be reached and its sibling sessions", async (t) => {
  const dir = tmp(t);
  const workingFolder = path.join(dir, "checkout");
  fs.mkdirSync(workingFolder);
  const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const paseoHome = writePaseoHome(dir, [
    {
      id: "closed-chat",
      messages: [user(ago(4 * DAY), "Get the export pull request merged."), agent(ago(3 * DAY), "Blocked on: an approving review from the owner.")],
      record: { provider: "codex", cwd: workingFolder, lastStatus: "closed", persistence: { sessionId } }
    },
    { id: "sibling-chat", messages: [user(ago(10 * DAY), "Review the export pull request."), agent(ago(9 * DAY), "Reviewed: two comments left.")], record: { cwd: path.join(dir, "gone") } }
  ]);
  const key = paseoKey("closed-chat");
  const pr = { ref: "acme/app#42", title: "Move the billing export", state: "OPEN", isDraft: false, head: "9f3c2ab", ci: { state: "FAILURE", failing: [{ name: "unit" }, "lint"], pending: [] }, mergeState: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" };
  const row = {
    key, kind: "paseo", title: "Billing export", repo: "acme/app", branch: "export", state: "infra-blocked", reason: "usage limit", route: "paseo-send", provider: "codex", model: "gpt-test", pr,
    paseoClosed: true, decision: { action: "wait", reason: "watch-only chat: the owner asked not to be interrupted" }, error: { kind: "usage-limit", text: "You've hit your usage limit.", resetAt: iso(NOW + 5 * HOUR) }
  };
  const sibling = { key: paseoKey("sibling-chat"), kind: "paseo", title: "Export review", state: "idle-no-pr", pr: { ref: "acme/app#42", state: "OPEN" } };
  const sameTitle = { key: "codex:missing", kind: "codex", title: "billing  export", state: "stopped" };
  const unrelated = { key: "codex:unrelated", kind: "codex", title: "Something else", state: "done" };
  const closedChat = "Paseo chat is active, closed, or unavailable";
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
  const snapshot = { at: ago(90 * 60_000), threads: [row, sibling, sameTitle, unrelated] };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, dir, { paseoHome }), state, actionLog, snapshot });

  assert.deepEqual(bundle.pullRequest, {
    ref: "acme/app#42", title: "Move the billing export", state: "OPEN", draft: false, head: "9f3c2ab", checks: "FAILURE", failingChecks: ["unit", "lint"],
    mergeable: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", mergedAt: null, readAt: snapshot.at
  });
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
  assert.deepEqual(reach.workingFolder, { path: workingFolder, exists: true });
  assert.equal(reach.watchOnly, true);
  assert.equal(reach.error.usageLimitResetsAt, iso(NOW + 5 * HOUR));
  assert.deepEqual(reach.model, { provider: "codex", model: "gpt-test", listedUnavailable: true, unavailableUntil: iso(NOW + 2 * HOUR), unavailableReason: "usage limit" });

  assert.equal(bundle.siblings.notShown, 0);
  assert.deepEqual(bundle.siblings.sessions.map((entry) => [entry.handle, entry.samePullRequest, entry.sameTitle, entry.state]), [
    [stallHandle(sibling.key), true, false, "idle-no-pr"],
    [stallHandle(sameTitle.key), false, true, "stopped"]
  ]);
  // A sibling's last real activity comes from its own transcript.
  assert.deepEqual(bundle.siblings.sessions[0].agentLastReallySpoke, { at: ago(9 * DAY), reliable: true });
  assert.match(bundle.siblings.sessions[1].transcript, /no transcript for this session was found/);
  assert.equal(bundle.session.supervisorState, "infra-blocked");
  assert.equal(JSON.stringify(bundle).includes(key), false);
});

test("a session with no readable transcript still gets a bundle that says so", async (t) => {
  const row = { key: "codex:nowhere", kind: "codex", title: "Lost session", state: "idle-no-pr" };
  const bundle = await buildStallEvidence(row, { now: NOW, reader: readerFor(t, tmp(t)), state: {}, snapshot: { threads: [row] } });
  assert.deepEqual(bundle.transcript, { unavailable: "no transcript for this session was found on this machine" });
  assert.equal(bundle.pullRequest, null);
  assert.equal(bundle.reach.routeNote, "The Supervisor has no way recorded to message this session.");
});

// ---------- the sessions the owner can see not moving ----------

test("the list holds the sessions the owner can see not moving, and says why every other row was left out", async (t) => {
  const dir = tmp(t);
  const stalled = [user(ago(3 * DAY), "Fix the signup form."), agent(ago(2 * DAY), "Blocked on: the owner's choice of copy.")];
  const codexRow = (name, messages, extra = {}, meta = {}) => ({ key: `codex:${name}`, kind: "codex", title: name, state: "idle-no-pr", lastAgentText: "text", meta: { file: writeCodex(dir, name, messages, meta) }, ...extra });
  const paseoHome = writePaseoHome(dir, [
    { id: "timeline-stalled", messages: stalled },
    { id: "started-by-an-agent", messages: stalled, record: { labels: { "paseo.parent-agent-id": "parent-1" } } }
  ]);
  const threads = [
    codexRow("stalled", stalled, { state: "needs-human" }),
    codexRow("watch-only", stalled, { decision: { action: "none", reason: "watch-only chat: reports only" } }),
    codexRow("finished-notice", stalled, { state: "stopped" }),
    codexRow("error-lines", [...stalled, failed(ago(DAY), "API Error: 503 auth_unavailable"), failed(ago(2 * HOUR), "API Error: 503 auth_unavailable")]),
    { key: paseoKey("timeline-stalled"), kind: "paseo", title: "timeline-stalled", state: "pr-not-ready", lastAgentText: "text", pr: { ref: "acme/app#7", state: "OPEN" } },
    // The owner typed, and only error lines ever came back.
    codexRow("never-answered", [user(ago(3 * DAY), "Fix the signup form."), failed(ago(3 * DAY - 60_000), "API Error: 400 unknown provider for model x")], { lastAgentText: "API Error: 400 unknown provider for model x" }),

    codexRow("running", stalled, { state: "running" }),
    codexRow("agent-running", stalled, { agentStatus: "running" }),
    codexRow("done-and-quiet", stalled, { state: "done", watch: { group: "quiet" } }),
    codexRow("recovery", stalled, { title: "[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed] Fix the signup form." }),
    codexRow("sub-agent", stalled, {}, { source: { subagent: { thread_spawn: { parent_thread_id: "p" } } } }),
    { key: paseoKey("started-by-an-agent"), kind: "paseo", title: "started-by-an-agent", state: "idle-no-pr", lastAgentText: "text" },
    codexRow("supervisor-only", [user(ago(3 * DAY), "[OpenAGI supervisor] Automatic provider failover: continuing \"Signup form\" on codex."), agent(ago(2 * DAY), "Continuing.")]),
    codexRow("owner-long-ago", [user(ago(20 * DAY), "Fix the signup form."), agent(ago(19 * DAY), "Done.")]),
    codexRow("agent-spoke-today", [user(ago(3 * DAY), "Fix the signup form."), agent(ago(2 * HOUR), "Still working on it.")]),
    codexRow("no-agent-text", [user(ago(3 * DAY), "Fix the signup form.")], { lastAgentText: "" }),
    { key: "codex:no-transcript", kind: "codex", title: "no-transcript", state: "idle-no-pr", lastAgentText: "text" },
    { key: "coding:chat_1", kind: "coding", title: "native chat", state: "idle-no-pr", lastAgentText: "text" }
  ];
  const state = {
    questions: [
      { id: "q1", threadKey: "codex:finished-notice", kind: "completed", status: "open" },
      { id: "q2", threadKey: "codex:stalled", kind: "agent-ask", status: "open" },
      { id: "q3", threadKey: "codex:stalled", kind: "completed", status: "resolved" }
    ]
  };
  const reader = readerFor(t, dir, { paseoHome });
  const context = { now: NOW, reader, state };
  const list = await listOwnerVisibleStalls({ threads }, context);

  assert.deepEqual(list.stalls.map((entry) => entry.title).sort(), ["error-lines", "finished-notice", "never-answered", "stalled", "timeline-stalled", "watch-only"]);
  const named = Object.fromEntries(list.stalls.map((entry) => [entry.title, entry]));
  assert.deepEqual(
    { ...named.stalled, key: undefined, transcriptBytes: undefined },
    {
      handle: stallHandle("codex:stalled"), key: undefined, title: "stalled", state: "needs-human", kind: "codex", hoursSinceOwnerTyped: 72, hoursSinceAgentReallySpoke: 48,
      agentClockReliable: true, endsOnProviderError: false, watchOnly: false, openCards: ["agent-ask"], onlyNoticeCardsOpen: false, pullRequest: null, transcriptBytes: undefined
    }
  );
  assert.equal(named["watch-only"].watchOnly, true);
  assert.deepEqual([named["finished-notice"].openCards, named["finished-notice"].onlyNoticeCardsOpen], [["completed"], true]);
  // The silence is measured from the agent's last real message, not from
  // the error line written two hours ago.
  assert.deepEqual([named["error-lines"].endsOnProviderError, named["error-lines"].hoursSinceAgentReallySpoke], [true, 48]);
  assert.deepEqual([named["never-answered"].endsOnProviderError, named["never-answered"].hoursSinceAgentReallySpoke], [true, null]);
  assert.deepEqual(named["timeline-stalled"].pullRequest, { ref: "acme/app#7", state: "OPEN" });
  assert.deepEqual(list.leftOut, {
    running: 2,
    "recorded as done and quiet": 1,
    "a recovery thread the Supervisor started": 1,
    "a sub-agent": 2,
    "no message typed by the owner": 1,
    "the owner last typed more than 14 days ago": 1,
    "the agent spoke within the last 24 hours": 1,
    "no agent text": 1,
    "no transcript could be read": 2
  });
  assert.equal(list.cost.rows, threads.length);

  // A second pass re-reads nothing: every reading is still good for its
  // file's size and modification time.
  const read = list.cost.transcriptFilesRead;
  assert.ok(read >= 9, `the first pass read ${read} files`);
  const warm = await listOwnerVisibleStalls({ threads }, context);
  assert.deepEqual(warm.stalls, list.stalls);
  assert.deepEqual([warm.cost.transcriptFilesRead, warm.cost.paseoTimelinesRead, warm.cost.bytesRead], [0, 0, 0]);
  assert.equal(warm.cost.readingsFromCache, read + list.cost.paseoTimelinesRead);

  // The agent speaks again in one session: only that file is read again,
  // and the session leaves the list.
  fs.appendFileSync(threads[0].meta.file, `${codexLine(agent(ago(HOUR), "The copy is in. Done."))}\n`);
  const after = await listOwnerVisibleStalls({ threads }, context);
  assert.equal(after.cost.transcriptFilesRead, 1);
  assert.equal(after.stalls.some((entry) => entry.title === "stalled"), false);
  assert.equal(after.leftOut["the agent spoke within the last 24 hours"], 2);
});

test("a session whose owner message carries only an import time is left out of the list, because when the owner typed is not known", async (t) => {
  const dir = tmp(t);
  const importedAt = "2026-12-14T01:48:29.738Z";
  const paseoHome = writePaseoHome(dir, [{ id: "imported", messages: [user(importedAt, "Fix the calendar sync."), agent(importedAt, "The sync is fixed.")] }]);
  const list = await listOwnerVisibleStalls(
    { threads: [{ key: paseoKey("imported"), kind: "paseo", title: "imported", state: "idle-no-pr", lastAgentText: "text" }] },
    { now: NOW, reader: readerFor(t, dir, { paseoHome }), state: {} }
  );
  assert.deepEqual(list.stalls, []);
  assert.deepEqual(list.leftOut, { "the owner's last message cannot be dated (its time is an import time)": 1 });
});
