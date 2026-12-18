// Reading a session's records for the stalled-session evidence: a Codex
// rollout or a Claude project file of any size in bounded pieces that give
// the event loop a turn, a Paseo timeline with what each row proves about
// its sender, and the readings kept on disk between restarts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createReadingStore, isProviderErrorLine, middleCut, paseoStatements, readPaseoTimeline, readTranscriptFile, startOmitted } from "../src/fleet/stall-transcripts.js";
import {
  API_ID, DAY, HOUR, MIB, NOW, agent, ago, boxId, claudeLine, codexLine, codexMeta, codexToolOutput, failed, iso, tmp, user, writeClaude, writeCodex, writePaseoHome
} from "./support/stall-fixtures.js";

const texts = (messages) => messages.map((message) => message.text);
const wishes = (read) => [...read.olderWishes, ...read.tail.filter((message) => message.wish)];

// ---------- a file of any size ----------

// More than 20 MB: the first request at the head, 10 MB of tool output, an
// exchange from 20 days ago and the last three requests, then 17 MB more of
// tool output with the agent's messages in it. Written in pieces so the test
// never holds the file.
function writeHugeCodex(dir) {
  const file = path.join(dir, "huge.jsonl");
  const fd = fs.openSync(file, "w");
  const put = (line) => fs.writeSync(fd, `${line}\n`);
  const filler = codexToolOutput(256 * 1024);
  put(codexMeta());
  put(codexLine(user(ago(40 * DAY), "The very first request: move the billing export.")));
  put(codexLine(agent(ago(40 * DAY - 60_000), "Starting on the export.")));
  for (let index = 0; index < 40; index += 1) put(filler);
  put(codexLine(user(ago(20 * DAY), "An older request: also move the invoices.")));
  put(codexLine(agent(ago(20 * DAY - 60_000), "The invoices are moved.")));
  put(codexLine(user(ago(4 * DAY), "First of the last three.")));
  put(codexLine(user(ago(4 * DAY - 60_000), "Second of the last three.")));
  put(codexLine(user(ago(4 * DAY - 120_000), "The last thing that was asked.")));
  for (let index = 0; index < 68; index += 1) {
    put(filler);
    put(codexLine(agent(ago(3 * DAY - index * 60_000), `Progress note ${index}: still verifying row counts.`)));
  }
  put(codexLine(agent(ago(2 * DAY), "Blocked on: the owner's go-ahead for the production cutover.")));
  fs.closeSync(fd);
  return file;
}

test("a transcript of more than 20 MB is read in bounded pieces from both ends, giving the event loop a turn between pieces", async (t) => {
  const file = writeHugeCodex(tmp(t));
  const size = fs.statSync(file).size;
  assert.ok(size > 20 * MIB, `the generated file is ${size} bytes`);

  let turns = 0;
  const read = await readTranscriptFile(file, "codex", { pause: async () => { turns += 1; } });
  assert.equal(read.available, true);
  // The last user-side messages are 17 MB before the end of the file.
  assert.deepEqual(texts(wishes(read)), ["First of the last three.", "Second of the last three.", "The last thing that was asked."]);
  // The last one carries the agent's reply that followed it.
  assert.equal(wishes(read).at(-1).reply.first.text, "Progress note 0: still verifying row counts.");
  // The backward read stopped at the exchange from 20 days ago: by then it
  // had covered the 14 days the stall list looks at. That is 10 MB short of
  // the start; the first message came from a separate read of the head.
  assert.equal(read.scan.tailStoppedBy, "enough");
  assert.equal(read.scan.readWholeTranscript, false);
  assert.equal(read.scan.searchComplete, true);
  assert.ok(read.scan.bytesRead < size - 6 * MIB, `read ${read.scan.bytesRead} of ${size} bytes`);
  assert.equal(read.first.text, "The very first request: move the billing export.");
  assert.equal(read.first.reply.first.text, "Starting on the export.");
  assert.equal(read.firstKnown, true);
  assert.equal(read.agentLastReal.text, "Blocked on: the owner's go-ahead for the production cutover.");
  assert.equal(read.cwd, "/work/app");
  assert.deepEqual(read.session.openedBy, { by: "the Codex terminal app", person: true });
  // One megabyte a piece: the reader asked for a turn before each.
  assert.ok(turns >= 17, `the read gave the event loop ${turns} turns`);

  // A shallow read wants only the agent's last real message.
  const shallow = await readTranscriptFile(file, "codex", { depth: "shallow" });
  assert.equal(shallow.agentLastReal.text, "Blocked on: the owner's go-ahead for the production cutover.");
  assert.ok(shallow.scan.bytesRead <= 2 * MIB, `the shallow read took ${shallow.scan.bytesRead} bytes`);
  assert.equal(shallow.scan.searchComplete, false);
});

test("a read that runs out of its budget says so, and what it did not reach is unknown, not absent", async (t) => {
  const file = writeHugeCodex(tmp(t));
  const bounded = await readTranscriptFile(file, "codex", { maxBytes: 2 * MIB });
  assert.equal(bounded.scan.tailStoppedBy, "the byte budget");
  assert.equal(bounded.scan.searchComplete, false);
  assert.ok(bounded.scan.bytesRead <= 4 * MIB, `read ${bounded.scan.bytesRead} bytes`);
  assert.deepEqual(wishes(bounded), []);
  // The head is still read, and the agent's last message was near the end.
  assert.equal(bounded.first.text, "The very first request: move the billing export.");
  assert.equal(bounded.agentLastReal.text, "Blocked on: the owner's go-ahead for the production cutover.");

  // A clock that has already run out stops the read before its first piece.
  let tick = 0;
  const outOfTime = await readTranscriptFile(file, "codex", { maxMs: 5, clock: () => (tick += 10) });
  assert.equal(outOfTime.scan.tailStoppedBy, "the time budget");
  assert.equal(outOfTime.scan.tailBytesRead, 0);
  assert.equal(outOfTime.scan.searchComplete, false);

  // A small file read to its start has searched everything there is.
  const small = await readTranscriptFile(writeCodex(tmp(t), "small", [agent(ago(DAY), "Nothing was asked here.")]), "codex");
  assert.deepEqual([small.scan.readWholeTranscript, small.scan.searchComplete, wishes(small).length, small.first], [true, true, 0, null]);
  assert.equal(small.firstKnown, true);
});

test("a file that shrinks while it is read stops the read; nothing is taken from memory the read did not fill", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "shrinking.jsonl");
  const lines = [codexMeta(), codexLine(user(ago(3 * DAY), "Start the migration."))];
  for (let index = 0; index < 12; index += 1) lines.push(codexToolOutput(256 * 1024), codexLine(agent(ago(2 * DAY - index * 60_000), `Step ${index} is done.`)));
  fs.writeFileSync(file, lines.join("\n") + "\n");
  assert.ok(fs.statSync(file).size > 3 * MIB);
  // The first megabyte is read; before the second the file is cut short.
  let turns = 0;
  const read = await readTranscriptFile(file, "codex", { pause: async () => { turns += 1; if (turns === 2) fs.truncateSync(file, 4_096); } });
  assert.equal(read.available, true);
  assert.equal(read.scan.tailStoppedBy, "the file changing while it was read");
  assert.equal(read.scan.searchComplete, false);
  // Every message kept is one the file really held.
  assert.ok(read.tail.length >= 1);
  for (const message of read.tail) assert.match(message.text, /^Step \d+ is done\.$/);
  assert.equal(read.agentLastReal.text, "Step 11 is done.");
  assert.equal(read.scan.linesNotParsed, 0);
});

test("a transcript whose JSON is written with spaces is read the same as a compact one, long lines too", async (t) => {
  const dir = tmp(t);
  const spaced = (value) => JSON.stringify(value, null, 1).replace(/\n\s*/g, " ");
  const long = `Here is the whole specification. ${"Every nightly job moves to the new warehouse. ".repeat(2_000)}`;
  assert.ok(long.length > 64 * 1024);

  const codex = path.join(dir, "spaced-codex.jsonl");
  fs.writeFileSync(codex, [
    spaced({ timestamp: ago(30 * DAY), type: "session_meta", payload: { id: "s", cwd: "/work/app", originator: "codex-tui", source: "cli" } }),
    spaced({ timestamp: ago(3 * DAY), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: long }] } }),
    spaced({ timestamp: ago(3 * DAY - 60_000), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Understood. ${long}` }] } }),
    spaced({ timestamp: ago(2 * DAY), type: "event_msg", payload: { type: "agent_message", message: "All jobs are moved." } })
  ].join("\n") + "\n");
  assert.match(fs.readFileSync(codex, "utf8").slice(0, 200), /"type": "session_meta"/);
  const fromCodex = await readTranscriptFile(codex, "codex");
  assert.match(fromCodex.first.text, /^Here is the whole specification\./);
  assert.equal(fromCodex.counts.messages, 3);
  assert.equal(fromCodex.agentLastReal.text, "All jobs are moved.");
  assert.equal(fromCodex.session.openedBy.person, true);

  const claude = path.join(dir, "spaced-claude.jsonl");
  fs.writeFileSync(claude, [
    spaced({ type: "user", message: { role: "user", content: long }, timestamp: ago(3 * DAY), cwd: "/work/app" }),
    spaced({ type: "user", message: { role: "user", content: [{ tool_use_id: "t1", type: "tool_result", content: "y".repeat(100 * 1024) }] }, timestamp: ago(3 * DAY) }),
    spaced({ type: "assistant", message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: `Understood. ${long}` }] }, timestamp: ago(2 * DAY) })
  ].join("\n") + "\n");
  const fromClaude = await readTranscriptFile(claude, "claude");
  assert.match(fromClaude.first.text, /^Here is the whole specification\./);
  // A tool result is under the user role in the file and is not a message.
  assert.deepEqual([fromClaude.counts.userSide, fromClaude.counts.agent], [1, 1]);
  assert.match(fromClaude.agentLastReal.text, /moves to the new warehouse\.$/);
});

// ---------- the agent's last real message ----------

test("provider error lines after the agent's last real message are kept apart from it", async (t) => {
  const messages = [
    user(ago(6 * DAY), "Ship the release notes page."),
    agent(ago(5 * DAY), "Blocked on: the owner's approval of the release date."),
    failed(ago(4 * DAY), "API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-test)"),
    failed(ago(3 * DAY), "API Error: 400 unknown provider for model claude-test"),
    failed(ago(2 * DAY), "API Error: 400 unknown provider for model claude-test")
  ];
  const dir = tmp(t);
  for (const read of [await readTranscriptFile(writeCodex(dir, "errors", messages), "codex"), await readTranscriptFile(writeClaude(dir, "errors-claude", messages), "claude")]) {
    assert.equal(read.agentLastReal.text, "Blocked on: the owner's approval of the release date.", read.source);
    assert.equal(read.agentLastReal.at, ago(5 * DAY), read.source);
    assert.deepEqual([read.errorsAfter.count, read.errorsAfter.firstAt, read.errorsAfter.last.at], [3, ago(4 * DAY), ago(2 * DAY)], read.source);
    assert.equal(read.errorsAfter.last.text, "API Error: 400 unknown provider for model claude-test", read.source);
    assert.deepEqual(read.tail.map((message) => message.side), ["user", "agent", "error", "error", "error"], read.source);
    // The request got one reply and then only error lines.
    assert.deepEqual([read.tail[0].reply.first.text, read.tail[0].reply.providerErrors], ["Blocked on: the owner's approval of the release date.", 3], read.source);
  }
});

test("a line is a provider error by how it opens, and an agent's own sentence about an error is not one", () => {
  for (const line of [
    "API Error: 503 auth_unavailable: no auth available",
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

test("a message an agent sends to another session is not its last real message, and a question it puts to the owner is", async (t) => {
  const dir = tmp(t);
  const toolUse = (at, name, input) => JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-test", content: [{ type: "tool_use", id: "t1", name, input }] }, timestamp: at });
  const file = path.join(dir, "ack.jsonl");
  fs.writeFileSync(file, [
    claudeLine(user(ago(4 * DAY), "Audit the signup flow.")),
    claudeLine(agent(ago(3 * DAY), "The audit is finished: two findings, both in the report.")),
    // An acknowledgement to another session's socket, a day later.
    toolUse(ago(2 * DAY), "SendMessage", { to: "uds:/tmp/claude/sessions/other.sock", message: "Ack from the signup audit session: received your note." }),
    // What Claude Code writes where the agent had nothing to say.
    JSON.stringify({ type: "assistant", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] }, timestamp: ago(DAY) })
  ].join("\n") + "\n");
  const read = await readTranscriptFile(file, "claude");
  assert.equal(read.agentLastReal.text, "The audit is finished: two findings, both in the report.");
  assert.equal(read.agentLastReal.at, ago(3 * DAY));
  assert.equal(read.errorsAfter, null);
  assert.equal(read.counts.agent, 1);

  fs.appendFileSync(file, `${toolUse(ago(12 * HOUR), "AskUserQuestion", { questions: [{ question: "Which finding should I fix first?", options: [{ label: "The redirect" }, { label: "The form" }] }] })}\n`);
  const asked = await readTranscriptFile(file, "claude");
  assert.match(asked.agentLastReal.text, /Which finding should I fix first\?/);
  assert.equal(asked.agentLastReal.at, ago(12 * HOUR));
});

// ---------- one message recorded more than once ----------

const codexItem = (at, role, text, madeMs = null, kinds = ["user.text"]) => JSON.stringify({
  timestamp: at,
  type: "response_item",
  payload: {
    type: "message",
    role,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    ...(madeMs ? { internal_chat_message_metadata_passthrough: { create_time: madeMs / 1000, ...(role === "user" ? { content_item_kinds: kinds } : {}) } } : {})
  }
});
const codexEvent = (at, type, fields) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type, ...fields } });

test("one message a Codex rollout records twice is one message, timed when Codex says it was made", async (t) => {
  const made = NOW - 3 * DAY;
  const file = path.join(tmp(t), "twice.jsonl");
  fs.writeFileSync(file, [
    codexMeta(),
    // The response item carries the attachment's tag after the words and the
    // moment the message was made; the event carries the words alone.
    codexItem(iso(made + 400), "user", "will this fix it:\n<image name=[Image #1] path=/tmp/shot.png>\n</image>", made),
    codexEvent(iso(made + 404), "user_message", { message: "will this fix it:" }),
    // What Codex injects under the user role is not a message.
    codexItem(iso(made + 500), "user", "# AGENTS.md instructions\nAlways run the tests.", made, ["agents_md.instructions"]),
    codexLine(agent(iso(made + 60_000), "Yes: the patch covers that case.")),
    // The turn's closing summary repeats the last message ten minutes later.
    codexEvent(iso(made + 660_000), "task_complete", { last_agent_message: "Yes: the patch covers that case." })
  ].join("\n") + "\n");
  const read = await readTranscriptFile(file, "codex");
  assert.deepEqual(read.tail.map((message) => [message.side, message.marks?.opening ?? null]), [["user", "plain"], ["user", "insert"], ["agent", null]]);
  assert.equal(read.tail[0].at, iso(made));
  assert.match(read.tail[0].text, /^will this fix it:/);
  // The summary is the message itself, at the message's own time.
  assert.equal(read.counts.agent, 1);
  assert.equal(read.agentLastReal.at, iso(made + 60_000));
});

test("the same words sent again are separate messages: a fold takes one second record of a message and never chains", async (t) => {
  const start = NOW - 3 * DAY;
  const file = path.join(tmp(t), "repeats.jsonl");
  fs.writeFileSync(file, [
    codexMeta(),
    // Three times "continue" within two seconds, each in the same record form.
    codexEvent(iso(start), "user_message", { message: "continue" }),
    codexEvent(iso(start + 700), "user_message", { message: "continue" }),
    codexEvent(iso(start + 1_400), "user_message", { message: "continue" }),
    codexLine(agent(iso(start + 60_000), "Continuing with the export.")),
    // Item, event, item, each within two seconds of the one before: the
    // first two are one message, the third is a new one.
    codexItem(iso(start + HOUR), "user", "status?"),
    codexEvent(iso(start + HOUR + 500), "user_message", { message: "status?" }),
    codexItem(iso(start + HOUR + 1_500), "user", "status?"),
    // The same words in two record forms an hour apart are two messages.
    codexItem(iso(start + 2 * HOUR), "assistant", "Still running."),
    codexEvent(iso(start + 3 * HOUR), "agent_message", { message: "Still running." })
  ].join("\n") + "\n");
  const read = await readTranscriptFile(file, "codex");
  assert.deepEqual(read.tail.map((message) => [message.text, message.at]), [
    ["continue", iso(start)],
    ["continue", iso(start + 700)],
    ["continue", iso(start + 1_400)],
    ["Continuing with the export.", iso(start + 60_000)],
    // Two messages, however the three records pair up.
    ["status?", iso(start + HOUR)],
    ["status?", iso(start + HOUR + 1_500)],
    ["Still running.", iso(start + 2 * HOUR)],
    ["Still running.", iso(start + 3 * HOUR)]
  ]);
  assert.deepEqual([read.counts.userSide, read.counts.agent], [5, 3]);
});

test("a resumed Codex rollout stamps every replayed row with the moment of the replay, and the real times are kept", async (t) => {
  const replayedAt = ago(2 * HOUR);
  const file = path.join(tmp(t), "resumed.jsonl");
  fs.writeFileSync(file, [
    codexMeta(),
    codexItem(replayedAt, "user", "Draft the investor update.", NOW - 9 * DAY),
    codexItem(replayedAt, "assistant", "The draft is in docs/update.md.", NOW - 9 * DAY + 60_000)
  ].join("\n") + "\n");
  const read = await readTranscriptFile(file, "codex");
  assert.equal(read.first.at, ago(9 * DAY));
  assert.equal(read.agentLastReal.at, ago(9 * DAY - 60_000));
});

test("a read taken as of a past moment leaves out every later message", async (t) => {
  const file = writeCodex(tmp(t), "later", [
    user(ago(3 * DAY), "Start the migration."),
    agent(ago(3 * DAY - 60_000), "The migration is staged."),
    user(iso(NOW + HOUR), "Thanks, go ahead."),
    agent(iso(NOW + 2 * HOUR), "Done: the migration ran.")
  ]);
  const asOf = await readTranscriptFile(file, "codex", { until: NOW });
  assert.deepEqual(texts(wishes(asOf)), ["Start the migration."]);
  assert.equal(asOf.agentLastReal.text, "The migration is staged.");
  assert.equal((await readTranscriptFile(file, "codex")).agentLastReal.text, "Done: the migration ran.");
});

// ---------- what a Claude row says about its sender ----------

test("a prompt queued while a Claude agent was busy is read, with what the row says about where it came from", async (t) => {
  const queued = (at, prompt, extra = {}) => JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt, ...extra }, timestamp: at, entrypoint: "sdk-cli" });
  const file = path.join(tmp(t), "queued.jsonl");
  fs.writeFileSync(file, [
    claudeLine(user(ago(5 * DAY), "Rebuild the pricing page.", { row: { entrypoint: "cli", promptSource: "user" } })),
    claudeLine(agent(ago(5 * DAY - 60_000), "Starting on the pricing page.")),
    // Never written again as a user row: this is the only record of it.
    queued(ago(4 * DAY), "Also change the headline to the new tagline."),
    queued(ago(4 * DAY - 30_000), [{ type: "text", text: "And keep the old footer." }], { origin: { kind: "human" } }),
    // A queued notification is not a prompt.
    queued(ago(4 * DAY - 40_000), "<task-notification><status>completed</status></task-notification>", { origin: { kind: "task-notification" } }),
    JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "bash", prompt: "ls" }, timestamp: ago(4 * DAY - 50_000) }),
    claudeLine(agent(ago(4 * DAY - 120_000), "The headline is changed and the footer kept."))
  ].join("\n") + "\n");
  const read = await readTranscriptFile(file, "claude");
  assert.deepEqual(texts(wishes(read)), ["Rebuild the pricing page.", "Also change the headline to the new tagline.", "And keep the old footer."]);
  const [typed, queuedPlain, queuedHuman] = wishes(read);
  assert.deepEqual(typed.row, { entrypoint: "cli", promptSource: "user" });
  assert.deepEqual(queuedPlain.row, { entrypoint: "sdk-cli", queued: true });
  assert.deepEqual(queuedHuman.row, { entrypoint: "sdk-cli", origin: "human", queued: true });
  assert.equal(queuedHuman.reply.first.text, "The headline is changed and the footer kept.");
  // The notification is kept as an insert, and the shell command is not a message.
  assert.deepEqual(read.tail.filter((message) => message.side === "user").map((message) => message.marks.opening), ["plain", "plain", "plain", "insert"]);
});

// ---------- a Paseo timeline ----------

function timelineOf(t, paseoHome, agentId, options) {
  const db = new DatabaseSync(path.join(paseoHome, "paseo.db"), { readOnly: true });
  t.after(() => { try { db.close(); } catch { /* closed by the test */ } });
  return readPaseoTimeline(paseoStatements(db), agentId, options);
}

test("a Paseo row says how its message was sent: the app's message box, a program, an automatic resume, or nothing", (t) => {
  const dir = tmp(t);
  const typedAt = NOW - 3 * DAY;
  const paseoHome = writePaseoHome(dir, [{
    id: "senders",
    messages: [
      user(iso(typedAt + 900), "Fix the calendar sync.", { id: boxId(typedAt) }),
      agent(ago(3 * DAY - 60_000), "On it."),
      user(ago(2 * DAY), "Please post a status update.", { id: API_ID }),
      user(ago(2 * DAY - 60_000), "Resume working.", { id: "auto-resume:7" }),
      user(ago(2 * DAY - 120_000), "And the invites too."),
      user(ago(2 * DAY - 180_000), "One more thing.", { id: `draft_${boxId(typedAt + 5_000)}` }),
      agent(ago(2 * DAY - 240_000), "The sync is fixed and verified on staging.")
    ]
  }]);
  const read = timelineOf(t, paseoHome, "senders");
  assert.equal(read.available, true);
  assert.deepEqual(read.tail.filter((message) => message.side === "user").map((message) => message.paseo), ["message-box", "api", "auto-resume", "none", "message-box"]);
  // The message box writes the moment of typing into its id.
  assert.equal(read.tail[0].boxAt, iso(typedAt));
  assert.equal(read.first.text, "Fix the calendar sync.");
  assert.deepEqual([read.scan.messagesInTimeline, read.scan.readWholeTranscript, read.scan.searchComplete], [7, true, true]);
  assert.equal(read.agentLastReal.text, "The sync is fixed and verified on staging.");

  // An older Paseo has no client message id column: every row reads as "none".
  const legacy = writePaseoHome(path.join(dir, "legacy"), [{ id: "old", messages: [user(ago(3 * DAY), "Fix the calendar sync."), agent(ago(2 * DAY), "Fixed.")] }], { clientIds: false });
  assert.deepEqual(timelineOf(t, legacy, "old").tail.map((message) => message.paseo ?? null), ["none", null]);
  assert.equal(timelineOf(t, legacy, "nobody").reason, "Paseo holds no timeline for this agent");
});

test("a stamp that many rows of one timeline share is the time of an import and is marked unreliable", (t) => {
  const dir = tmp(t);
  const importedAt = "2026-12-08T08:00:00.000Z";
  const paseoHome = writePaseoHome(dir, [
    { id: "imported", messages: [user(importedAt, "Fix the calendar sync.", { id: boxId(NOW - 20 * DAY) }), agent(importedAt, "The sync is fixed."), user(ago(2 * DAY), "Thanks. Now the invites."), agent(ago(2 * DAY - 60_000), "The invites are fixed too.")] },
    { id: "live", messages: [user(ago(3 * DAY), "Fix the calendar sync."), agent(ago(3 * DAY - 60_000), "The sync is fixed.")] }
  ]);
  const imported = timelineOf(t, paseoHome, "imported");
  assert.deepEqual(imported.tail.map((message) => message.clockReliable ?? true), [false, false, true, true]);
  // The row still carries when its message was typed, in the message box id.
  assert.equal(imported.tail[0].boxAt, ago(20 * DAY));
  assert.deepEqual(timelineOf(t, paseoHome, "live").tail.map((message) => message.clockReliable ?? true), [true, true]);
});

test("the first message of a long Paseo timeline is looked for from its start, and an old request carries the reply that followed it", (t) => {
  const dir = tmp(t);
  const messages = [user(ago(30 * DAY), "The opening request: build the importer."), agent(ago(30 * DAY - 60_000), "Starting on the importer.")];
  // More user rows than three pages of the timeline hold.
  for (let index = 0; index < 700; index += 1) {
    const at = NOW - 29 * DAY + index * 30 * 60_000;
    messages.push(user(iso(at), `Follow-up ${index}: adjust column ${index}.`), agent(iso(at + 60_000), `Column ${index} is adjusted.`));
  }
  const paseoHome = writePaseoHome(dir, [{ id: "long", messages }]);
  const read = timelineOf(t, paseoHome, "long");
  assert.equal(read.first.text, "The opening request: build the importer.");
  assert.equal(read.first.reply.first.text, "Starting on the importer.");
  assert.equal(read.firstKnown, true);
  assert.equal(read.scan.messagesInTimeline, 1_402);
  assert.equal(read.scan.readWholeTranscript, false);
  // A request from before the recent stretch is kept with the agent's reply.
  assert.ok(read.olderWishes.length >= 3);
  for (const wish of read.olderWishes) {
    const number = /^Follow-up (\d+):/.exec(wish.text)[1];
    assert.equal(wish.reply.first.text, `Column ${number} is adjusted.`);
  }
  assert.equal(read.agentLastReal.text, "Column 699 is adjusted.");
});

test("a Paseo timeline holds a long agent message in pieces", (t) => {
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
  assert.equal(timelineOf(t, paseoHome, "pieces").agentLastReal.text, "The incident began at 02:10 and ended at 02:45.");
  assert.equal(timelineOf(t, paseoHome, "empty").reason, "Paseo holds no messages of this agent's timeline");
});

// ---------- kept texts ----------

test("a long text is cut where no token is cut in two, and only when the cut leaves out at least twice what its own mark adds", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  // The wanted place falls inside the id, wherever in it: the cut moves to
  // the white space beside it, in a middle cut and in a cut of the start.
  for (let lead = 590; lead <= 630; lead += 4) {
    const text = `${"word ".repeat(200).slice(0, lead)} ${id} ${"tail ".repeat(200)}`;
    const middle = middleCut(text, 1_000);
    assert.match(middle, /\n\[… [\d,]+ characters left out here …\]\n/);
    assert.ok(middle.includes(id) || !/[0-9a-f]{4}-[0-9a-f]{4}|70867728950e|0f8fad5b/.test(middle), `a piece of the id is left with ${lead} characters before it`);
    const end = startOmitted(text, text.length - lead - 20);
    assert.ok(end.includes(id) || !/[0-9a-f]{4}-[0-9a-f]{4}|70867728950e|0f8fad5b/.test(end), `a piece of the id is left at the start with ${lead} characters before it`);
  }
  // With no white space near, the cut falls beside the id, not inside it.
  const path = `${"a/".repeat(400)}${id}/${"b/".repeat(400)}`;
  const cut = middleCut(path, 1_000);
  assert.ok(cut.includes(id) || !cut.includes(id.slice(0, 8)) && !cut.includes(id.slice(-12)));

  // The mark says how much is gone, and what is kept is the text's own.
  const long = "The export ran clean. ".repeat(200);
  const shown = middleCut(long, 1_000);
  const [, said] = /… ([\d,]+) characters left out here …/.exec(shown);
  const [head, tail] = shown.split(/\n\[… [\d,]+ characters left out here …\]\n/);
  assert.ok(long.startsWith(head) && long.trimEnd().endsWith(tail.trimEnd()));
  assert.ok(Number(said.replace(/,/g, "")) > 3_000);

  // A text a few characters over its bound is left whole: a mark longer
  // than what it replaces saves nothing and hides something.
  const barely = `${"The export ran clean. ".repeat(46)}Done.`;
  assert.ok(barely.length > 1_000 && barely.length < 1_030);
  assert.equal(middleCut(barely, 1_000), barely);
  assert.equal(startOmitted(barely, 1_000), barely);
  // So is one whose cut would save less than the mark is long.
  const alittle = `${"The export ran clean. ".repeat(48)}Done.`;
  assert.equal(alittle.length, 1_061);
  assert.equal(middleCut(alittle, 1_000), alittle);
  assert.equal(startOmitted(alittle, 1_000), alittle);
  // From twice the mark on, the cut is made.
  assert.match(middleCut(`${alittle}${"The export ran clean. ".repeat(3)}`, 1_000), /\n\[… 1\d\d characters left out here …\]\n/);
  assert.equal(middleCut("short", 1_000), "short");
  const ended = startOmitted(long, 1_000);
  assert.match(ended, /^\[… the first [\d,]+ characters of this message are not shown …\]\n/);
  assert.ok(long.endsWith(ended.slice(ended.indexOf("\n") + 1)));
});

// ---------- readings kept on disk ----------

test("readings are kept on disk in a private, bounded folder and are good only for the stamp they were taken at", (t) => {
  const dataDir = tmp(t);
  const store = createReadingStore(dataDir);
  assert.equal(createReadingStore(null), null);
  const reading = { source: "codex-rollout", available: true, tail: [{ side: "agent", text: "Done." }] };
  assert.equal(store.set("file:/work/a.jsonl", "10:1", reading), true);
  assert.deepEqual(store.get("file:/work/a.jsonl", "10:1"), reading);
  // The file changed since: the reading no longer stands.
  assert.equal(store.get("file:/work/a.jsonl", "11:2"), null);
  assert.equal(store.get("file:/work/b.jsonl", "10:1"), null);
  // Neither does one kept by another version of the reader, whose marks and
  // cuts are not this one's: the transcript is read again.
  const [kept] = fs.readdirSync(store.dir);
  const entry = JSON.parse(fs.readFileSync(path.join(store.dir, kept), "utf8"));
  assert.equal(Number.isInteger(entry.format), true);
  fs.writeFileSync(path.join(store.dir, kept), JSON.stringify({ ...entry, format: entry.format - 1 }), { mode: 0o600 });
  assert.equal(store.get("file:/work/a.jsonl", "10:1"), null);
  const { format, ...unversioned } = entry;
  fs.writeFileSync(path.join(store.dir, kept), JSON.stringify(unversioned), { mode: 0o600 });
  assert.equal(store.get("file:/work/a.jsonl", "10:1"), null);
  assert.equal(store.set("file:/work/a.jsonl", "10:1", reading), true);

  // Readings hold conversation text: only this user may read them.
  assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
  const [name] = fs.readdirSync(store.dir);
  assert.equal(fs.statSync(path.join(store.dir, name)).mode & 0o777, 0o600);
  // The file name says nothing about the session.
  assert.match(name, /^[0-9a-f]{32}\.json$/);

  // An entry over the size bound is not written.
  assert.equal(store.set("file:/work/big.jsonl", "1:1", { text: "x".repeat(600 * 1024) }), false);
  assert.equal(store.get("file:/work/big.jsonl", "1:1"), null);

  // Past its bounds the folder loses its oldest files first.
  for (let index = 0; index < 20; index += 1) {
    store.set(`file:/work/${index}.jsonl`, "1:1", { index, text: "y".repeat(1_000) });
    const file = path.join(store.dir, fs.readdirSync(store.dir).find((entry) => fs.readFileSync(path.join(store.dir, entry), "utf8").includes(`"index":${index},`)));
    fs.utimesSync(file, new Date(NOW + index * 1_000), new Date(NOW + index * 1_000));
  }
  assert.equal(store.sweep({ maxFiles: 100 }), 0);
  assert.ok(store.sweep({ maxFiles: 10 }) >= 11);
  assert.equal(store.get("file:/work/19.jsonl", "1:1").index, 19);
  assert.equal(store.get("file:/work/0.jsonl", "1:1"), null);
  const left = fs.readdirSync(store.dir).length;
  assert.ok(store.sweep({ maxBytes: 3_000 }) >= left - 3);
  assert.equal(store.get("file:/work/19.jsonl", "1:1").index, 19);
});
