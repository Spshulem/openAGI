// The evidence a stalled-session review reads, and the list of sessions the
// owner can see not moving.
//
// Before the Supervisor calls a session stuck, finished or unreachable, a
// model is to read what really happened in it and say so in its own words.
// This file gathers what that model reads. It sends nothing and changes
// nothing: every read here is of a transcript, a Paseo timeline or the
// Supervisor's own records.
//
// What the existing readers could not give, and this one does:
// - A transcript of any size. readThreadConversation reads the last 1 MiB of
//   a file. Here a file is read backwards from its end and forwards from its
//   start in bounded pieces, within a byte and a time budget, and the result
//   says how far the read got.
// - Who wrote each user-side message, taken from its raw text. The
//   Supervisor's own messages arrive as user messages behind a bracketed
//   prefix. They are kept and labelled as the Supervisor's and are never
//   counted as the owner's.
// - The agent's last real message. A provider error line on top ("API Error:
//   503 ...") is kept apart, so it no longer hides what the agent last said.
// - Clocks that mean what they say: when the owner last typed, when the agent
//   last really spoke, when the Supervisor last wrote. A time that is really
//   the moment a history was imported is marked unreliable.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { scheduledRunLabel } from "../scheduled-message.js";
import { middleOmitted, recentTranscript, redactDeep } from "./checkin-compose.js";
import { openImmutableDb, openReadOnlyDb, parsePaseoThreadKey, redactSecrets, stripCharterHeader, toIso } from "./contracts.js";
import { claudeAssistantText, findLinkedTranscript, questionText } from "./conversation.js";
import { ownerRequestText } from "./sources/coding.js";
import { cleanCodexUserText } from "./sources/codex.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;

export const STALL_OWNER_TYPED_WITHIN_MS = 14 * DAY;
export const STALL_AGENT_SILENT_MS = 24 * HOUR;
export const STALL_BUNDLE_CHARS = 24_000;

// One transcript read stops at whichever comes first.
const FILE_BUDGET_BYTES = 256 * MIB;
const FILE_BUDGET_MS = 2_000;
const CHUNK_BYTES = MIB;
// How far the forward read goes looking for the owner's first message.
const HEAD_BYTES = 8 * MIB;
// A longer line is skipped and counted. No message row seen on this machine
// comes near it; rows this long are tool output or attachments.
const LINE_BYTES = 16 * MIB;
// A line up to this size is parsed unless its start shows it cannot hold a
// message. A longer one is parsed only when its start shows that it does.
const SMALL_LINE_BYTES = 64 * 1024;
const LINE_HEAD_BYTES = 640;

// The recent stretch kept from a read, before the bundle bounds it further.
// A message counts toward the stretch for no more than the bundle will show
// of it, so one very long message does not crowd the others out.
const RECENT_MESSAGES = 60;
const RECENT_CHARS = 16_000;
const RECENT_MESSAGE_CHARS = 2_000;
const KEPT_TEXT_CHARS = 12_000;
const OWNER_LAST = 3;
const SUPERVISOR_NEAR_END = 6;

// On 2026-12-14 between 01:30 and 02:30 UTC Paseo imported the histories of
// the sessions migrated to this kind of host and stamped every imported row
// with the time of the import. A time inside a window like this says when
// the row was copied, not when the message was written.
export const DEFAULT_IMPORT_WINDOWS = Object.freeze([
  Object.freeze({ from: "2026-12-14T01:30:00.000Z", to: "2026-12-14T02:30:00.000Z" })
]);

// How close before an "Owner answer" relay the action log must show an
// automatic answer for the relay to be marked automatic. The six automatic
// answers of 2026-12-16 followed their log entry by 3 to 10 minutes.
const AUTOMATIC_ANSWER_BEFORE_MS = 30 * 60_000;
const AUTOMATIC_ANSWER_AFTER_MS = 2 * 60_000;

const RELAY_NOT_RECORDED = "relayed by the Supervisor; whether the owner gave it is not recorded";

// ---------- who wrote a user-side message ----------

// The plain label the executor puts before everything it delivers. Either
// letter case occurs: "[OpenAGI supervisor]" from the executor and
// "[OpenAGI Supervisor]" from the context request, often one after the other.
const SUPERVISOR_LABEL_RE = /^\[OpenAGI supervisor\]\s*/i;
// Any other bracket that opens with the product's name is also the
// product's: "[OpenAGI Auto-Recovery: prior Codex thread ... could not be
// resumed ...]", "[OpenAGI owner-requested Codex recovery]".
const PRODUCT_BRACKET_RE = /^\[OpenAGI\b[^\]\n]*\]/i;
const CHARTER_RE = /^\[Project Charter:[^\]\n]*\]/;
// Sentences the Supervisor sends on a route that adds no bracket (a native
// OpenAGI coding chat). Each is written in src/fleet/supervisor.js.
const UNBRACKETED_SUPERVISOR_RE = /^(?:Owner answer:|Owner says:|Supervisor automatic reply:|Supervisor keep-alive check:|Active goal continuation\b|Owner fixed the blocker\b|Owner switched Speed\b|Owner added account capacity\b)/i;
const OWNER_ANSWER_RE = /^Owner answer:\s*([\s\S]*?)\.?\s*Continue with that\.?\s*$/i;
const OWNER_SAYS_RE = /^Owner says:\s*[\s\S]+$/i;
const AUTOMATIC_REPLY_RE = /^Supervisor automatic reply:/i;

// Blocks an app puts in front of what was typed. What follows them is still
// the message: Conductor's instruction block, Codex Desktop's environment
// and browser context.
const LEADING_WRAPPER_RE = /^<(environment_context|in-app-browser-context|system_instruction)\b[^>]*>[\s\S]*?<\/\1>\s*/i;
// Inserts that are not a message from anyone at the keyboard, by how they
// open. Each form occurs in the transcripts on the machine this was built on:
// the harness's own notes, another session's or the scheduler's envelope, a
// provider-failover or recovery context block, a bare slash command.
const HARNESS_NOTE_RE = /^(?:\[(?:Request interrupted|Image(?: source)?:|Workflow harness|SYSTEM NOTIFICATION|Cross-session|Your previous response had no visible output|System Error\]|Context before automatic provider failover)|Previous conversation \(reference only|Caveat:|Tool loaded\.$|Attached image\(s\) from the owner|\/[a-z][\w:-]*$)/i;
// A tag an app or a harness writes ("<paseo-system ...>", "<task-notification>",
// "<fork-boilerplate>", "<command-name>"), as opposed to markup the owner
// pasted ("<table ...>"): its name has a hyphen or an underscore, or is one
// of the few plain ones a harness uses.
const HARNESS_TAG_RE = /^<\/?(?:[a-z]+[-_][\w-]*|image|skill|heartbeat|instructions)\b/i;
// Claude records where a user row came from. These never came from the owner.
const CLAUDE_NOT_OWNER_ORIGINS = new Set(["task-notification", "peer", "coordinator"]);
const CLAUDE_NOT_OWNER_TURNS = new Set(["task_notification", "peer", "system", "scheduled"]);

function supervisorMessage(text) {
  const first = PRODUCT_BRACKET_RE.exec(text)?.[0] ?? null;
  let rest = text;
  while (SUPERVISOR_LABEL_RE.test(rest)) rest = rest.replace(SUPERVISOR_LABEL_RE, "");
  const charter = CHARTER_RE.test(rest);
  // The charter is context the Supervisor's code puts before a message; the
  // message is what follows it.
  const body = (charter ? stripCharterHeader(rest) : rest).trim() || rest.trim() || text;
  const answer = OWNER_ANSWER_RE.exec(body);
  const relay = answer ? { kind: "owner-answer", answer: answer[1].trim() }
    : OWNER_SAYS_RE.test(body) ? { kind: "owner-reply" }
      : AUTOMATIC_REPLY_RE.test(body) ? { kind: "automatic-reply" } : null;
  return {
    author: "supervisor",
    text: body,
    // The label as written, or the name of a longer bracket without its detail.
    prefix: first ? (SUPERVISOR_LABEL_RE.test(first) ? first : `${first.split(/[:\]]/)[0]}]`) : charter ? "[Project Charter]" : null,
    ...(charter ? { charter: true } : {}),
    ...(relay ? { relay } : {})
  };
}

// Who wrote one user-side message, read from its raw text: the owner, the
// Supervisor, or an app or harness ("automation"). `row` is the Claude row
// the text came from, when there is one; Claude records a row's origin.
// Returns null for an empty text.
//
// What this cannot tell apart: words the owner typed in the OpenAGI app and
// had delivered to a session carry the same "[OpenAGI supervisor]" label as
// the Supervisor's own. They are labelled as the Supervisor's, and a relay
// worded "Owner says:" or "Owner answer:" is marked as a relay.
export function attributeUserMessage(raw, row = null) {
  const whole = String(raw ?? "").trim();
  if (!whole) return null;
  let core = whole;
  while (LEADING_WRAPPER_RE.test(core)) core = core.replace(LEADING_WRAPPER_RE, "");
  core = core.trim();
  if (!core) return { author: "automation", text: whole, insert: "context an app supplied" };
  // Codex Desktop may wrap what it was handed, the Supervisor's text too.
  const typed = cleanCodexUserText(core) || core;
  for (const candidate of [core, typed]) {
    if (PRODUCT_BRACKET_RE.test(candidate) || CHARTER_RE.test(candidate) || UNBRACKETED_SUPERVISOR_RE.test(candidate)) return supervisorMessage(candidate);
  }
  const insert = (reason) => ({ author: "automation", text: core, insert: reason });
  if (row) {
    if (row.isMeta || row.isCompactSummary) return insert("a harness note");
    if (CLAUDE_NOT_OWNER_ORIGINS.has(row.origin?.kind) || CLAUDE_NOT_OWNER_TURNS.has(row.turnOrigin) || row.promptSource === "system") return insert("a harness or system insert");
  }
  if (scheduledRunLabel(core)) return insert("a scheduled run");
  if (HARNESS_NOTE_RE.test(core) || HARNESS_TAG_RE.test(core)) {
    // The Codex app's tagged list of card answers is the owner at work.
    const reply = /^<send_user_message_question_reply>/i.test(core) ? ownerRequestText(core, { includeReplies: true }) : "";
    return reply ? { author: "owner", text: reply, cardReply: true } : insert("a harness or system insert");
  }
  // The product's own reading of what an owner request is: service
  // envelopes, retries and injected instructions are not one.
  const owned = ownerRequestText(core, { includeReplies: true });
  if (!owned || HARNESS_NOTE_RE.test(owned) || HARNESS_TAG_RE.test(owned)) return insert("a harness or system insert");
  return { author: "owner", text: owned };
}

// A line a provider or the app wrote in the agent's place when a turn
// failed. Each opening is one a session on this machine ended on.
const PROVIDER_ERROR_RE = /^(?:API Error\b|\[System Error\]|You['’]ve (?:hit|reached) your [\w .]{0,24}limit\b|You['’]re out of usage credits|Prompt is too long\b|Not logged in ·|Failed to authenticate:|Selected model is at capacity|exceeded retry limit, last status:)/i;
// What Claude Code writes where the agent had nothing to say. It is neither
// the agent's words nor an error.
const NOTHING_SAID_RE = /^No response requested\.$/;

export function isProviderErrorLine(text) {
  return PROVIDER_ERROR_RE.test(String(text ?? "").trim());
}

// ---------- one transcript row to the messages in it ----------

function partsText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part && typeof part.text === "string" && (!part.type || ["text", "Text", "input_text", "output_text"].includes(part.type)))
    .map((part) => part.text).join("\n");
}

// A Codex response item carries the moment it was made; a resumed or forked
// thread replays its history with every row stamped at the moment of the
// replay, and only this field keeps the real time.
function codexTime(row, payload) {
  const made = Number(payload?.internal_chat_message_metadata_passthrough?.create_time);
  return Number.isFinite(made) && made > 0 ? { at: toIso(made * 1000), made: true } : { at: toIso(row.timestamp), made: false };
}

function codexMessages(row) {
  const payload = row.payload ?? {};
  const time = codexTime(row, payload);
  const agent = (text, extra = {}) => [{ side: "agent", text, ...time, ...extra }];
  const user = (text, extra = {}) => [{ side: "user", text, ...time, ...extra }];
  if (row.type === "session_meta") {
    const source = payload.source;
    return [{ side: "meta", cwd: payload.cwd ?? null, subagent: Boolean(source && typeof source === "object" && source.subagent) || source === "subagent" || source === "guardian_review" }];
  }
  if (row.type === "event_msg") {
    if (payload.type === "user_message") return user(payload.message);
    if (payload.type === "agent_message" && payload.delivery !== "async") return agent(payload.message);
    if (payload.type === "task_complete") return agent(payload.last_agent_message);
    if (payload.type === "error" || payload.type === "stream_error") return agent(payload.message, { error: true });
    if (payload.type === "turn_aborted") return [{ side: "stop", ...time, reason: payload.reason ?? null }];
    if (payload.type === "item_completed") {
      const item = payload.item ?? {};
      if (item.type === "AgentMessage" && item.delivery !== "async") return agent(partsText(item.content));
      if (item.type === "UserMessage") return user(partsText(item.content));
    }
    return [];
  }
  if (row.type !== "response_item") return [];
  if (payload.type === "message" && payload.role === "assistant") return agent(partsText(payload.content));
  if (payload.type === "message" && payload.role === "user") {
    // Codex says what a user item holds. Anything but typed text (the
    // AGENTS.md instructions, the environment block) is injected context.
    const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
    return user(partsText(payload.content), Array.isArray(kinds) && !kinds.includes("user.text") ? { injected: true } : {});
  }
  if (payload.type === "function_call" && /(?:^|__)request_user_input(?:_async)?$/.test(payload.name ?? "")) {
    try { return agent(questionText(typeof payload.arguments === "string" ? JSON.parse(payload.arguments) : payload.arguments)); } catch { return []; }
  }
  return [];
}

function claudeMessages(row) {
  // A side chain is a sub-agent's exchange kept in the same file.
  if (row.isSidechain) return [];
  const at = toIso(row.timestamp);
  const meta = typeof row.cwd === "string" && row.cwd ? [{ side: "meta", cwd: row.cwd, subagent: false }] : [];
  if (row.type === "assistant") {
    // The harness writes a failed request as an assistant row of its own
    // and flags it; the text decides for any other row.
    return [...meta, { side: "agent", text: claudeAssistantText(row.message?.content), at, made: false, ...(row.isApiErrorMessage === true ? { error: true } : {}) }];
  }
  if (row.type !== "user") return meta;
  const content = row.message?.content;
  if (Array.isArray(content) && content.some((block) => block?.type === "tool_result")) return meta;
  const text = partsText(content);
  if (/^\[Request interrupted/.test(text.trim())) return [...meta, { side: "stop", at, made: false, reason: "interrupted" }];
  return [...meta, { side: "user", text, at, made: false, row }];
}

// Whether a line can hold a message, judged from its first bytes alone, so
// that megabytes of tool output are stepped over without being parsed.
// `usersOnly`: the read already has the agent's side and is looking further
// back for the owner only.
function codexLineWanted(head, bytes, usersOnly) {
  if (/"type":"user_message"|"item":\{"type":"UserMessage"|"type":"message"[^{}]{0,200}"role":"user"|"type":"session_meta"/.test(head)) return true;
  if (usersOnly) return false;
  if (/"type":"(?:agent_message|task_complete|error|stream_error|turn_aborted)"|"item":\{"type":"AgentMessage"|"type":"message"[^{}]{0,200}"role":"assistant"/.test(head)) return true;
  // A question to the owner is a function call; other calls and their
  // output are not messages.
  return bytes <= SMALL_LINE_BYTES && /"type":"function_call"/.test(head) && !/"type":"function_call_output"/.test(head);
}

function claudeLineWanted(head, bytes, usersOnly) {
  if (/"isSidechain":true/.test(head)) return false;
  if (/"role":"user","content":\[\{"(?:tool_use_id"|type":"tool_result")/.test(head)) return false;
  const assistant = /"role":"assistant"|"message":\{"(?:model|id)"/.test(head);
  if (usersOnly && assistant) return false;
  if (bytes <= SMALL_LINE_BYTES) return true;
  return /"role":"user","content":(?:"|\[\{"type":"text")/.test(head) || (assistant && /"content":\[\{"type":"text"/.test(head));
}

const FORMATS = Object.freeze({
  codex: { source: "codex-rollout", wanted: codexLineWanted, messages: codexMessages },
  claude: { source: "claude-project", wanted: claudeLineWanted, messages: claudeMessages }
});

// ---------- what one read of one transcript found ----------

// Redacted before it is cut: a cut through the middle of a key would leave
// a piece of it that no longer looks like one.
function keptText(text) {
  return middleOmitted(redactSecrets(String(text ?? "").trim()), KEPT_TEXT_CHARS).text;
}

// Whether two neighbouring records are one message. A Codex rollout writes
// one message as two or three records within moments of each other, and one
// record of a typed message can carry an attachment's tag after the words.
// The same words again later (the owner's "continue", a provider's error
// line a day on) are a new message.
function sameMessage(a, b, side) {
  const first = Date.parse(a.at ?? "");
  const second = Date.parse(b.at ?? "");
  const apart = Number.isFinite(first) && Number.isFinite(second) ? Math.abs(first - second) : 0;
  if (a.text === b.text) return apart <= 120_000;
  return side === "user" && apart <= 5_000 && (a.text.startsWith(b.text) || b.text.startsWith(a.text));
}

// Gathers messages handed to it newest first and keeps what the evidence
// needs: the recent stretch, the owner's last three and earliest, the
// Supervisor's messages near the end, the agent's last real message and the
// error lines after it.
class Reading {
  // `until`: messages stamped after this moment are left out, so a read can
  // be taken as of a past moment (a stored snapshot, a test).
  constructor(source, until = null) {
    this.source = source;
    this.until = Number.isFinite(until) ? until : null;
    this.recent = [];
    this.recentChars = 0;
    this.ownerLast = [];
    this.ownerEarliest = null;
    this.ownerCount = 0;
    this.supervisorNearEnd = [];
    this.supervisorCount = 0;
    this.agentLastReal = null;
    this.errorsAfter = { count: 0, last: null, firstAt: null };
    this.lastStop = null;
    this.cwd = null;
    this.subagent = false;
    this.previous = null;
    this.earliestAt = null;
  }

  get recentFull() {
    return this.recent.length >= RECENT_MESSAGES || this.recentChars >= RECENT_CHARS;
  }

  // The read has the agent's side and the recent stretch: only the owner's
  // older messages are still looked for.
  get usersOnly() {
    return this.recentFull && Boolean(this.agentLastReal);
  }

  get satisfied() {
    return this.usersOnly && this.ownerLast.length >= OWNER_LAST;
  }

  meta(entry) {
    this.cwd ??= entry.cwd ?? null;
    if (entry.subagent) this.subagent = true;
  }

  // One row's message, as { side, text, at, ... }. `clockReliable` false
  // marks a time that is not when the message was written.
  add(entry) {
    if (entry.side === "meta") return this.meta(entry);
    if (this.until !== null && Date.parse(entry.at ?? "") > this.until) return;
    if (entry.at && (!this.earliestAt || entry.at < this.earliestAt)) this.earliestAt = entry.at;
    if (entry.side === "stop") {
      this.lastStop ??= { at: entry.at ?? null, reason: entry.reason ?? null };
      return;
    }
    const raw = String(entry.text ?? "").trim();
    if (!raw) return;
    let message;
    if (entry.side === "user") {
      const who = entry.injected ? { author: "automation", text: raw, insert: "context an app supplied" } : attributeUserMessage(raw, entry.row ?? null);
      if (!who) return;
      message = { ...who, text: keptText(who.text) };
    } else {
      if (NOTHING_SAID_RE.test(raw)) return;
      message = { author: entry.error || isProviderErrorLine(raw) ? "error" : "agent", text: keptText(raw) };
    }
    message.at = entry.at ?? null;
    if (entry.clockReliable === false) message.clockReliable = false;
    // A Codex rollout records one message as a response item, an event and a
    // turn summary. It is one message; the time kept is the one Codex
    // recorded for when it was made, else the earliest.
    const previous = this.previous;
    if (previous && previous.author === message.author && sameMessage(previous, message, entry.side)) {
      if (entry.made || (!previous.made && message.at && (!previous.at || message.at < previous.at))) {
        previous.at = message.at;
        previous.made = Boolean(entry.made);
      }
      // One record of a typed message can carry its attachment's tag.
      if (message.text.length > previous.text.length) previous.text = message.text;
      return;
    }
    message.made = Boolean(entry.made);
    this.previous = message;
    if (message.author === "owner") {
      this.ownerCount += 1;
      if (this.ownerLast.length < OWNER_LAST) this.ownerLast.push(message);
      this.ownerEarliest = message;
    } else if (message.author === "supervisor") {
      this.supervisorCount += 1;
      if (this.supervisorNearEnd.length < SUPERVISOR_NEAR_END) this.supervisorNearEnd.push(message);
    } else if (message.author === "error" && !this.agentLastReal) {
      this.errorsAfter.count += 1;
      this.errorsAfter.last ??= message;
      this.errorsAfter.firstAt = message.at;
    } else if (message.author === "agent") {
      this.agentLastReal ??= message;
    }
    if (!this.recentFull) {
      this.recent.push(message);
      this.recentChars += Math.min(message.text.length, RECENT_MESSAGE_CHARS);
    }
  }
}

const publicMessage = ({ made, ...message }) => message;

function finishReading(reading, { ownerFirst, ownerFirstKnown, scan }) {
  return {
    source: reading.source,
    available: true,
    scan,
    owner: {
      // Null with firstKnown false: the read did not reach the start of the
      // conversation, so the first message is not known, not absent.
      first: ownerFirst ? publicMessage(ownerFirst) : null,
      firstKnown: ownerFirstKnown,
      last: reading.ownerLast.map(publicMessage).reverse(),
      countInRead: reading.ownerCount
    },
    supervisor: { nearEnd: reading.supervisorNearEnd.map(publicMessage).reverse(), countInRead: reading.supervisorCount },
    agent: {
      lastReal: reading.agentLastReal ? publicMessage(reading.agentLastReal) : null,
      // Provider error lines written after the agent's last real message.
      errorsAfter: reading.errorsAfter.count
        ? { count: reading.errorsAfter.count, last: publicMessage(reading.errorsAfter.last), firstAt: reading.errorsAfter.firstAt }
        : null
    },
    lastStop: reading.lastStop,
    recent: reading.recent.map(publicMessage).reverse(),
    recentReachesStart: scan.readWholeTranscript && !reading.recentFull,
    cwd: reading.cwd,
    subagent: reading.subagent
  };
}

// ---------- a transcript file of any size, in bounded pieces ----------

function lineMessages(format, line, usersOnly) {
  if (line.length < 2) return [];
  if (line.length > LINE_BYTES) return null;
  const head = line.toString("latin1", 0, Math.min(line.length, LINE_HEAD_BYTES));
  if (!format.wanted(head, line.length, usersOnly)) return [];
  let row;
  try { row = JSON.parse(line.toString("utf8")); } catch { return []; }
  return row && typeof row === "object" ? format.messages(row) : [];
}

// Hands every complete line of [0, size) to onLine, last line first, one
// chunk at a time. Stops when onLine returns true or the budget is spent.
// Returns the offset every line at or after which has been handed over.
function readBackward(fd, size, budget, onLine) {
  let end = size;
  let doneFrom = size;
  // The start of a line whose first bytes lie before `end`.
  let carry = null;
  let tooLong = false;
  while (end > 0) {
    const stop = budget.spent();
    if (stop) return { doneFrom, stoppedBy: stop };
    const start = Math.max(0, end - CHUNK_BYTES);
    const chunk = Buffer.allocUnsafe(end - start);
    budget.bytes += fs.readSync(fd, chunk, 0, chunk.length, start);
    let hi = chunk.length;
    for (let newline = chunk.lastIndexOf(10, hi - 1); newline !== -1; newline = chunk.lastIndexOf(10, hi - 1)) {
      const piece = chunk.subarray(newline + 1, hi);
      const line = carry ? Buffer.concat([piece, carry]) : piece;
      const skipped = tooLong;
      carry = null;
      tooLong = false;
      doneFrom = start + newline + 1;
      if (skipped) budget.skippedLines += 1;
      else if (onLine(line)) return { doneFrom, stoppedBy: "enough" };
      hi = newline;
      if (hi === 0) break;
    }
    const rest = chunk.subarray(0, hi);
    if (tooLong || rest.length + (carry?.length ?? 0) > LINE_BYTES) {
      carry = null;
      tooLong = true;
    } else {
      carry = carry ? Buffer.concat([rest, carry]) : Buffer.from(rest);
    }
    end = start;
  }
  if (tooLong) budget.skippedLines += 1;
  else if (carry?.length) onLine(carry);
  return { doneFrom: 0, stoppedBy: null };
}

// Hands every complete line of [0, limit) to onLine, first line first.
function readForward(fd, limit, budget, onLine) {
  let offset = 0;
  let carry = null;
  let tooLong = false;
  while (offset < limit) {
    if (budget.spent()) return;
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, limit - offset));
    budget.bytes += fs.readSync(fd, chunk, 0, chunk.length, offset);
    let lo = 0;
    for (let newline = chunk.indexOf(10, lo); newline !== -1; newline = chunk.indexOf(10, lo)) {
      const piece = chunk.subarray(lo, newline);
      const line = carry ? Buffer.concat([carry, piece]) : piece;
      const skipped = tooLong;
      carry = null;
      tooLong = false;
      lo = newline + 1;
      if (skipped) budget.skippedLines += 1;
      else if (onLine(line)) return;
    }
    const rest = chunk.subarray(lo);
    if (tooLong || rest.length + (carry?.length ?? 0) > LINE_BYTES) {
      carry = null;
      tooLong = true;
    } else {
      carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest);
    }
    offset += chunk.length;
  }
}

// Reads a Codex rollout file or a Claude project file of any size.
// Backwards from the end until it holds the recent stretch, the agent's last
// real message and the owner's last three messages; then forwards from the
// start for the owner's first message, when the backward read did not get
// that far. `kind` is "codex" or "claude". Never throws: a file that cannot
// be read comes back as { available: false, reason }.
export function readTranscriptFile(file, kind, { maxBytes = FILE_BUDGET_BYTES, maxMs = FILE_BUDGET_MS, until = null, clock = Date.now } = {}) {
  const format = FORMATS[kind];
  if (!format) return { source: null, available: false, reason: `no transcript reader for "${kind}" sessions` };
  let fd;
  try { fd = fs.openSync(file, "r"); } catch { return { source: format.source, available: false, reason: "the transcript file could not be opened" }; }
  try {
    const { size } = fs.fstatSync(fd);
    const budgetOf = (bytesMax) => {
      const startedAt = clock();
      const budget = {
        bytes: 0,
        skippedLines: 0,
        spent: () => (budget.bytes >= bytesMax ? "the byte budget" : clock() - startedAt >= maxMs ? "the time budget" : null)
      };
      return budget;
    };
    const budget = budgetOf(maxBytes);
    const reading = new Reading(format.source, until);
    const back = readBackward(fd, size, budget, (line) => {
      const messages = lineMessages(format, line, reading.usersOnly);
      if (messages === null) budget.skippedLines += 1;
      else for (let index = messages.length - 1; index >= 0; index -= 1) reading.add(messages[index]);
      return reading.satisfied;
    });
    const tailBytes = budget.bytes;
    let ownerFirst = back.doneFrom === 0 ? reading.ownerEarliest : null;
    let ownerFirstKnown = back.doneFrom === 0;
    if (back.doneFrom > 0) {
      // Only complete lines the backward read has not seen, so nothing is
      // counted twice.
      const limit = Math.min(back.doneFrom, HEAD_BYTES);
      const head = new Reading(format.source, until);
      // The start of the file is read whatever the backward read spent: it
      // is bounded by HEAD_BYTES on its own.
      const headBudget = budgetOf(HEAD_BYTES + CHUNK_BYTES);
      readForward(fd, limit, headBudget, (line) => {
        for (const message of lineMessages(format, line, true) ?? []) head.add(message);
        return Boolean(head.ownerEarliest);
      });
      // Read forwards, the first owner message found is the earliest.
      ownerFirst = head.ownerLast[0] ?? null;
      ownerFirstKnown = Boolean(ownerFirst) || limit === back.doneFrom;
      if (!ownerFirst && ownerFirstKnown) ownerFirst = reading.ownerEarliest;
      reading.cwd ??= head.cwd;
      reading.subagent ||= head.subagent;
      budget.bytes += headBudget.bytes;
      budget.skippedLines += headBudget.skippedLines;
    }
    return finishReading(reading, {
      ownerFirst,
      ownerFirstKnown,
      scan: {
        transcriptBytes: size,
        bytesRead: budget.bytes,
        readWholeTranscript: back.doneFrom === 0,
        // Why the backward read stopped before the start: it had what it
        // needed ("enough"), or a budget ran out.
        tailStoppedBy: back.stoppedBy,
        tailBytesRead: tailBytes,
        tailReadBackTo: reading.earliestAt,
        linesTooLongToRead: budget.skippedLines
      }
    });
  } catch (error) {
    return { source: format.source, available: false, reason: `the transcript could not be read (${error?.code ?? "read error"})` };
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

// ---------- a Paseo timeline ----------

const PASEO_PAGE_ROWS = 200;

function paseoStatements(db) {
  const rows = (order, compare) => db.prepare(
    `SELECT seq_start, row FROM timeline_rows WHERE scope_id = ? AND item_type = ? AND retired_by IS NULL AND seq_start ${compare} ? ORDER BY seq_start ${order} LIMIT ?`
  );
  return {
    scope: db.prepare("SELECT id, next_seq FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL"),
    scopes: db.prepare("SELECT agent_id, next_seq FROM timeline_scopes WHERE subagent_id IS NULL"),
    newest: rows("DESC", "<"),
    oldest: rows("ASC", ">"),
    text: db.prepare("SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq")
  };
}

// A Paseo timeline row as a message. A long agent message has its text in
// timeline_text, in pieces.
function paseoRowMessage(statements, scopeId, type, record) {
  let parsed;
  try { parsed = JSON.parse(record.row); } catch { return null; }
  let text = typeof parsed?.item?.text === "string" ? parsed.item.text : "";
  if (!text && type === "assistant_message") {
    text = statements.text.all(scopeId, record.seq_start).map((piece) => {
      try { return String(JSON.parse(piece.text_json) ?? ""); } catch { return ""; }
    }).join("");
  }
  return { seq: Number(record.seq_start), side: type === "user_message" ? "user" : "agent", text, at: toIso(parsed?.timestamp), made: false };
}

// Reads one agent's timeline from Paseo's database: the newest messages of
// each side merged in order, then further back through the user side alone
// for the owner's last three messages, then the user side from the start for
// the first. A stamp shared by many rows of one timeline is the moment their
// history was imported, and is marked unreliable.
export function readPaseoTimeline(statements, agentId, { maxRows = 4_000, until = null } = {}) {
  const scope = statements.scope.get(agentId);
  if (!scope) return { source: "paseo-timeline", available: false, reason: "Paseo holds no timeline for this agent" };
  const scopeId = scope.id;
  let rowsRead = 0;
  const page = (statement, type, from, limit) => {
    const records = statement.all(scopeId, type, from, limit);
    rowsRead += records.length;
    return records.map((record) => paseoRowMessage(statements, scopeId, type, record)).filter(Boolean);
  };
  const top = Number.MAX_SAFE_INTEGER;
  const users = page(statements.newest, "user_message", top, PASEO_PAGE_ROWS);
  const agents = page(statements.newest, "assistant_message", top, RECENT_MESSAGES * 2);
  // Paseo keeps a scope for a chat it holds no rows of (a migrated chat that
  // was never opened on this machine).
  if (!users.length && !agents.length) return { source: "paseo-timeline", available: false, reason: "Paseo holds no messages of this agent's timeline" };
  // Rows of one import share one stamp to the millisecond; two messages
  // written live never do.
  const stamps = new Map();
  for (const message of [...users, ...agents]) if (message.at) stamps.set(message.at, (stamps.get(message.at) ?? 0) + 1);
  const shared = (message) => Boolean(message.at) && (stamps.get(message.at) ?? 0) >= 2;
  const reading = new Reading("paseo-timeline", until);
  const add = (message) => reading.add({ ...message, ...(shared(message) ? { clockReliable: false } : {}) });
  // Agent rows older than the oldest one fetched are not in hand, so the
  // merged stretch stops where the agent side's page ends.
  const agentFloor = agents.length >= RECENT_MESSAGES * 2 ? agents.at(-1).seq : -1;
  const merged = [...users.filter((message) => message.seq > agentFloor), ...agents].sort((a, b) => b.seq - a.seq);
  for (const message of merged) add(message);
  let oldestUserSeq = users.length ? users.at(-1).seq : 0;
  let userSideDone = users.length < PASEO_PAGE_ROWS;
  for (const message of users.filter((entry) => entry.seq <= agentFloor)) {
    if (reading.ownerLast.length >= OWNER_LAST) break;
    add(message);
  }
  while (!userSideDone && reading.ownerLast.length < OWNER_LAST && rowsRead < maxRows) {
    const older = page(statements.newest, "user_message", oldestUserSeq, PASEO_PAGE_ROWS);
    for (const message of older) {
      if (message.at) stamps.set(message.at, (stamps.get(message.at) ?? 0) + 1);
      add(message);
    }
    userSideDone = older.length < PASEO_PAGE_ROWS;
    if (older.length) oldestUserSeq = older.at(-1).seq;
  }
  let ownerFirst = userSideDone ? reading.ownerEarliest : null;
  let ownerFirstKnown = userSideDone;
  if (!userSideDone) {
    const head = new Reading("paseo-timeline", until);
    let from = -1;
    while (!head.ownerEarliest && rowsRead < maxRows) {
      const first = page(statements.oldest, "user_message", from, PASEO_PAGE_ROWS);
      if (!first.length) break;
      for (const message of first) {
        head.add({ ...message, ...(shared(message) ? { clockReliable: false } : {}) });
        if (head.ownerEarliest) break;
      }
      from = first.at(-1).seq;
    }
    ownerFirst = head.ownerLast[0] ?? null;
    ownerFirstKnown = Boolean(ownerFirst);
  }
  return finishReading(reading, {
    ownerFirst,
    ownerFirstKnown,
    scan: {
      timelineRowsRead: rowsRead,
      readWholeTranscript: userSideDone && agentFloor === -1,
      tailStoppedBy: userSideDone && agentFloor === -1 ? null : "enough",
      tailReadBackTo: reading.earliestAt,
      nextSeq: Number(scope.next_seq)
    }
  });
}

// ---------- where a session's transcript is ----------

const INDEX_TTL_MS = 60_000;

function homeOf(context) {
  return context?.home ?? context?.config?.paths?.home ?? os.homedir();
}

function paseoHomeOf(context) {
  return context?.paseoHome ?? process.env.PASEO_HOME ?? path.join(homeOf(context), ".paseo");
}

// What a pass over many sessions shares: the file-keyed cache of readings,
// the index of Paseo's agent records and the open Paseo database. The
// Supervisor keeps one for as long as it runs, so a scan every few minutes
// re-reads only the transcripts that changed. A caller that passes none gets
// one made and left on its context, so passing the same context again
// reuses it. The cache is in memory: a restart pays one full pass.
export function createStallReader(options = {}) {
  return {
    home: options.home ?? null,
    paseoHome: options.paseoHome ?? null,
    config: options.config ?? null,
    budget: options.budget ?? {},
    // Read every transcript as of this moment (a stored snapshot's time).
    until: options.until ?? null,
    importWindows: options.importWindows ?? DEFAULT_IMPORT_WINDOWS,
    readings: new Map(),
    agentRecords: { builtAt: 0, byId: new Map(), parsed: new Map() },
    paseo: null,
    stats: { filesRead: 0, timelinesRead: 0, cacheHits: 0, bytesRead: 0 }
  };
}

export function closeStallReader(reader) {
  try { reader?.paseo?.db?.close(); } catch { /* already closed */ }
  if (reader) reader.paseo = null;
}

async function paseoDatabase(reader) {
  if (reader.paseo) return reader.paseo.statements;
  const file = path.join(paseoHomeOf(reader), "paseo.db");
  // Paseo writes this database while it is read. A read-only connection
  // sees what is still in the write-ahead log; the immutable fallback does
  // not, and is used only when the first cannot be opened.
  const db = await openReadOnlyDb(file) ?? await openImmutableDb(file);
  let statements = null;
  if (db) {
    try { statements = paseoStatements(db); } catch { try { db.close(); } catch { /* not open */ } }
  }
  reader.paseo = { db: statements ? db : null, statements };
  return statements;
}

// Paseo keeps one JSON record per agent under agents/<project>/<id>.json.
function paseoAgentRecord(reader, agentId) {
  const index = reader.agentRecords;
  if (Date.now() - index.builtAt > INDEX_TTL_MS) {
    index.byId = new Map();
    const root = path.join(paseoHomeOf(reader), "agents");
    let projects = [];
    try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { /* no Paseo on this machine */ }
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      let names = [];
      try { names = fs.readdirSync(path.join(root, project.name)); } catch { continue; }
      for (const name of names) if (name.endsWith(".json")) index.byId.set(name.slice(0, -5), path.join(root, project.name, name));
    }
    index.builtAt = Date.now();
  }
  const file = index.byId.get(agentId);
  if (!file) return null;
  let mtimeMs;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return null; }
  const known = index.parsed.get(file);
  if (known?.mtimeMs === mtimeMs) return known.record;
  let record = null;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* unreadable record */ }
  // Only the fields the evidence uses are kept; a record can be large.
  const slim = record && typeof record === "object" ? {
    provider: record.provider ?? null,
    cwd: record.cwd ?? null,
    lastStatus: record.lastStatus ?? null,
    archivedAt: record.archivedAt ?? null,
    sessionId: record.persistence?.sessionId ?? record.runtimeInfo?.sessionId ?? null,
    previousSessions: (Array.isArray(record.previousSessions) ? record.previousSessions : [])
      .map((entry) => ({ provider: entry?.provider ?? null, sessionId: entry?.sessionId ?? null })).filter((entry) => entry.provider && entry.sessionId),
    subagent: record.background === true || Boolean(record.labels?.["paseo.parent-agent-id"]),
    startedBySupervisor: record.labels?.["openagi.created_by"] === "supervisor"
  } : null;
  index.parsed.set(file, { mtimeMs, record: slim });
  return slim;
}

function nativeTranscript(reader, provider, sessionId, cwd = null) {
  if (!provider || !sessionId || !["codex", "claude"].includes(provider)) return null;
  const found = findLinkedTranscript({ meta: { provider, sessionId, paseoCwd: cwd ?? "" } }, { paths: { home: homeOf(reader) } });
  return found && ["codex", "claude"].includes(found.kind) ? found : null;
}

// The places one session's conversation can be read from, best first.
function sessionSources(row, reader) {
  const kind = row?.kind;
  const id = String(row?.key ?? "").slice(String(kind ?? "").length + 1);
  if (kind === "codex" || kind === "claude") {
    const direct = typeof row.meta?.file === "string" && row.meta.file.trim() ? { kind, file: row.meta.file.trim() } : null;
    const found = direct ?? nativeTranscript(reader, kind, row.id ?? id);
    return { files: found ? [found] : [], paseoAgentId: null, record: null };
  }
  if (kind !== "paseo") return { files: [], paseoAgentId: null, record: null };
  const agentId = parsePaseoThreadKey(row.key)?.agentId ?? null;
  const record = agentId ? paseoAgentRecord(reader, agentId) : null;
  const files = [];
  // The agent's current provider session first, then the ones it ran on
  // before a provider switch, newest first.
  const sessions = record ? [{ provider: record.provider, sessionId: record.sessionId }, ...record.previousSessions.slice().reverse()] : [];
  for (const session of sessions) {
    const found = nativeTranscript(reader, session.provider, session.sessionId, record.cwd);
    if (found && !files.some((entry) => entry.file === found.file)) files.push(found);
  }
  return { files, paseoAgentId: agentId, record };
}

function cachedFileReading(reader, source) {
  let stat;
  try { stat = fs.statSync(source.file); } catch { return { source: FORMATS[source.kind]?.source ?? null, available: false, reason: "the transcript file is gone" }; }
  const stamp = `${stat.size}:${stat.mtimeMs}:${reader.until ?? ""}`;
  const known = reader.readings.get(source.file);
  if (known?.stamp === stamp) {
    reader.stats.cacheHits += 1;
    return known.reading;
  }
  const reading = readTranscriptFile(source.file, source.kind, { ...reader.budget, until: reader.until });
  reader.stats.filesRead += 1;
  reader.stats.bytesRead += reading.scan?.bytesRead ?? 0;
  reader.readings.set(source.file, { stamp, reading });
  return reading;
}

async function cachedTimelineReading(reader, agentId) {
  const statements = await paseoDatabase(reader);
  if (!statements) return { source: "paseo-timeline", available: false, reason: "Paseo's database could not be opened" };
  // One query per pass says which timelines grew since the last pass.
  if (!reader.paseo.nextSeq || Date.now() - reader.paseo.nextSeqAt > 5_000) {
    reader.paseo.nextSeq = new Map(statements.scopes.all().map((scope) => [scope.agent_id, Number(scope.next_seq)]));
    reader.paseo.nextSeqAt = Date.now();
  }
  const stamp = `seq:${reader.paseo.nextSeq.get(agentId) ?? "none"}:${reader.until ?? ""}`;
  const cacheKey = `paseo-timeline:${agentId}`;
  const known = reader.readings.get(cacheKey);
  if (known?.stamp === stamp) {
    reader.stats.cacheHits += 1;
    return known.reading;
  }
  let reading;
  try { reading = readPaseoTimeline(statements, agentId, { until: reader.until }); } catch (error) {
    reading = { source: "paseo-timeline", available: false, reason: `Paseo's timeline could not be read (${error?.code ?? "read error"})` };
  }
  reader.stats.timelinesRead += 1;
  reader.readings.set(cacheKey, { stamp, reading });
  return reading;
}

// ---------- one session's transcript facts ----------

function inImportWindow(at, windows) {
  const ms = Date.parse(at ?? "");
  return Number.isFinite(ms) && windows.some((window) => ms >= Date.parse(window.from) && ms < Date.parse(window.to));
}

const IMPORT_TIME_NOTE = "This is when the history was imported, not when the message was written. The real time is this or earlier.";

// A message with its clock judged: a time inside a known import window, or
// one a timeline shares across many rows, is kept and marked unreliable.
function withClock(message, windows) {
  if (!message) return null;
  const { clockReliable, ...rest } = message;
  const unreliable = clockReliable === false || inImportWindow(message.at, windows);
  return unreliable ? { ...rest, clock: "unreliable", clockNote: IMPORT_TIME_NOTE } : { ...rest, clock: message.at ? "transcript" : "none" };
}

const sameWords = (a, b) => Boolean(a && b) && a.text.replace(/\s+/g, " ").slice(0, 400) === b.text.replace(/\s+/g, " ").slice(0, 400);

// The latest time a reading holds that is a real one.
function newestRealTime(reading) {
  const times = [reading.agent.lastReal, reading.owner.last.at(-1), reading.supervisor.nearEnd.at(-1), reading.agent.errorsAfter?.last]
    .filter((message) => message?.clock === "transcript").map((message) => Date.parse(message.at)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

// The first message the owner typed in the conversation. Paseo's timeline
// starts where the conversation did, while a native file can start at a
// resume; a native file wins only when it holds a real, earlier time.
function firstOwnerMessage(timeline, natives) {
  const fromTimeline = timeline?.owner.first ?? null;
  const fromNative = natives.map((reading) => reading.owner.first).filter(Boolean)
    .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))[0] ?? null;
  if (!fromTimeline || !fromNative) return fromTimeline ?? fromNative;
  if (sameWords(fromTimeline, fromNative)) return fromNative.clock === "transcript" ? fromNative : fromTimeline;
  return fromTimeline.clock === "transcript" && fromNative.clock === "transcript" && fromNative.at < fromTimeline.at ? fromNative : fromTimeline;
}

// A message whose time is unreliable takes its time from a reading that
// holds the same words with a real time.
function realTime(message, others) {
  if (!message || message.clock !== "unreliable") return message;
  for (const other of others) {
    const match = [other.owner.first, ...other.owner.last, ...other.supervisor.nearEnd, other.agent.lastReal]
      .find((candidate) => candidate && candidate.clock === "transcript" && candidate.author === message.author && sameWords(candidate, message));
    if (match) {
      const { clockNote, ...rest } = message;
      return { ...rest, at: match.at, clock: "transcript" };
    }
  }
  return message;
}

function clockedReading(reading, windows) {
  const clocked = (message) => withClock(message, windows);
  return {
    ...reading,
    owner: { ...reading.owner, first: clocked(reading.owner.first), last: reading.owner.last.map(clocked) },
    supervisor: { ...reading.supervisor, nearEnd: reading.supervisor.nearEnd.map(clocked) },
    agent: {
      lastReal: clocked(reading.agent.lastReal),
      errorsAfter: reading.agent.errorsAfter ? { ...reading.agent.errorsAfter, last: clocked(reading.agent.errorsAfter.last) } : null
    },
    recent: reading.recent.map(clocked)
  };
}

const clockOf = (message) => (message ? { at: message.at, reliable: message.clock === "transcript", ...(message.clockNote ? { note: message.clockNote } : {}) } : null);

// Everything the transcripts say about one session. A Paseo session is read
// from its native Codex or Claude transcript when it has one, because that
// keeps real times; Paseo's own timeline is used when it holds something
// newer, and for whatever the native transcript does not have.
export async function readSessionFacts(row, reader) {
  const windows = reader.importWindows ?? DEFAULT_IMPORT_WINDOWS;
  const sources = sessionSources(row, reader);
  const readings = [];
  for (const source of sources.files) {
    const reading = cachedFileReading(reader, source);
    if (reading.available) readings.push({ ...clockedReading(reading, windows), file: source.file });
    // An older provider session is opened only while the owner's messages
    // are still missing.
    if (readings.some((entry) => entry.owner.last.length >= OWNER_LAST && entry.owner.first)) break;
  }
  let timeline = null;
  if (sources.paseoAgentId) {
    const reading = await cachedTimelineReading(reader, sources.paseoAgentId);
    if (reading.available) timeline = clockedReading(reading, windows);
  }
  const native = readings[0] ?? null;
  const all = [...readings, ...(timeline ? [timeline] : [])];
  if (!all.length) {
    return {
      available: false,
      reason: ["codex", "claude", "paseo"].includes(row?.kind) ? "no transcript for this session was found on this machine" : `no transcript reader for "${row?.kind}" sessions`,
      sources: [],
      cwd: sources.record?.cwd ?? null,
      subagent: Boolean(sources.record?.subagent),
      paseo: sources.record
    };
  }
  // The reading that holds the session's latest words. A timeline is ahead
  // of the native transcript after a provider switch, or when the native
  // file was never brought to this machine.
  const lead = native && (!timeline || newestRealTime(native) + 60_000 >= newestRealTime(timeline)) ? native : (timeline ?? native);
  const others = all.filter((reading) => reading !== lead);
  const fix = (message) => realTime(message, others);
  const ownerLast = lead.owner.last.length ? lead.owner.last.map(fix)
    : (others.find((reading) => reading.owner.last.length)?.owner.last ?? []);
  const ownerFirst = realTime(firstOwnerMessage(timeline, readings), all);
  const supervisorNearEnd = lead.supervisor.nearEnd.map(fix);
  const agentLastReal = fix(lead.agent.lastReal) ?? fix(others.find((reading) => reading.agent.lastReal)?.agent.lastReal ?? null);
  const errorsAfter = lead.agent.errorsAfter;
  const ownerLastTyped = ownerLast.at(-1) ?? ownerFirst;
  return {
    available: true,
    sources: all.map((reading) => ({ kind: reading.source, ...(reading.file ? { file: reading.file } : {}), lead: reading === lead, scan: reading.scan })),
    owner: {
      first: ownerFirst,
      firstKnown: Boolean(ownerFirst) || all.every((reading) => reading.owner.firstKnown),
      last: ownerLast,
      countInRead: lead.owner.countInRead
    },
    supervisor: { nearEnd: supervisorNearEnd, countInRead: lead.supervisor.countInRead },
    agent: { lastReal: agentLastReal, errorsAfter },
    lastStop: lead.lastStop,
    recent: lead.recent.map(fix),
    recentReachesStart: lead.recentReachesStart,
    clocks: {
      ownerLastTyped: clockOf(ownerLastTyped),
      agentLastReallySpoke: clockOf(agentLastReal),
      supervisorLastWrote: clockOf(supervisorNearEnd.at(-1) ?? null),
      lastErrorLine: clockOf(errorsAfter?.last ?? null)
    },
    cwd: sources.record?.cwd ?? lead.cwd ?? all.find((reading) => reading.cwd)?.cwd ?? null,
    subagent: Boolean(sources.record?.subagent) || all.some((reading) => reading.subagent),
    paseo: sources.record
  };
}

// ---------- the Supervisor's own record for one session ----------

// The action log as written (one JSON object a line: a "record", or an
// "update" to an earlier record's id), folded into one row per action.
export function foldActionLog(text) {
  const byId = new Map();
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry?.id) continue;
    const { op, ...fields } = entry;
    byId.set(entry.id, op === "update" ? { ...(byId.get(entry.id) ?? {}), ...fields } : fields);
  }
  return [...byId.values()];
}

// Every action on record for a set of sessions: the log (which reaches back
// to when it was started) and the actions still held in state, by id. An
// action recorded after `context.now` is left out, so the record matches
// the moment the evidence is taken for.
function actionsByThread(context) {
  if (context.actionIndex) return context.actionIndex;
  const byId = new Map();
  for (const action of [...(context.actionLog ?? []), ...(context.state?.actions ?? [])]) {
    if (action?.id) byId.set(action.id, { ...(byId.get(action.id) ?? {}), ...action });
  }
  const until = context.now ?? Infinity;
  const index = { byThread: new Map(), firstAt: null };
  for (const action of byId.values()) {
    if (Date.parse(action.at ?? "") > until) continue;
    if (action.at && (!index.firstAt || action.at < index.firstAt)) index.firstAt = action.at;
    for (const key of new Set([action.threadKey, action.targetKey].filter(Boolean))) {
      if (!index.byThread.has(key)) index.byThread.set(key, []);
      index.byThread.get(key).push(action);
    }
  }
  context.actionIndex = index;
  return index;
}

const isAutomaticAnswer = (action) => /auto-slice/i.test(`${action?.playbook ?? ""} ${action?.reason ?? ""}`);

// How an "Owner answer" relay came about, as far as the record shows.
function relayBasis(message, actions, logStartsAt) {
  if (message.relay?.kind === "automatic-reply") return "automatic: the message itself says the Supervisor answered on its own";
  if (message.relay?.kind === "owner-reply") return "passed on by the Supervisor as the owner's own reply; whether the owner gave it is not recorded";
  const at = Date.parse(message.at ?? "");
  const automatic = Number.isFinite(at) && message.clock !== "unreliable"
    ? actions.find((action) => isAutomaticAnswer(action) && Date.parse(action.at ?? "") >= at - AUTOMATIC_ANSWER_BEFORE_MS && Date.parse(action.at ?? "") <= at + AUTOMATIC_ANSWER_AFTER_MS)
    : null;
  if (automatic) return `automatic: the action log shows an automatic answer for this session at ${automatic.at} (${automatic.playbook}); the owner did not give it`;
  return logStartsAt && Number.isFinite(at) && at < Date.parse(logStartsAt)
    ? `${RELAY_NOT_RECORDED} (the action log starts ${logStartsAt}, after this message)`
    : RELAY_NOT_RECORDED;
}

const ATTEMPT_STATUSES = new Set(["sent", "blocked", "failed", "stale"]);

// What the Supervisor already tried for one session: per message type how
// often it tried, how often the message was delivered and why not; what its
// send-or-wait judge decided; and every card it raised and how each ended.
export function supervisorRecord(key, context) {
  const actions = actionsByThread(context).byThread.get(key) ?? [];
  const messages = new Map();
  const judgments = new Map();
  for (const action of actions) {
    const type = action.playbook ?? action.kind ?? "unnamed";
    // A judgment (send, wait or ask the owner; a card review) and any other
    // record that is not an attempt to deliver, counted by its outcome.
    if (action.kind === "decisions" || action.kind === "review" || !ATTEMPT_STATUSES.has(action.status)) {
      const name = `${action.kind ?? "action"}:${type}`;
      const entry = judgments.get(name) ?? { type, kind: action.kind ?? null, times: 0, verdicts: {}, lastAt: null, lastReason: null };
      entry.times += 1;
      const verdict = action.verdict ?? action.status ?? "none";
      entry.verdicts[verdict] = (entry.verdicts[verdict] ?? 0) + 1;
      if (!entry.lastAt || action.at > entry.lastAt) Object.assign(entry, { lastAt: action.at ?? null, lastReason: action.reason ?? null });
      judgments.set(name, entry);
      continue;
    }
    const entry = messages.get(type) ?? { type, attempts: 0, delivered: 0, notDelivered: 0, firstAt: null, lastAt: null, reasons: new Map() };
    entry.attempts += 1;
    if (action.status === "sent") entry.delivered += 1;
    else {
      entry.notDelivered += 1;
      const reason = `${action.status}: ${action.detail ?? action.reason ?? "no reason recorded"}`;
      entry.reasons.set(reason, (entry.reasons.get(reason) ?? 0) + 1);
    }
    if (action.at && (!entry.firstAt || action.at < entry.firstAt)) entry.firstAt = action.at;
    if (action.at && (!entry.lastAt || action.at > entry.lastAt)) entry.lastAt = action.at;
    messages.set(type, entry);
  }
  const ledger = context.state?.ledger?.[key] ?? null;
  const cards = (Array.isArray(context.state?.questions) ? context.state.questions : [])
    .filter((question) => question?.threadKey === key || (Array.isArray(question?.threadKeys) && question.threadKeys.includes(key)))
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  const considered = context.state?.consideredAsks?.[key] ?? null;
  return {
    actionLogStartsAt: actionsByThread(context).firstAt,
    messages: [...messages.values()].map(({ reasons, ...entry }) => ({
      ...entry,
      whyNotDelivered: [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([reason, times]) => ({ reason, times }))
    })),
    judgments: [...judgments.values()],
    ledger: ledger ? {
      attemptsWithoutProgress: ledger.attemptsWithoutProgress ?? 0,
      lastMessageAt: ledger.lastNudgeAt ?? null,
      messages: Object.values((ledger.nudges ?? []).reduce((byType, nudge) => {
        const type = `${nudge.playbook ?? "unnamed"} (${nudge.status ?? "status not recorded"})`;
        byType[type] ??= { type, times: 0, lastAt: null };
        byType[type].times += 1;
        if (!byType[type].lastAt || nudge.at > byType[type].lastAt) byType[type].lastAt = nudge.at ?? null;
        return byType;
      }, {})),
      undelivered: ledger.undelivered ? { times: ledger.undelivered.count ?? null, since: ledger.undelivered.since ?? null, lastAt: ledger.undelivered.lastAt ?? null, reason: ledger.undelivered.reason ?? null } : null
    } : null,
    cards: cards.map((card) => ({
      kind: card.kind ?? null,
      title: card.title ?? null,
      raisedAt: card.createdAt ?? null,
      status: card.status ?? null,
      ended: card.status === "open" ? "still open"
        : card.status === "resolved" ? (card.answer ? `answered: ${typeof card.answer === "string" ? card.answer : JSON.stringify(card.answer)}` : `closed: ${card.resolveReason ?? "no reason recorded"}`)
          : card.status === "expired" ? `expired with no answer at ${card.expiredAt ?? card.updatedAt ?? "a time not recorded"}`
            : `${card.status ?? "status not recorded"}`
    })),
    closedAsk: considered ? { closedAt: toIso(considered.closedAt), outcome: considered.outcome ?? null, reason: considered.reason ?? null } : null,
    actions
  };
}

// A card that only reports: the session finished a turn, or hit an error.
const NOTICE_CARD_KINDS = new Set(["completed", "session-error", "limit", "infra"]);

// ---------- the bundle ----------

// A short stable name for a session that is not its key, so a review can
// refer to a session without being handed an internal id.
export function stallHandle(key) {
  return `S-${createHash("sha256").update(`stalled-session:${key}`).digest("hex").slice(0, 8)}`;
}

// Redacted first, for the same reason as keptText.
const cut = (text, max) => middleOmitted(redactSecrets(String(text ?? "")), max).text;
const hoursBetween = (at, now) => (Number.isFinite(Date.parse(at ?? "")) ? Math.round(((now - Date.parse(at)) / HOUR) * 10) / 10 : null);

// How each transcript author is named to the reviewing model, and what the
// name does and does not prove. Authorship is read from a message's raw
// text, and the raw text cannot settle two cases, so the bundle says so.
const AUTHOR_LABELS = Object.freeze({ owner: "owner", supervisor: "supervisor", automation: "automation", agent: "agent", error: "provider-error" });
const LABEL_NOTES = Object.freeze({
  owner: "A user-side message with no OpenAGI prefix and no app or harness mark. Words another agent or a script put into the chat as plain text look the same.",
  supervisor: "Written or passed on by the OpenAGI Supervisor: it opens with a bracketed OpenAGI prefix or a project charter header. Words the owner typed in the OpenAGI app arrive this way too; a relay says so in its own field.",
  automation: "Put in by an app, a harness, a schedule or another session's envelope.",
  agent: "The session's agent.",
  "provider-error": "A line a provider or the app wrote when a turn failed. It is not the agent's words."
});
const NOT_IN_THE_READ = "None in the part of the transcript that was read.";

function shownMessage(message, max, relayNote = null) {
  if (!message) return null;
  return {
    from: AUTHOR_LABELS[message.author] ?? message.author,
    at: message.at ?? null,
    ...(message.clock === "unreliable" ? { timeUnreliable: message.clockNote } : {}),
    ...(message.prefix ? { prefix: message.prefix } : {}),
    ...(message.charter ? { sentWithProjectCharter: true } : {}),
    ...(message.relay ? { relay: { kind: message.relay.kind, ...(message.relay.answer ? { answer: message.relay.answer } : {}), basis: relayNote } } : {}),
    ...(message.insert ? { insert: message.insert } : {}),
    ...(message.cardReply ? { cardReply: true } : {}),
    text: cut(message.text, max)
  };
}

function reachOf(row, facts, context, now) {
  const record = facts.paseo ?? null;
  const cwd = facts.cwd ?? null;
  const routes = context.state?.unavailableModelRoutes && typeof context.state.unavailableModelRoutes === "object" ? Object.values(context.state.unavailableModelRoutes) : [];
  const provider = String(row.provider ?? record?.provider ?? "").toLowerCase();
  const model = String(row.model ?? "").toLowerCase();
  const unavailable = routes.find((route) => String(route?.provider ?? "").toLowerCase() === provider && String(route?.model ?? "").toLowerCase() === model
    && Date.parse(route?.until ?? "") > now) ?? null;
  const paseoClosed = row.kind === "paseo" ? (row.paseoClosed === true || record?.lastStatus === "closed") : null;
  return {
    route: row.route ?? null,
    routeNote: row.route ? null : "The Supervisor has no way recorded to message this session.",
    ...(row.kind === "paseo" ? {
      paseoChatClosed: paseoClosed,
      paseoChatArchived: Boolean(record?.archivedAt),
      ...(paseoClosed ? { paseoClosedNote: "Paseo has unloaded this chat. The Supervisor's own messages to a closed chat are refused; a message the owner sends reopens it." } : {})
    } : {}),
    workingFolder: cwd ? { path: cwd, exists: fs.existsSync(cwd) } : { path: null, exists: null },
    watchOnly: /^watch-only chat/i.test(String(row.decision?.reason ?? "")) || row.watchOnly === true,
    error: row.error ? { kind: row.error.kind ?? null, text: row.error.text ? cut(row.error.text, 600) : null, usageLimitResetsAt: row.error.resetAt ?? null } : null,
    model: { provider: row.provider ?? record?.provider ?? null, model: row.model ?? null, listedUnavailable: Boolean(unavailable), ...(unavailable ? { unavailableUntil: unavailable.until, unavailableReason: unavailable.reason ?? null } : {}) }
  };
}

const titleKey = (title) => String(title ?? "").replace(/\s+/g, " ").trim().toLowerCase();

async function siblingsOf(row, context, reader, max) {
  const threads = Array.isArray(context.snapshot?.threads) ? context.snapshot.threads : [];
  const title = titleKey(row.title);
  const ref = row.pr?.ref ?? null;
  const related = threads.filter((other) => other?.key && other.key !== row.key
    && ((ref && other.pr?.ref === ref) || (title && titleKey(other.title) === title)));
  const shown = [];
  for (const other of related.slice(0, max)) {
    const facts = await readSessionFacts(other, reader);
    shown.push({
      handle: stallHandle(other.key),
      title: other.title ?? null,
      kind: other.kind ?? null,
      state: other.state ?? null,
      samePullRequest: Boolean(ref && other.pr?.ref === ref),
      sameTitle: Boolean(title && titleKey(other.title) === title),
      // From its transcript, not from the snapshot's activity clock, which
      // the Supervisor's own messages move.
      agentLastReallySpoke: facts.available ? facts.clocks.agentLastReallySpoke : null,
      ownerLastTyped: facts.available ? facts.clocks.ownerLastTyped : null,
      ...(facts.available ? {} : { transcript: facts.reason })
    });
  }
  return { sessions: shown, notShown: Math.max(0, related.length - shown.length) };
}

// Everything that says who a stretch message is from stays on it.
const stretchLabel = ({ at, text, ...label }) => label;

const newestLast = (list, timeOf) => list.slice().sort((a, b) => String(timeOf(a) ?? "").localeCompare(String(timeOf(b) ?? "")));

// The Supervisor's record as the bundle shows it. A long record keeps its
// most recent entries and says how many earlier ones are not shown; `tight`
// keeps fewer, for a bundle that is still too long.
function triedShown(tried, tight) {
  const keep = tight ? { types: 6, reasons: 2, judgments: 6, cards: 4 } : { types: 12, reasons: 5, judgments: 12, cards: 8 };
  const messages = newestLast(tried.messages, (entry) => entry.lastAt);
  const judgments = newestLast(tried.judgments, (entry) => entry.lastAt);
  return {
    actionLogStartsAt: tried.actionLogStartsAt,
    messages: messages.slice(-keep.types).map((entry) => ({
      ...entry,
      whyNotDelivered: entry.whyNotDelivered.slice(0, keep.reasons).map((why) => ({ ...why, reason: cut(why.reason, 240) })),
      otherReasonsNotShown: Math.max(0, entry.whyNotDelivered.length - keep.reasons)
    })),
    earlierMessageTypesNotShown: Math.max(0, messages.length - keep.types),
    judgments: judgments.slice(-keep.judgments).map((entry) => ({ ...entry, lastReason: cut(entry.lastReason ?? "", 240) || null })),
    earlierJudgmentsNotShown: Math.max(0, judgments.length - keep.judgments),
    ledger: tried.ledger,
    cards: tried.cards.slice(-keep.cards).map((card) => ({ ...card, title: cut(card.title ?? "", 160) || null, ended: cut(card.ended, 300) })),
    earlierCardsNotShown: Math.max(0, tried.cards.length - keep.cards),
    closedAsk: tried.closedAsk ? { ...tried.closedAsk, reason: cut(tried.closedAsk.reason ?? "", 300) || null } : null
  };
}

// One session's evidence for a reviewing model. `context` holds what the
// Supervisor has on record: { snapshot, state, actionLog, now, reader }.
// Every string is secret-redacted, no string is cut without a mark, and the
// whole is bounded: the recent stretch gives way first, then the long
// single messages.
export async function buildStallEvidence(row, context = {}) {
  const now = context.now ?? Date.now();
  const reader = context.reader ?? (context.reader = createStallReader(context));
  const maxChars = context.maxChars ?? STALL_BUNDLE_CHARS;
  const facts = await readSessionFacts(row, reader);
  const record = supervisorRecord(row.key, context);
  const relayNote = (message) => (message?.relay ? relayBasis(message, record.actions, record.actionLogStartsAt) : null);
  const pr = row.pr ?? null;
  const siblings = await siblingsOf(row, context, reader, 6);
  const { actions, ...tried } = record;
  const clocks = facts.available
    ? Object.fromEntries(Object.entries(facts.clocks).map(([name, clock]) => [name, clock ? { ...clock, hoursAgo: hoursBetween(clock.at, now) } : { at: null, note: NOT_IN_THE_READ }]))
    : null;

  const assemble = ({ stretchChars, perMessage, long, tight = false }) => {
    const stretch = !facts.available ? { messages: [], omittedOlder: 0 }
      : stretchChars ? recentTranscript(facts.recent.map((message) => shownMessage(message, perMessage, relayNote(message))), stretchChars, stretchLabel)
        : { messages: [], omittedOlder: facts.recent.length };
    return redactDeep({
      handle: stallHandle(row.key),
      asOf: new Date(now).toISOString(),
      whoWroteAMessage: LABEL_NOTES,
      session: {
        title: row.title ? cut(row.title, 300) : null,
        kind: row.kind ?? null,
        repo: row.repo ?? null,
        branch: row.branch ?? null,
        // What the Supervisor's fixed rules call it today. The review is
        // there to check this, not to take it as given.
        supervisorState: row.state ?? null,
        supervisorReason: row.reason ? cut(row.reason, 400) : null,
        supervisorDecision: row.decision ? { action: row.decision.action ?? null, reason: row.decision.reason ? cut(row.decision.reason, 400) : null } : null,
        subagent: facts.subagent === true
      },
      transcript: facts.available ? {
        readFrom: facts.sources.map((source) => ({ kind: source.kind, usedForTheLatestWords: source.lead, ...source.scan })),
        ownerFirstMessage: shownMessage(facts.owner.first, long),
        ...(facts.owner.first ? {} : { ownerFirstMessageNote: facts.owner.firstKnown ? "No message typed by the owner is in this conversation." : "The owner's first message was not found in the part of the transcript that was read." }),
        ownerLastMessages: facts.owner.last.map((message) => shownMessage(message, Math.round(long * 0.6))),
        ownerMessagesInTheRead: facts.owner.countInRead,
        agentLastRealMessage: shownMessage(facts.agent.lastReal, Math.round(long * 1.6)),
        providerErrorsAfterIt: facts.agent.errorsAfter ? {
          count: facts.agent.errorsAfter.count,
          firstAt: facts.agent.errorsAfter.firstAt,
          lastAt: facts.agent.errorsAfter.last.at,
          lastLine: cut(facts.agent.errorsAfter.last.text, 600)
        } : null,
        lastTurnStopped: facts.lastStop,
        supervisorMessagesNearTheEnd: facts.supervisor.nearEnd.map((message) => shownMessage(message, Math.round(long * 0.3), relayNote(message))),
        supervisorMessagesInTheRead: facts.supervisor.countInRead,
        clocks,
        recent: {
          messages: stretch.messages,
          olderMessagesNotShown: stretch.omittedOlder,
          reachesTheStartOfTheConversation: facts.recentReachesStart && stretch.omittedOlder === 0
        }
      } : { unavailable: facts.reason },
      pullRequest: pr ? {
        ref: pr.ref ?? null,
        title: pr.title ? cut(pr.title, 200) : null,
        state: pr.state ?? null,
        draft: pr.isDraft === true,
        head: pr.headOid ?? pr.head ?? null,
        checks: pr.ci?.state ?? pr.ciState ?? null,
        failingChecks: Array.isArray(pr.ci?.failing) ? pr.ci.failing.slice(0, 8).map((check) => (typeof check === "string" ? check : check?.name ?? String(check))) : [],
        mergeable: pr.mergeable ?? pr.mergeState ?? null,
        reviewDecision: pr.reviewDecision ?? null,
        mergedAt: pr.mergedAt ?? (String(pr.state ?? "").toUpperCase() === "MERGED" ? "merged; the date is not in the Supervisor's record" : null),
        // When the Supervisor last read it. Its state may have changed since.
        readAt: pr.readAt ?? context.snapshot?.at ?? null
      } : null,
      supervisorAlreadyTried: triedShown(tried, tight),
      reach: reachOf(row, facts, context, now),
      siblings: tight ? { sessions: siblings.sessions.slice(0, 3), notShown: siblings.notShown + Math.max(0, siblings.sessions.length - 3) } : siblings
    });
  };

  // Each step gives the recent stretch less room, then the long messages,
  // and last the Supervisor's record.
  const steps = [
    { stretchChars: 9_000, perMessage: RECENT_MESSAGE_CHARS, long: 2_500 },
    { stretchChars: 6_000, perMessage: 1_500, long: 2_000 },
    { stretchChars: 3_500, perMessage: 1_000, long: 1_500 },
    { stretchChars: 1_500, perMessage: 600, long: 1_000 },
    { stretchChars: 0, perMessage: 300, long: 600 },
    { stretchChars: 0, perMessage: 300, long: 400, tight: true }
  ];
  let bundle = null;
  for (const step of steps) {
    bundle = assemble(step);
    if (JSON.stringify(bundle).length <= maxChars) break;
  }
  return bundle;
}

// ---------- the sessions the owner can see not moving ----------

function openCardsOf(key, questions) {
  return (Array.isArray(questions) ? questions : []).filter((question) => question?.status === "open"
    && (question.threadKey === key || (Array.isArray(question.threadKeys) && question.threadKeys.includes(key))));
}

// The sessions the owner can see not moving, chosen from the owner's side
// and not from the Supervisor's own decision about them: the owner typed in
// the session within the last 14 days, the agent has said nothing real for
// 24 hours or more, and the session is neither running nor recorded as done
// and quiet. Watch-only sessions are in, and so are sessions whose only open
// card is a "finished" or an error notice. Sub-agents, recovery threads the
// Supervisor started and sessions the owner never typed in are out.
// Returns the list, why every other row was left out, and what the pass cost.
export async function listOwnerVisibleStalls(snapshot, context = {}) {
  const now = context.now ?? Date.now();
  const reader = context.reader ?? (context.reader = createStallReader(context));
  const startedAt = Date.now();
  const before = { ...reader.stats };
  const typedWithinMs = context.ownerTypedWithinMs ?? STALL_OWNER_TYPED_WITHIN_MS;
  const silentMs = context.agentSilentMs ?? STALL_AGENT_SILENT_MS;
  const stalls = [];
  const leftOut = {};
  const skip = (reason) => { leftOut[reason] = (leftOut[reason] ?? 0) + 1; };
  for (const row of Array.isArray(snapshot?.threads) ? snapshot.threads : []) {
    if (!row?.key) continue;
    if (row.state === "running" || row.agentStatus === "running") { skip("running"); continue; }
    if (row.state === "done" && (row.watch?.group ?? "quiet") === "quiet") { skip("recorded as done and quiet"); continue; }
    if (/^\[OpenAGI Auto-Recovery/i.test(String(row.title ?? "").trim())) { skip("a recovery thread the Supervisor started"); continue; }
    if (row.meta?.isSubagent === true) { skip("a sub-agent"); continue; }
    const facts = await readSessionFacts(row, reader);
    if (facts.subagent) { skip("a sub-agent"); continue; }
    if (!facts.available) { skip("no transcript could be read"); continue; }
    if (!facts.agent.lastReal && !String(row.lastAgentText ?? "").trim()) { skip("no agent text"); continue; }
    const owner = facts.clocks.ownerLastTyped;
    if (!owner) { skip("no message typed by the owner"); continue; }
    if (!owner.reliable) { skip("the owner's last message cannot be dated (its time is an import time)"); continue; }
    const ownerMs = Date.parse(owner.at ?? "");
    if (!Number.isFinite(ownerMs)) { skip("the owner's last message cannot be dated (its time is an import time)"); continue; }
    if (now - ownerMs > typedWithinMs) { skip(`the owner last typed more than ${Math.round(typedWithinMs / DAY)} days ago`); continue; }
    const agent = facts.clocks.agentLastReallySpoke;
    const agentMs = Date.parse(agent?.at ?? "");
    // An agent time that is an import time is the real time or later, so a
    // silence measured from it is never overstated.
    if (agent && Number.isFinite(agentMs) && now - agentMs < silentMs) { skip(`the agent spoke within the last ${Math.round(silentMs / HOUR)} hours`); continue; }
    const openCards = openCardsOf(row.key, context.state?.questions);
    stalls.push({
      handle: stallHandle(row.key),
      key: row.key,
      title: row.title ?? null,
      state: row.state ?? null,
      kind: row.kind ?? null,
      hoursSinceOwnerTyped: hoursBetween(owner.at, now),
      hoursSinceAgentReallySpoke: agent ? hoursBetween(agent.at, now) : null,
      agentClockReliable: agent ? agent.reliable : null,
      endsOnProviderError: Boolean(facts.agent.errorsAfter),
      watchOnly: /^watch-only chat/i.test(String(row.decision?.reason ?? "")),
      openCards: openCards.map((card) => card.kind ?? "unnamed"),
      onlyNoticeCardsOpen: openCards.length > 0 && openCards.every((card) => NOTICE_CARD_KINDS.has(card.kind)),
      pullRequest: row.pr ? { ref: row.pr.ref ?? null, state: row.pr.state ?? null } : null,
      transcriptBytes: Math.max(0, ...facts.sources.map((source) => source.scan?.transcriptBytes ?? 0))
    });
  }
  stalls.sort((a, b) => (a.hoursSinceOwnerTyped ?? 0) - (b.hoursSinceOwnerTyped ?? 0));
  return {
    stalls,
    leftOut,
    cost: {
      rows: Array.isArray(snapshot?.threads) ? snapshot.threads.length : 0,
      ms: Date.now() - startedAt,
      transcriptFilesRead: reader.stats.filesRead - before.filesRead,
      paseoTimelinesRead: reader.stats.timelinesRead - before.timelinesRead,
      readingsFromCache: reader.stats.cacheHits - before.cacheHits,
      bytesRead: reader.stats.bytesRead - before.bytesRead
    }
  };
}
