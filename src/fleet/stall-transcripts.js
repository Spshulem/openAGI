// Reads what a session's records hold, for the stalled-session evidence:
// a Codex rollout file or a Claude project file of any size, and a Paseo
// timeline. Each read gives the recent stretch of the conversation, the
// user-side messages that could carry somebody's wish with the agent's reply
// to each, the agent's last real message apart from provider error lines,
// and a plain account of how far the read got.
//
// A read never decides who wrote a message. It keeps the marks and the
// record facts a message carries (the provider row's own origin, Paseo's
// client message id); stall-authorship.js turns those into a label once the
// records around the session are known.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { redactSecrets, toIso } from "./contracts.js";
import { questionText } from "./conversation.js";
import { codexOpenedBy, couldCarryAWish, readUserMarks, sendHashes, wordsDigest } from "./stall-authorship.js";
import { gateSecretText } from "./stall-secret-gate.js";

const DAY = 24 * 3_600_000;
const MIB = 1024 * 1024;

// One transcript read stops at whichever comes first.
const FILE_BUDGET_BYTES = 256 * MIB;
const FILE_BUDGET_MS = 2_000;
const CHUNK_BYTES = MIB;
// How far the forward read goes looking for the first message.
const HEAD_BYTES = 8 * MIB;
// A longer line is skipped and counted. No message row seen on the machine
// this was built on comes near it; rows this long are tool output.
const LINE_BYTES = 16 * MIB;
// A line up to this size is parsed unless its start shows it cannot hold a
// message. A longer one is parsed only when its start shows that it does.
const SMALL_LINE_BYTES = 64 * 1024;
const LINE_HEAD_BYTES = 640;
// A Codex session file's first line, which says who opened the session,
// was at most 47 KB in 1,058 files.
const FIRST_LINE_BYTES = MIB;

// The recent stretch kept from a read, before the bundle bounds it further.
// A message counts toward the stretch for no more than is kept of it, so one
// very long message does not crowd the others out.
const RECENT_MESSAGES = 60;
const RECENT_CHARS = 16_000;
const RECENT_MESSAGE_CHARS = 2_000;
const INSERT_CHARS = 400;
// User-side messages that could carry a wish, kept from before the recent
// stretch: the newest ones, and beyond them the newest whose row a person
// provably wrote. The read goes back until it holds a few and has covered
// the days the stall list looks at, or holds this many.
const WISHES_KEPT = 12;
const PROVEN_WISHES_KEPT = 6;
const WISHES_ENOUGH = 40;
const WISHES_AT_LEAST = 3;
export const WISH_SPAN_MS = 14 * DAY;
const SUPERVISOR_KEPT = 6;
// How much is kept of the texts a bundle quotes. The agent's last real
// message is kept whole up to this; beyond it the start is left out and
// said so, never the middle.
const LAST_REPORT_CHARS = 20_000;
const WISH_CHARS = 4_000;
const REPLY_CHARS = 3_000;
// Texts are redacted before they are cut. A text far longer than anything
// kept is first brought down to this, at a line or word break so no key is
// cut in two.
const REDACT_INPUT_CHARS = 60_000;
// Two records are one message only when the rollout wrote them together.
const FOLD_MS = 2_000;

// A line a provider or the app wrote in the agent's place when a turn
// failed. Each opening is one a session on the machine this was built on
// ended on.
const PROVIDER_ERROR_RE = /^(?:API Error\b|\[System Error\]|You['’]ve (?:hit|reached) your [\w .]{0,24}limit\b|You['’]re out of usage credits|Prompt is too long\b|Not logged in ·|Failed to authenticate:|Selected model is at capacity|exceeded retry limit, last status:)/i;
// What Claude Code writes where the agent had nothing to say. It is neither
// the agent's words nor an error.
const NOTHING_SAID_RE = /^No response requested\.$/;

export function isProviderErrorLine(text) {
  return PROVIDER_ERROR_RE.test(String(text ?? "").trim());
}

// ---------- kept texts ----------

// Where a long text can be cut without cutting a token in two: the nearest
// white space within a short reach of the wanted place, and failing that
// the nearest character that cannot stand inside an id or a key. A cut
// through the middle of either would leave a piece that neither the secret
// gate nor the replacing of a session's own ids recognises.
const BREAK_REACH = 200;
const BREAKS = [/\s/, /[^A-Za-z0-9_-]/];
function breakBefore(text, at) {
  for (const breaks of BREAKS) {
    for (let index = at; index > at - BREAK_REACH && index > 0; index -= 1) if (breaks.test(text[index])) return index;
  }
  return at;
}
function breakAfter(text, at) {
  for (const breaks of BREAKS) {
    for (let index = at; index < at + BREAK_REACH && index < text.length; index += 1) if (breaks.test(text[index])) return index;
  }
  return at;
}

// A text far longer than anything kept, brought down before it is redacted:
// an agent's message keeps its end, any other keeps both ends. The cut is
// made at white space so the redaction sees whole tokens beside it.
function boundedForRedaction(text, keepEnd) {
  if (text.length <= REDACT_INPUT_CHARS) return text;
  if (keepEnd) {
    const start = breakAfter(text, text.length - REDACT_INPUT_CHARS);
    return `[… the first ${start.toLocaleString("en-US")} characters of this message are not shown …]\n${text.slice(start).trimStart()}`;
  }
  const headEnd = breakBefore(text, REDACT_INPUT_CHARS / 2);
  const tailStart = breakAfter(text, text.length - REDACT_INPUT_CHARS / 2);
  return `${text.slice(0, headEnd)}\n[… ${(tailStart - headEnd).toLocaleString("en-US")} characters left out here …]\n${text.slice(tailStart).trimStart()}`;
}

// Through the product's shared redaction and then the stricter gate, before
// any cut: a cut through the middle of a key would leave a piece of it that
// no longer looks like one.
function cleaned(text, { keepEnd = false } = {}) {
  return gateSecretText(redactSecrets(boundedForRedaction(String(text ?? "").trim(), keepEnd))).text;
}

// The end of a long text, with a mark saying how much of its start is not
// shown. Used for what the agent said: its closing lines carry what it
// needs and what it found, and must not fall into a cut. The cut falls
// where no token is cut in two, and is made only when it leaves out at
// least twice what its own mark adds: a cut that saves a few characters
// hides something for nothing, so such a text stays whole, a little over
// its bound.
const worthCutting = (leftOut, mark) => leftOut >= 2 * mark.length;
export function startOmitted(text, max) {
  if (text.length <= max) return text;
  const start = breakAfter(text, text.length - max);
  const mark = `[… the first ${start.toLocaleString("en-US")} characters of this message are not shown …]\n`;
  return worthCutting(start, mark) ? `${mark}${text.slice(start).trimStart()}` : text;
}

// The two ends of a long text, with a mark between them saying how much was
// left out. Used for a user-side message, which says what it wants at its
// start and often again at its end. The same two rules hold for the cut.
export function middleCut(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const headEnd = breakBefore(text, head);
  const tailStart = breakAfter(text, text.length - (max - head));
  const mark = `\n[… ${(tailStart - headEnd).toLocaleString("en-US")} characters left out here …]\n`;
  return worthCutting(tailStart - headEnd, mark) ? `${text.slice(0, headEnd)}${mark}${text.slice(tailStart).trimStart()}` : text;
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
  const rowAt = toIso(row.timestamp);
  return Number.isFinite(made) && made > 0 ? { at: toIso(made * 1000), rowAt, made: true } : { at: rowAt, rowAt, made: false };
}

// What a Codex session file's first row says about the session: who opened
// it and on which account.
function codexSessionFacts(payload) {
  return {
    openedBy: codexOpenedBy(payload),
    // A usage limit belongs to an account at a model provider, not to a
    // session.
    account: payload.creator_account_id ? { provider: payload.model_provider ?? null, id: String(payload.creator_account_id) } : null,
    nativeId: payload.id ?? payload.session_id ?? null
  };
}

function codexMessages(row) {
  const payload = row.payload ?? {};
  const time = codexTime(row, payload);
  const agent = (text, form, extra = {}) => [{ side: "agent", text, form, ...time, ...extra }];
  const user = (text, form, extra = {}) => [{ side: "user", text, form, ...time, ...extra }];
  if (row.type === "session_meta") {
    const session = codexSessionFacts(payload);
    return [{ side: "meta", cwd: payload.cwd ?? null, subagent: session.openedBy?.subagent === true, session }];
  }
  if (row.type === "event_msg") {
    if (payload.type === "user_message") return user(payload.message, "event");
    if (payload.type === "agent_message" && payload.delivery !== "async") return agent(payload.message, "event");
    // The turn's closing summary repeats the agent's last message.
    if (payload.type === "task_complete") return agent(payload.last_agent_message, "summary");
    if (payload.type === "error" || payload.type === "stream_error") return agent(payload.message, "event", { error: true });
    if (payload.type === "turn_aborted") return [{ side: "stop", ...time, reason: payload.reason ?? null }];
    if (payload.type === "item_completed") {
      const item = payload.item ?? {};
      if (item.type === "AgentMessage" && item.delivery !== "async") return agent(partsText(item.content), "completed");
      if (item.type === "UserMessage") return user(partsText(item.content), "completed");
    }
    return [];
  }
  if (row.type !== "response_item") return [];
  if (payload.type === "message" && payload.role === "assistant") return agent(partsText(payload.content), "item");
  if (payload.type === "message" && payload.role === "user") {
    // Codex says what a user item holds. Anything but typed text (the
    // AGENTS.md instructions, the environment block, a heartbeat) is
    // injected context.
    const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
    return user(partsText(payload.content), "item", Array.isArray(kinds) && !kinds.includes("user.text") ? { injected: true } : {});
  }
  if (payload.type === "function_call" && /(?:^|__)request_user_input(?:_async)?$/.test(payload.name ?? "")) {
    try { return agent(questionText(typeof payload.arguments === "string" ? JSON.parse(payload.arguments) : payload.arguments), "item"); } catch { return []; }
  }
  return [];
}

// What Claude records about where a user row came from, kept with the
// message: it is the provider's own word on who sent it.
function claudeRowFacts(row, extra = {}) {
  const facts = {
    entrypoint: row.entrypoint ?? null,
    origin: row.origin?.kind ?? null,
    turnOrigin: row.turnOrigin ?? null,
    promptSource: row.promptSource ?? null,
    isMeta: row.isMeta === true,
    isCompactSummary: row.isCompactSummary === true,
    ...extra
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== null && value !== false));
}

// The agent's own words in a Claude assistant row: its text and a question
// it put to the owner. A message it sent to another session's socket (an
// acknowledgement, a hand-off) is tool traffic, not what it said here.
function claudeAgentWords(content) {
  const blocks = Array.isArray(content) ? content : [];
  const question = blocks.filter((block) => block?.type === "tool_use" && /(?:^|__)AskUserQuestion$/.test(block.name ?? ""))
    .map((block) => questionText(block.input)).filter(Boolean).join("\n\n");
  return [partsText(content), question].filter(Boolean).join("\n\n");
}

function claudeMessages(row) {
  // A side chain is a sub-agent's exchange kept in the same file.
  if (row.isSidechain) return [];
  const at = toIso(row.timestamp);
  const time = { at, rowAt: at, made: false, form: "row" };
  const meta = typeof row.cwd === "string" && row.cwd ? [{ side: "meta", cwd: row.cwd, subagent: false }] : [];
  if (row.type === "assistant") {
    // The harness writes a failed request as an assistant row of its own
    // and flags it; the text decides for any other row.
    return [...meta, { side: "agent", text: claudeAgentWords(row.message?.content), ...time, ...(row.isApiErrorMessage === true ? { error: true } : {}) }];
  }
  if (row.type === "attachment") {
    // A prompt that arrived while the agent was busy is stored as a queued
    // command and never written again as a user row.
    const queued = row.attachment;
    if (queued?.type !== "queued_command" || queued.commandMode !== "prompt") return meta;
    const queuedAt = toIso(row.timestamp ?? queued.timestamp);
    return [...meta, {
      side: "user",
      text: partsText(queued.prompt),
      at: queuedAt,
      rowAt: queuedAt,
      made: false,
      form: "row",
      row: claudeRowFacts(row, { origin: queued.origin?.kind ?? null, isMeta: queued.isMeta === true, queued: true })
    }];
  }
  if (row.type !== "user") return meta;
  const content = row.message?.content;
  if (Array.isArray(content) && content.some((block) => block?.type === "tool_result")) return meta;
  const text = partsText(content);
  if (/^\[Request interrupted/.test(text.trim())) return [...meta, { side: "stop", ...time, reason: "interrupted" }];
  return [...meta, { side: "user", text, ...time, row: claudeRowFacts(row) }];
}

// Whether a line can hold a message, judged from its first bytes alone, so
// that megabytes of tool output are stepped over without being parsed. The
// patterns allow white space around a colon: a file written by a tool that
// formats its JSON is read the same as a compact one.
const field = (name, value) => `"${name}"\\s*:\\s*${value}`;
const CODEX_USER_LINE_RE = new RegExp([
  field("type", '"user_message"'),
  field("item", `\\{\\s*${field("type", '"UserMessage"')}`),
  `${field("type", '"message"')}[^{}]{0,200}${field("role", '"user"')}`,
  `${field("role", '"user"')}[^{}]{0,200}${field("type", '"message"')}`,
  field("type", '"session_meta"')
].join("|"));
const CODEX_AGENT_LINE_RE = new RegExp([
  field("type", '"(?:agent_message|task_complete|error|stream_error|turn_aborted)"'),
  field("item", `\\{\\s*${field("type", '"AgentMessage"')}`),
  `${field("type", '"message"')}[^{}]{0,200}${field("role", '"assistant"')}`,
  `${field("role", '"assistant"')}[^{}]{0,200}${field("type", '"message"')}`
].join("|"));
const CODEX_CALL_RE = new RegExp(field("type", '"function_call"'));
const CODEX_CALL_OUTPUT_RE = new RegExp(field("type", '"function_call_output"'));
const CLAUDE_SIDECHAIN_RE = new RegExp(field("isSidechain", "true"));
const CLAUDE_TOOL_RESULT_RE = new RegExp(`${field("role", '"user"')}\\s*,\\s*${field("content", `\\[\\s*\\{\\s*"(?:tool_use_id"|${field("type", '"tool_result"')})`)}`);
const CLAUDE_USER_TEXT_RE = new RegExp(`${field("role", '"user"')}\\s*,\\s*"content"\\s*:\\s*(?:"|\\[\\s*\\{\\s*${field("type", '"text"')})`);
const CLAUDE_ASSISTANT_RE = new RegExp(`${field("role", '"assistant"')}|"message"\\s*:\\s*\\{\\s*"(?:model|id)"`);
const CLAUDE_ASSISTANT_TEXT_RE = new RegExp(`"content"\\s*:\\s*\\[\\s*\\{\\s*${field("type", '"text"')}`);

function codexLineWanted(head, bytes) {
  if (CODEX_USER_LINE_RE.test(head) || CODEX_AGENT_LINE_RE.test(head)) return true;
  // A question to the owner is a function call; other calls and their
  // output are not messages.
  return bytes <= SMALL_LINE_BYTES && CODEX_CALL_RE.test(head) && !CODEX_CALL_OUTPUT_RE.test(head);
}

function claudeLineWanted(head, bytes) {
  if (CLAUDE_SIDECHAIN_RE.test(head) || CLAUDE_TOOL_RESULT_RE.test(head)) return false;
  if (bytes <= SMALL_LINE_BYTES) return true;
  return CLAUDE_USER_TEXT_RE.test(head) || (CLAUDE_ASSISTANT_RE.test(head) && CLAUDE_ASSISTANT_TEXT_RE.test(head));
}

const FORMATS = Object.freeze({
  codex: { source: "codex-rollout", wanted: codexLineWanted, messages: codexMessages },
  claude: { source: "claude-project", wanted: claudeLineWanted, messages: claudeMessages }
});

// ---------- what one read of one record found ----------

// One message as the read keeps it while it gathers. `full` is the cleaned
// text; what is kept of it is decided when the read is finished and it is
// known what the message is to the evidence.
function gatheredMessage(source, entry) {
  const raw = String(entry.text ?? "").trim();
  if (!raw) return null;
  const base = {
    at: entry.at ?? null,
    rowAt: entry.rowAt ?? entry.at ?? null,
    made: Boolean(entry.made),
    forms: new Set([entry.form ?? "row"]),
    ...(entry.clockReliable === false ? { clockReliable: false } : {}),
    ...(Number.isFinite(entry.seq) ? { seq: entry.seq } : {}),
    ...(entry.boxAt ? { boxAt: entry.boxAt } : {})
  };
  if (entry.side === "user") {
    const marks = entry.injected ? { opening: "insert", text: raw, insert: "context an app supplied" } : readUserMarks(raw, entry.row ?? null);
    if (!marks) return null;
    const { text, ...kept } = marks;
    return {
      side: "user",
      ...base,
      full: cleaned(text),
      marks: kept,
      hashes: sendHashes(raw),
      digest: wordsDigest(text),
      source,
      ...(entry.row && Object.keys(entry.row).length ? { row: entry.row } : {}),
      ...(entry.paseo ? { paseo: entry.paseo } : {}),
      ...(entry.clientId ? { clientId: entry.clientId } : {})
    };
  }
  if (NOTHING_SAID_RE.test(raw)) return null;
  return { side: entry.error || isProviderErrorLine(raw) ? "error" : "agent", ...base, full: cleaned(raw, { keepEnd: true }) };
}

// Whether a row's own record says a person wrote it, so it is worth keeping
// from further back than the newest few. Claude's word that a person is the
// origin counts only where a person types: through the SDK a host program
// names the origin of every prompt it sends.
const provenRow = (message) => message.paseo === "message-box" || message.row?.entrypoint === "cli" || (message.row?.origin === "human" && message.row.promptSource === "typed");

// Gathers messages handed to it newest first and keeps what the evidence
// needs: the recent stretch, the user-side messages that could carry a wish
// with the agent's reply to each, the Supervisor's messages near the end,
// the agent's last real message and the error lines after it.
class Reading {
  // `until`: messages stamped after this moment are left out, so a read can
  // be taken as of a past moment (a stored snapshot, a test). `depth`:
  // "shallow" stops once the agent's last real message is in hand, which is
  // all the stall list needs to tell that an agent spoke lately.
  constructor(source, { until = null, depth = "deep" } = {}) {
    this.source = source;
    this.until = Number.isFinite(until) ? until : null;
    this.depth = depth;
    this.tail = [];
    this.tailChars = 0;
    this.olderWishes = [];
    this.olderProven = 0;
    this.earliestWish = null;
    this.olderSupervisor = [];
    this.counts = { messages: 0, userSide: 0, agent: 0, couldCarryAWish: 0, supervisor: 0 };
    this.agentLastReal = null;
    this.errorsAfter = { count: 0, last: null, firstAt: null };
    this.lastStop = null;
    this.cwd = null;
    this.subagent = false;
    this.session = null;
    this.previous = null;
    this.lastAgent = null;
    this.replyFirst = null;
    this.replyLast = null;
    this.replyErrors = 0;
    this.earliestAt = null;
    this.earliestIsImportTime = false;
    this.newestAt = null;
    this.next = 0;
  }

  get tailFull() {
    return this.tail.length >= RECENT_MESSAGES || this.tailChars >= RECENT_CHARS;
  }

  get satisfied() {
    if (!this.agentLastReal) return false;
    // A shallow read wants only the agent's last real message. It goes one
    // message past it, so a second record of that message is folded in.
    if (this.depth === "shallow") return this.previous !== this.agentLastReal;
    if (!this.tailFull || this.counts.couldCarryAWish < WISHES_AT_LEAST) return false;
    const span = Date.parse(this.newestAt ?? "") - Date.parse(this.earliestAt ?? "");
    return this.counts.couldCarryAWish >= WISHES_ENOUGH || span >= WISH_SPAN_MS;
  }

  meta(entry) {
    this.cwd ??= entry.cwd ?? null;
    if (entry.subagent) this.subagent = true;
    if (entry.session) this.session = entry.session;
  }

  // Whether this record is the message just kept, written a second time. A
  // Codex rollout writes one message as a response item and an event within
  // moments of each other; the record forms differ and the rows are stamped
  // together. The same words typed again later, or twice in the same form,
  // are separate messages, and a fold never reaches past the one message
  // before it, so three "continue" messages stay three.
  foldIntoPrevious(message) {
    const previous = this.previous;
    if (!previous || previous.side !== message.side) return false;
    const form = [...message.forms][0];
    if (previous.forms.has(form)) return false;
    const apart = Math.abs(Date.parse(previous.rowAt ?? "") - Date.parse(message.rowAt ?? ""));
    if (!(apart <= FOLD_MS)) return false;
    const same = previous.full === message.full
      // One record of a typed message can carry its attachment's tag.
      || (message.side === "user" && (previous.full.startsWith(message.full) || message.full.startsWith(previous.full)));
    if (!same) return false;
    previous.forms.add(form);
    // The time Codex recorded for when the message was made is its real
    // time; otherwise the time already kept stays.
    if (message.made && !previous.made) Object.assign(previous, { at: message.at, made: true });
    if (message.full.length > previous.full.length) previous.full = message.full;
    if (message.side === "user") previous.hashes = [...new Set([...previous.hashes, ...message.hashes])];
    return true;
  }

  // A Codex turn's closing summary repeats the agent's last message, written
  // when the turn ends. It is that message, at the time and place the
  // message itself was written.
  foldSummary(message) {
    const last = this.lastAgent;
    if (message.side !== "agent" || !last || last.side !== "agent" || last.full !== message.full || last.summaryFolded) return false;
    const lastIsSummary = last.forms.has("summary") && last.forms.size === 1;
    const thisIsSummary = message.forms.has("summary");
    if (lastIsSummary === thisIsSummary) return false;
    if (lastIsSummary) {
      Object.assign(last, { at: message.at, rowAt: message.rowAt, made: message.made, order: this.next });
      this.next += 1;
    }
    for (const form of message.forms) last.forms.add(form);
    last.summaryFolded = true;
    return true;
  }

  // One row's message, newest first. Returns the message kept, or null.
  add(entry) {
    if (entry.side === "meta") { this.meta(entry); return null; }
    if (this.until !== null && Date.parse(entry.at ?? "") > this.until) return null;
    if (entry.at && (!this.earliestAt || entry.at < this.earliestAt)) {
      this.earliestAt = entry.at;
      this.earliestIsImportTime = entry.clockReliable === false;
    }
    if (entry.at && (!this.newestAt || entry.at > this.newestAt)) this.newestAt = entry.at;
    if (entry.side === "stop") {
      this.lastStop ??= { at: entry.at ?? null, reason: entry.reason ?? null };
      return null;
    }
    const message = gatheredMessage(this.source, entry);
    if (!message) return null;
    if (this.foldIntoPrevious(message) || this.foldSummary(message)) return null;
    message.order = this.next;
    this.next += 1;
    this.previous = message;
    this.counts.messages += 1;
    if (message.side === "user") {
      this.counts.userSide += 1;
      const wish = couldCarryAWish(message.marks);
      if (message.marks.opening !== "insert") {
        // The agent's messages seen since the last user-side message are
        // the ones that followed this one.
        if (wish) message.reply = { first: this.replyFirst, last: this.replyLast, providerErrors: this.replyErrors };
        this.replyFirst = null;
        this.replyLast = null;
        this.replyErrors = 0;
      }
      if (wish) {
        this.counts.couldCarryAWish += 1;
        message.wish = true;
        // Read newest first, the last one seen is the earliest.
        this.earliestWish = message;
        if (this.tailFull) {
          const newestFull = this.olderWishes.length - this.olderProven >= WISHES_KEPT;
          if (!newestFull) this.olderWishes.push(message);
          else if (provenRow(message) && this.olderProven < PROVEN_WISHES_KEPT) {
            this.olderProven += 1;
            this.olderWishes.push(message);
          }
        }
      } else if (message.marks.opening === "openagi") {
        this.counts.supervisor += 1;
        if (this.tailFull && this.counts.supervisor <= SUPERVISOR_KEPT) this.olderSupervisor.push(message);
      }
    } else if (message.side === "error") {
      if (!this.agentLastReal) {
        this.errorsAfter.count += 1;
        this.errorsAfter.last ??= message;
        this.errorsAfter.firstAt = message.at;
      }
      this.replyErrors += 1;
    } else {
      this.counts.agent += 1;
      this.agentLastReal ??= message;
      this.lastAgent = message;
      this.replyFirst = message;
      this.replyLast ??= message;
    }
    if (!this.tailFull) {
      this.tail.push(message);
      this.tailChars += Math.min(message.full.length, message.marks?.opening === "insert" ? INSERT_CHARS : RECENT_MESSAGE_CHARS);
    }
    return message;
  }
}

// A gathered message as it is kept: its text cut to what its place in the
// evidence needs, with a mark wherever something was left out.
function keptMessage(message, chars) {
  if (!message) return null;
  const { full, forms, made, rowAt, summaryFolded, reply, wish, ...rest } = message;
  // A reply keeps its end, as the agent's last report does: what the agent
  // concluded or asked for stands in its closing lines.
  const keptReply = (entry) => ({ at: entry.at, ...(entry.clockReliable === false ? { clockReliable: false } : {}), text: startOmitted(entry.full, REPLY_CHARS) });
  return {
    ...rest,
    text: message.side === "agent" ? startOmitted(full, chars) : middleCut(full, chars),
    ...(wish ? { wish: true } : {}),
    ...(reply ? {
      reply: {
        first: reply.first ? keptReply(reply.first) : null,
        // The turn's closing message, when the agent said more than one thing.
        last: reply.last && reply.last !== reply.first ? keptReply(reply.last) : null,
        providerErrors: reply.providerErrors
      }
    } : {})
  };
}

function finishReading(reading, { first, firstKnown, scan }) {
  const charsFor = (message) => (message === reading.agentLastReal ? LAST_REPORT_CHARS
    : message.wish ? WISH_CHARS : message.marks?.opening === "insert" ? INSERT_CHARS : RECENT_MESSAGE_CHARS);
  const kept = (message) => keptMessage(message, charsFor(message));
  // Oldest first, by the order the records were written in.
  const oldestFirst = (list) => list.slice().sort((a, b) => b.order - a.order).map(kept);
  return {
    source: reading.source,
    available: true,
    scan: { ...scan, messagesRead: reading.counts.messages, readBackTo: reading.earliestAt, ...(reading.earliestIsImportTime ? { readBackToIsImportTime: true } : {}) },
    session: reading.session,
    tail: oldestFirst(reading.tail),
    olderWishes: oldestFirst(reading.olderWishes),
    olderSupervisor: oldestFirst(reading.olderSupervisor),
    // Null with firstKnown false: the read did not reach the start of the
    // conversation, so the first message is not known, not absent.
    first: first ?? null,
    firstKnown,
    agentLastReal: reading.agentLastReal ? kept(reading.agentLastReal) : null,
    // Provider error lines written after the agent's last real message.
    errorsAfter: reading.errorsAfter.count
      ? { count: reading.errorsAfter.count, last: keptMessage(reading.errorsAfter.last, 600), firstAt: reading.errorsAfter.firstAt }
      : null,
    lastStop: reading.lastStop,
    counts: reading.counts,
    cwd: reading.cwd,
    subagent: reading.subagent
  };
}

// The earliest user-side message of a read that could carry a wish. It is
// tracked on its own: the lists above keep only the newest.
function earliestWish(reading) {
  return reading.earliestWish ? keptMessage(reading.earliestWish, WISH_CHARS) : null;
}

// Gathers the first message of a conversation from records handed to it
// oldest first: the first user-side message that could carry a wish, and
// the agent's first reply to it.
class Opening {
  constructor(source, until = null) {
    this.source = source;
    this.until = Number.isFinite(until) ? until : null;
    this.first = null;
    this.reply = null;
    this.done = false;
    this.cwd = null;
    this.subagent = false;
    this.session = null;
  }

  add(entry) {
    if (entry.side === "meta") {
      this.cwd ??= entry.cwd ?? null;
      if (entry.subagent) this.subagent = true;
      if (entry.session) this.session = entry.session;
      return;
    }
    if (this.done || entry.side === "stop") return;
    if (this.until !== null && Date.parse(entry.at ?? "") > this.until) return;
    const message = gatheredMessage(this.source, entry);
    if (!message) return;
    if (!this.first) {
      if (message.side === "user" && couldCarryAWish(message.marks)) this.first = Object.assign(message, { wish: true });
      return;
    }
    // The first message written a second time in another record form.
    if (message.side === "user" && message.digest === this.first.digest && Math.abs(Date.parse(message.rowAt ?? "") - Date.parse(this.first.rowAt ?? "")) <= FOLD_MS) {
      if (message.made && !this.first.made) Object.assign(this.first, { at: message.at, made: true });
      return;
    }
    if (message.side === "agent") this.reply = message;
    // The next user-side message ends the first exchange, answered or not.
    if (message.side === "agent" || (message.side === "user" && message.marks.opening !== "insert")) this.done = true;
  }

  get message() {
    if (!this.first) return null;
    return keptMessage({ ...this.first, reply: { first: this.reply, last: null, providerErrors: 0 } }, WISH_CHARS);
  }
}

// ---------- a transcript file of any size, in bounded pieces ----------

// The messages in one line, or how the line failed: "long" (over the line
// bound, skipped), "unparsed" (not JSON) or "unrecognised" (JSON that is
// not a transcript row).
function lineMessages(format, line) {
  if (line.length < 2) return [];
  if (line.length > LINE_BYTES) return "long";
  const head = line.toString("latin1", 0, Math.min(line.length, LINE_HEAD_BYTES));
  if (!format.wanted(head, line.length)) return [];
  let row;
  try { row = JSON.parse(line.toString("utf8")); } catch { return "unparsed"; }
  if (!row || typeof row !== "object" || typeof row.type !== "string") return "unrecognised";
  return format.messages(row);
}

// What a read may spend, and its count of lines it could not use. `pause`
// gives the event loop a turn when the read has run long enough; time spent
// paused is not charged to the read.
function readBudget({ maxBytes, maxMs, clock, pause }) {
  const budget = {
    bytes: 0,
    workMs: 0,
    since: clock(),
    linesTooLong: 0,
    linesNotParsed: 0,
    linesNotRecognised: 0,
    spent() {
      if (budget.bytes >= maxBytes) return "the byte budget";
      return budget.workMs + (clock() - budget.since) >= maxMs ? "the time budget" : null;
    },
    async breathe() {
      if (!pause) return;
      budget.workMs += clock() - budget.since;
      await pause();
      budget.since = clock();
    },
    count(failure) {
      if (failure === "long") budget.linesTooLong += 1;
      else if (failure === "unparsed") budget.linesNotParsed += 1;
      else budget.linesNotRecognised += 1;
    }
  };
  return budget;
}

// One piece of the file. Only the bytes the read returned are used: a file
// that shrank while it was read gives a short piece, never the buffer's
// leftover memory.
function readPiece(fd, start, length, budget) {
  const chunk = Buffer.allocUnsafe(length);
  const got = fs.readSync(fd, chunk, 0, length, start);
  budget.bytes += got;
  return got === length ? chunk : chunk.subarray(0, got);
}

// Hands every complete line of [0, size) to onLine, last line first, one
// chunk at a time. Stops when onLine returns true or the budget is spent.
// Returns the offset every line at or after which has been handed over.
async function readBackward(fd, size, budget, onLine) {
  let end = size;
  let doneFrom = size;
  // The start of a line whose first bytes lie before `end`.
  let carry = null;
  let tooLong = false;
  while (end > 0) {
    const stop = budget.spent();
    if (stop) return { doneFrom, stoppedBy: stop };
    await budget.breathe();
    const start = Math.max(0, end - CHUNK_BYTES);
    const chunk = readPiece(fd, start, end - start, budget);
    if (chunk.length < end - start) return { doneFrom, stoppedBy: "the file changing while it was read" };
    let hi = chunk.length;
    for (let newline = chunk.lastIndexOf(10, hi - 1); newline !== -1; newline = chunk.lastIndexOf(10, hi - 1)) {
      const piece = chunk.subarray(newline + 1, hi);
      const line = carry ? Buffer.concat([piece, carry]) : piece;
      const skipped = tooLong;
      carry = null;
      tooLong = false;
      doneFrom = start + newline + 1;
      if (skipped) budget.count("long");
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
  if (tooLong) budget.count("long");
  else if (carry?.length) onLine(carry);
  return { doneFrom: 0, stoppedBy: null };
}

// Hands every complete line of [0, limit) to onLine, first line first.
async function readForward(fd, limit, budget, onLine) {
  let offset = 0;
  let carry = null;
  let tooLong = false;
  while (offset < limit) {
    if (budget.spent()) return;
    await budget.breathe();
    const want = Math.min(CHUNK_BYTES, limit - offset);
    const chunk = readPiece(fd, offset, want, budget);
    let lo = 0;
    for (let newline = chunk.indexOf(10, lo); newline !== -1; newline = chunk.indexOf(10, lo)) {
      const piece = chunk.subarray(lo, newline);
      const line = carry ? Buffer.concat([carry, piece]) : piece;
      const skipped = tooLong;
      carry = null;
      tooLong = false;
      lo = newline + 1;
      if (skipped) budget.count("long");
      else if (onLine(line)) return;
    }
    if (chunk.length < want) return;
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

// What the first line of a Codex session file says about the session. Read
// on its own because a read from the end rarely reaches it.
function codexFirstLine(fd, size) {
  const length = Math.min(size, FIRST_LINE_BYTES);
  if (!length) return null;
  const chunk = Buffer.allocUnsafe(length);
  const got = fs.readSync(fd, chunk, 0, length, 0);
  const newline = chunk.subarray(0, got).indexOf(10);
  if (newline <= 0) return null;
  try {
    const row = JSON.parse(chunk.toString("utf8", 0, newline));
    return row?.type === "session_meta" && row.payload ? { ...codexSessionFacts(row.payload), cwd: row.payload.cwd ?? null } : null;
  } catch {
    return null;
  }
}

// Reads a Codex rollout file or a Claude project file of any size.
// Backwards from the end until it holds the recent stretch, the agent's last
// real message and the user-side messages that could carry a wish; then
// forwards from the start for the first message, when the backward read did
// not get that far. `kind` is "codex" or "claude". `pause`, when given, is
// awaited between pieces so a long read does not hold the event loop. Never
// throws: a file that cannot be read comes back as { available: false,
// reason }.
export async function readTranscriptFile(file, kind, { maxBytes = FILE_BUDGET_BYTES, maxMs = FILE_BUDGET_MS, until = null, depth = "deep", clock = Date.now, pause = null } = {}) {
  const format = FORMATS[kind];
  if (!format) return { source: null, available: false, reason: `no transcript reader for "${kind}" sessions` };
  let fd;
  try { fd = fs.openSync(file, "r"); } catch { return { source: format.source, available: false, reason: "the transcript file could not be opened" }; }
  try {
    const { size } = fs.fstatSync(fd);
    const budget = readBudget({ maxBytes, maxMs, clock, pause });
    const reading = new Reading(format.source, { until, depth });
    const take = (line, into) => {
      const messages = lineMessages(format, line);
      if (typeof messages === "string") { budget.count(messages); return; }
      // Within one line the messages are in written order.
      if (into === reading) for (let index = messages.length - 1; index >= 0; index -= 1) reading.add(messages[index]);
      else for (const message of messages) into.add(message);
    };
    const back = await readBackward(fd, size, budget, (line) => {
      take(line, reading);
      return reading.satisfied;
    });
    const tailBytes = budget.bytes;
    let first = back.doneFrom === 0 ? earliestWish(reading) : null;
    let firstKnown = back.doneFrom === 0;
    if (back.doneFrom > 0 && depth !== "shallow") {
      // Only complete lines the backward read has not seen, so nothing is
      // counted twice. The start of the file is read whatever the backward
      // read spent: it is bounded by HEAD_BYTES on its own.
      const limit = Math.min(back.doneFrom, HEAD_BYTES);
      const opening = new Opening(format.source, until);
      const headBudget = readBudget({ maxBytes: HEAD_BYTES + CHUNK_BYTES, maxMs, clock, pause });
      await readForward(fd, limit, headBudget, (line) => {
        take(line, opening);
        return opening.done;
      });
      first = opening.message;
      firstKnown = Boolean(first) || limit === back.doneFrom;
      if (!first && firstKnown) first = earliestWish(reading);
      reading.cwd ??= opening.cwd;
      reading.subagent ||= opening.subagent;
      reading.session ??= opening.session;
      budget.bytes += headBudget.bytes;
      for (const name of ["linesTooLong", "linesNotParsed", "linesNotRecognised"]) budget[name] += headBudget[name];
    }
    if (kind === "codex" && !reading.session) {
      const facts = codexFirstLine(fd, size);
      if (facts) {
        const { cwd, ...session } = facts;
        reading.session = session;
        reading.cwd ??= cwd;
        reading.subagent ||= session.openedBy?.subagent === true;
      }
    }
    return finishReading(reading, {
      first,
      firstKnown,
      scan: {
        transcriptBytes: size,
        bytesRead: budget.bytes,
        readWholeTranscript: back.doneFrom === 0,
        // Why the backward read stopped before the start: it had what it
        // needed ("enough"), a budget ran out, or the file changed.
        tailStoppedBy: back.stoppedBy,
        tailBytesRead: tailBytes,
        depth,
        // A budget that ran out leaves older messages unread: what was not
        // found is then unknown, not absent.
        searchComplete: back.stoppedBy === null || (back.stoppedBy === "enough" && depth !== "shallow"),
        linesTooLongToRead: budget.linesTooLong,
        linesNotParsed: budget.linesNotParsed,
        linesNotRecognised: budget.linesNotRecognised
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
const PASEO_AGENT_ROWS = RECENT_MESSAGES * 2;
// A second that this many user rows of one timeline share is the moment
// their history was imported: nobody sends three messages in one second.
const IMPORT_SECOND_ROWS = 3;

export function paseoStatements(db) {
  // An older Paseo has no client message id column; its rows are read
  // without one.
  const columns = db.prepare("SELECT name FROM pragma_table_info('timeline_rows')").all().map((column) => column.name);
  const clientId = columns.includes("client_message_id") ? "client_message_id" : "NULL AS client_message_id";
  const rows = (order, compare) => db.prepare(
    `SELECT seq_start, row, ${clientId} FROM timeline_rows WHERE scope_id = ? AND item_type = ? AND retired_by IS NULL AND seq_start ${compare} ? ORDER BY seq_start ${order} LIMIT ?`
  );
  return {
    scope: db.prepare("SELECT id, next_seq FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL"),
    scopes: db.prepare("SELECT agent_id, next_seq FROM timeline_scopes WHERE subagent_id IS NULL"),
    newest: rows("DESC", "<"),
    oldest: rows("ASC", ">"),
    text: db.prepare("SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq"),
    counts: db.prepare("SELECT item_type, COUNT(*) AS rows FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL AND item_type IN ('user_message', 'assistant_message') GROUP BY item_type"),
    userStamps: db.prepare("SELECT json_extract(row, '$.timestamp') AS stamp FROM timeline_rows WHERE scope_id = ? AND item_type = 'user_message' AND retired_by IS NULL")
  };
}

// What the client message id on a Paseo row says about the sender. The
// Paseo app's own message box (and its new-chat box) writes
// "msg_<time>_<random>"; a program that sends through Paseo's programming
// interface supplies an id of its own, and OpenAGI's is a UUID; Paseo's
// automatic resume writes "auto-resume:..."; a row Paseo rebuilt from a
// provider's history has none.
function paseoClientKind(id) {
  const text = String(id ?? "").trim();
  if (!text) return "none";
  if (/^(?:draft_)?msg_\d+_[a-z0-9]+$/.test(text)) return "message-box";
  if (/^auto-resume:/.test(text)) return "auto-resume";
  return "api";
}

// The moment a message was typed, which the Paseo app's message box writes
// into the id it gives the message ("msg_<milliseconds>_<random>"). In 743
// rows on the machine this was built on it was never later than the row's
// own time and within five seconds of it in 652; it stays true when the
// row's own time is the time of an import.
function messageBoxTime(id) {
  const ms = Number(/^(?:draft_)?msg_(\d{12,14})_/.exec(String(id ?? ""))?.[1]);
  return Number.isFinite(ms) ? toIso(ms) : null;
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
  const at = toIso(parsed?.timestamp);
  const clientId = type === "user_message" ? String(record.client_message_id ?? parsed?.item?.clientMessageId ?? "").trim() : "";
  const sender = type === "user_message" ? paseoClientKind(clientId) : null;
  const boxAt = sender === "message-box" ? messageBoxTime(clientId) : null;
  return {
    seq: Number(record.seq_start),
    side: type === "user_message" ? "user" : "agent",
    text,
    at,
    rowAt: at,
    made: false,
    form: "row",
    ...(sender ? { paseo: sender } : {}),
    // Kept so a turn Paseo glued from several waiting messages can be paired
    // with the rows of its pieces by the ids its tags quote.
    ...(clientId ? { clientId } : {}),
    ...(boxAt ? { boxAt } : {})
  };
}

// Reads one agent's timeline from Paseo's database: the newest messages of
// each side merged in order, then further back through the user side alone
// for older messages that could carry a wish, with the agent's reply to
// each, then the user side from the start for the first. A stamp shared by
// many rows of one timeline is the moment their history was imported, and
// is marked unreliable.
export function readPaseoTimeline(statements, agentId, { maxRows = 4_000, until = null } = {}) {
  const unavailable = (reason) => ({ source: "paseo-timeline", available: false, reason });
  const scope = statements.scope.get(agentId);
  if (!scope) return unavailable("Paseo holds no timeline for this agent");
  const scopeId = scope.id;
  let rowsRead = 0;
  const page = (statement, type, from, limit) => {
    const records = statement.all(scopeId, type, from, limit);
    rowsRead += records.length;
    return records.map((record) => paseoRowMessage(statements, scopeId, type, record)).filter(Boolean);
  };
  const top = Number.MAX_SAFE_INTEGER;
  const users = page(statements.newest, "user_message", top, PASEO_PAGE_ROWS);
  const agents = page(statements.newest, "assistant_message", top, PASEO_AGENT_ROWS);
  // Paseo keeps a scope for a chat it holds no rows of (a migrated chat that
  // was never opened on this machine).
  if (!users.length && !agents.length) return unavailable("Paseo holds no messages of this agent's timeline");

  // Import stamps. Rows of one import share one stamp: to the millisecond
  // for a pair, or to the second across many of the user side's rows.
  const exact = new Map();
  for (const message of [...users, ...agents]) if (message.at) exact.set(message.at, (exact.get(message.at) ?? 0) + 1);
  const bySecond = new Map();
  for (const { stamp } of statements.userStamps.all(scopeId)) {
    const second = toIso(stamp)?.slice(0, 19);
    if (second) bySecond.set(second, (bySecond.get(second) ?? 0) + 1);
  }
  const imported = (message) => Boolean(message.at) && ((exact.get(message.at) ?? 0) >= 2 || (bySecond.get(message.at.slice(0, 19)) ?? 0) >= IMPORT_SECOND_ROWS);
  const stamped = (message) => ({ ...message, ...(imported(message) ? { clockReliable: false } : {}) });

  const reading = new Reading("paseo-timeline", { until });
  // Agent rows older than the oldest one fetched are not in hand, so the
  // merged stretch stops where the agent side's page ends.
  const agentFloor = agents.length >= PASEO_AGENT_ROWS ? agents.at(-1).seq : -1;
  const merged = [...users.filter((message) => message.seq > agentFloor), ...agents].sort((a, b) => b.seq - a.seq);
  for (const message of merged) reading.add(stamped(message));

  // The agent's reply to a user message from before the merged stretch,
  // looked up row by row: the first agent row after it and the last one
  // before the next user row.
  const replyTo = (seq) => {
    const nextUser = statements.oldest.all(scopeId, "user_message", seq, 1)[0];
    const before = nextUser ? Number(nextUser.seq_start) : top;
    const first = page(statements.oldest, "assistant_message", seq, 1)[0];
    if (!first || first.seq >= before) return { first: null, last: null, providerErrors: 0 };
    const last = page(statements.newest, "assistant_message", before, 1)[0] ?? first;
    const asReply = (message) => {
      const kept = gatheredMessage("paseo-timeline", message);
      return kept && kept.side === "agent" ? kept : null;
    };
    const firstReply = asReply(first);
    const lastReply = last.seq === first.seq ? firstReply : asReply(last);
    return { first: firstReply ?? lastReply, last: lastReply ?? firstReply, providerErrors: firstReply ? 0 : 1 };
  };
  const addOlderUser = (message) => {
    const kept = reading.add(stamped(message));
    if (kept?.wish) kept.reply = replyTo(message.seq);
  };
  let oldestUserSeq = users.length ? users.at(-1).seq : 0;
  let userSideDone = users.length < PASEO_PAGE_ROWS;
  for (const message of users.filter((entry) => entry.seq <= agentFloor)) addOlderUser(message);
  while (!userSideDone && !reading.satisfied && rowsRead < maxRows) {
    const older = page(statements.newest, "user_message", oldestUserSeq, PASEO_PAGE_ROWS);
    for (const message of older) addOlderUser(message);
    userSideDone = older.length < PASEO_PAGE_ROWS;
    if (older.length) oldestUserSeq = older.at(-1).seq;
  }

  // The first message is always looked for from the start of the timeline:
  // the newest pages hold it only when the conversation is short.
  const opening = new Opening("paseo-timeline", until);
  let from = -1;
  while (!opening.first && rowsRead < maxRows) {
    const firstRows = page(statements.oldest, "user_message", from, PASEO_PAGE_ROWS);
    if (!firstRows.length) break;
    for (const message of firstRows) {
      opening.add(stamped(message));
      if (opening.first) {
        opening.first.reply = replyTo(message.seq);
        break;
      }
    }
    from = firstRows.at(-1).seq;
  }
  const first = opening.first ? keptMessage(opening.first, WISH_CHARS) : null;
  const inTimeline = Object.fromEntries(statements.counts.all(scopeId).map((entry) => [entry.item_type, Number(entry.rows)]));
  const whole = userSideDone && agentFloor === -1;
  const finished = finishReading(reading, {
    first,
    firstKnown: Boolean(first) || rowsRead < maxRows,
    scan: {
      timelineRowsRead: rowsRead,
      readWholeTranscript: whole,
      tailStoppedBy: whole ? null : reading.satisfied || userSideDone ? "enough" : "the row budget",
      depth: "deep",
      searchComplete: userSideDone || reading.satisfied,
      nextSeq: Number(scope.next_seq)
    }
  });
  // Every message the timeline holds, read or not, so a bundle can say how
  // much of the conversation it does not show.
  finished.scan.messagesInTimeline = (inTimeline.user_message ?? 0) + (inTimeline.assistant_message ?? 0);
  return finished;
}

// ---------- readings kept on disk ----------

// What a kept reading holds changes with the reader's code (which marks it
// reads, how it cuts a text). A reading kept by another version is not
// used: the transcript is read again.
const READING_FORMAT = 2;
export const stallReadingsDir = (dataDir) => path.join(dataDir, "stall-readings");

const STORE_FILES = 4_000;
const STORE_BYTES = 256 * MIB;
const STORE_ENTRY_BYTES = 512 * 1024;

// Readings kept in a folder of the service's data directory, one small file
// each, so a restart does not have to read every transcript again. A file
// is written only when its reading changes and read only when memory does
// not have it. The folder is private (mode 700, files 600) because readings
// hold conversation text, and bounded: an entry over the size bound is not
// written, and when the folder holds more files or more bytes than its
// bounds the oldest files are removed.
export function createReadingStore(dataDir) {
  if (!dataDir) return null;
  const dir = stallReadingsDir(dataDir);
  const fileOf = (key) => path.join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
  let ready = false;
  const prepare = () => {
    if (ready) return true;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      ready = true;
    } catch { /* the store is an optimisation: without it every read is fresh */ }
    return ready;
  };
  return {
    dir,
    get(key, stamp) {
      try {
        const entry = JSON.parse(fs.readFileSync(fileOf(key), "utf8"));
        return entry?.format === READING_FORMAT && entry.key === key && entry.stamp === stamp ? entry.reading : null;
      } catch {
        return null;
      }
    },
    set(key, stamp, reading) {
      if (!prepare()) return false;
      const body = JSON.stringify({ format: READING_FORMAT, key, stamp, reading });
      if (body.length > STORE_ENTRY_BYTES) return false;
      const file = fileOf(key);
      const temp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, body, { mode: 0o600 });
        fs.renameSync(temp, file);
        return true;
      } catch {
        try { fs.rmSync(temp, { force: true }); } catch { /* nothing to remove */ }
        return false;
      }
    },
    // Removes the oldest files until the folder is under nine tenths of
    // both bounds. Returns how many were removed.
    sweep({ maxFiles = STORE_FILES, maxBytes = STORE_BYTES } = {}) {
      let names;
      try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")); } catch { return 0; }
      const aged = names.map((name) => {
        try {
          const stat = fs.statSync(path.join(dir, name));
          return { name, mtimeMs: stat.mtimeMs, size: stat.size };
        } catch { return { name, mtimeMs: 0, size: 0 }; }
      }).sort((a, b) => a.mtimeMs - b.mtimeMs);
      let files = aged.length;
      let bytes = aged.reduce((sum, entry) => sum + entry.size, 0);
      if (files <= maxFiles && bytes <= maxBytes) return 0;
      let removed = 0;
      for (const entry of aged) {
        if (files <= maxFiles * 0.9 && bytes <= maxBytes * 0.9) break;
        try { fs.rmSync(path.join(dir, entry.name), { force: true }); } catch { /* already gone */ }
        files -= 1;
        bytes -= entry.size;
        removed += 1;
      }
      return removed;
    }
  };
}
