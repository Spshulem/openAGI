// Who a user-side message in a session is from, as far as a record proves.
//
// Everything that reaches an agent from outside arrives on the user side:
// what the owner typed, what OpenAGI delivered, what another agent or a
// schedule sent, what an app inserted. The first version of the evidence
// reader called a user-side message the owner's whenever its text did not
// open with a known mark. Checked against the raw records, about 35 of the
// 57 messages it called the owner's in 20 real sessions were not typed by
// the owner, and the owner's own words sent through OpenAGI behind a project
// charter header were called the Supervisor's.
//
// So the question is turned around. A message is the owner's only when a
// record proves it, and there are three answers:
// - typed here by the owner (proven): Paseo's row carries the id that only
//   the Paseo app's message box writes, or the provider's own row says a
//   person typed it in a terminal or app the session was opened in.
// - the owner's words, routed in by OpenAGI: an "Owner says:" or "Owner
//   answer:" relay that the action log does not show as automatic, or a
//   message the action log records the owner as having sent.
// - not proven: everything else, with what the records do say attached, so
//   the reviewing model can judge. No list of text openings decides this.
//
// The marks read from a text here are ones OpenAGI's own code and the
// harnesses write (the Supervisor's label, a project charter header, a
// task-notification tag, the tag Paseo puts after each message it hands a
// provider). They can only take the owner's label away or say which path
// delivered a message; they never grant it.
//
// "Not proven" has two kinds, and only one can stand for a wish. A message
// whose sender is known not to be the owner (the Supervisor's own stock
// messages, an automatic answer, an app's insert, another agent by Paseo's
// tag or by its own first line) cannot. One whose writer no record names may
// be the owner's (mayBeTheOwners): plain text with no record, words behind
// a charter header, words behind the Supervisor's bare label that are not
// one of its stock messages, and an answer relay that reads as the
// Supervisor's automatic answering does where no log reaches back to it.

import { createHash } from "node:crypto";
import { scheduledRunLabel } from "../scheduled-message.js";
import { CODEX_DESKTOP_ORIGINATOR, CONDUCTOR_CODEX_ORIGINATOR, shortHash, stripCharterHeader } from "./contracts.js";
import { loadPlaybooks } from "./playbooks.js";
import { AFFIRMATIVE_ANSWERS } from "./preferences.js";
import { ownerRequestText } from "./sources/coding.js";
import { cleanCodexUserText } from "./sources/codex.js";

export const AUTHOR = Object.freeze({
  TYPED: "owner-typed-here",
  ROUTED: "owner-words-routed",
  UNPROVEN: "not-proven",
  AGENT: "agent",
  ERROR: "provider-error"
});

// What the records do establish about a message that is not proven to be
// the owner's.
export const SENDER = Object.freeze({
  SUPERVISOR: "the Supervisor",
  AUTOMATIC: "an automatic answer by the Supervisor",
  INSERT: "an app, a harness or a schedule",
  OTHER_AGENT: "another session or agent",
  OWNER_PATH: "OpenAGI's owner-message path; who wrote the words is not on record",
  LABEL_PATH: "OpenAGI, behind the Supervisor's label; who wrote the words is not on record",
  ANSWER_RELAY: "OpenAGI's answer relay; whether the owner or the Supervisor's automatic answering gave it is not on record",
  UNKNOWN: "unknown"
});

// How each label is named to the reviewing model, and what it proves.
export const AUTHOR_NAMES = Object.freeze({
  [AUTHOR.TYPED]: "typed here by the owner (proven)",
  [AUTHOR.ROUTED]: "the owner's words, routed in by OpenAGI",
  [AUTHOR.UNPROVEN]: "not proven",
  [AUTHOR.AGENT]: "agent",
  [AUTHOR.ERROR]: "provider-error"
});

export const AUTHOR_NOTES = Object.freeze({
  [AUTHOR_NAMES[AUTHOR.TYPED]]: "A record proves the owner typed this in this session: Paseo's row carries the id that only the Paseo app's message box writes, or the provider's own row says a person typed it where the session was opened. \"basis\" says which.",
  [AUTHOR_NAMES[AUTHOR.ROUTED]]: "OpenAGI delivered this as the owner's own words: an \"Owner says:\" or \"Owner answer:\" relay that the action log does not show as automatic, or a message the action log records the owner as having sent. The owner said it somewhere else, usually in the Supervisor chat. \"basis\" says what the record shows and where it stops.",
  [AUTHOR_NAMES[AUTHOR.UNPROVEN]]: "No record proves the owner wrote this. \"sender\" says what the records do establish (the Supervisor, an automatic answer, an app or schedule, another agent, or that no record names the writer) and \"why\" gives the facts. Where no record names the writer the message may still be the owner's: judge it from its words and the facts, and say that you judged.",
  [AUTHOR_NAMES[AUTHOR.AGENT]]: "The session's agent.",
  [AUTHOR_NAMES[AUTHOR.ERROR]]: "A line a provider or the app wrote when a turn failed. It is not the agent's words."
});

// ---------- the marks in a user-side text ----------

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
// How the Supervisor's own stock messages open behind its label, each as
// its code writes it (decision-context.js, goal-contract.js,
// paseo-delivery.js, precedent-memory.js, handoff-watch.js, policy.js,
// blocker-unblock.js and supervisor.js). Its playbook messages are told by
// their own templates (opensAsAPlaybook). Anything else behind the bare
// label was written for the occasion, by the Supervisor chat or by the owner
// whose words it passed on.
const STOCK_SUPERVISOR_RE = /^(?:Before your question goes\b|Supervisor keep-alive check:|Goal completion check for\b|Automatic provider failover:|Active goal continuation\b|Owner workflow precedent:|Owner directive & precedent:|Status check on\b|Checks or mergeability failed\b|Switched model from\b|GitHub Actions workflow run\b|\S+#\d+ is not ready to merge\b|Since your \S+ reply:|The original chat "|Owner merged \S+#\d+|Cross-session unblock request:|Owner fixed the blocker\b|Owner switched Speed\b|Owner added account capacity\b)/i;
// The shortest fixed opening of a playbook that is taken as telling: a
// shorter one ("Try again.") could open anybody's message. And the most of
// one that is compared: a playbook's first words tell it, and its later
// ones change from version to version.
const PLAYBOOK_OPENING_AT_LEAST = 12;
const PLAYBOOK_OPENING_AT_MOST = 48;
// A thread the Supervisor opened on its own to carry on a session it could
// not resume. A recovery the owner asked for is not marked: it is the
// owner's work.
const RECOVERY_BRACKET_RE = /^\[OpenAGI Auto-Recovery\b/i;

// Blocks an app puts in front of what was sent. What follows them is still
// the message: Conductor's instruction block, Codex Desktop's environment
// and browser context.
const LEADING_WRAPPER_RE = /^<(environment_context|in-app-browser-context|system_instruction)\b[^>]*>[\s\S]*?<\/\1>\s*/i;
// What Paseo writes after each message it hands a provider in one turn: who
// sent it (the app's user, another agent, a schedule, another agent's
// notification) and the id Paseo's own timeline holds it under. Messages
// that waited while the agent was busy arrive glued together this way.
const PASEO_TAG_RE = /<paseo-message\b([^>]*)\/>/g;
const PASEO_TAG_ATTACHMENT_RE = /<image\b[^>]*>\s*<\/image>/g;
// The whole of a prompt an app sends an agent it has restarted.
const RESTART_PROMPT_RE = /^(?:Resume working\.|Continue where you left off\.)$/;
// Inserts that are not a message from anyone, by how they open: the
// harness's own notes, another session's or the scheduler's envelope, a
// provider-failover or recovery context block, a bare slash command.
const HARNESS_NOTE_RE = /^(?:\[(?:Request interrupted|Image(?: source)?:|Workflow harness|SYSTEM NOTIFICATION|Cross-session|Your previous response had no visible output|System Error\]|Context before automatic provider failover)|Previous conversation \(reference only|Caveat:|Tool loaded\.$|Attached image\(s\) from the owner|\/[a-z][\w:-]*$)/i;
// A tag an app or a harness writes ("<paseo-system ...>", "<task-notification>",
// "<fork-boilerplate>", "<command-name>"), as opposed to markup somebody
// pasted ("<table ...>"): its name has a hyphen or an underscore, or is one
// of the few plain ones a harness uses.
const HARNESS_TAG_RE = /^<\/?(?:[a-z]+[-_][\w-]*|image|skill|heartbeat|instructions)\b/i;
// Claude records where a user row came from. These never came from a person.
const CLAUDE_NOT_A_PERSON_ORIGINS = new Set(["task-notification", "peer", "coordinator"]);
const CLAUDE_NOT_A_PERSON_TURNS = new Set(["task_notification", "peer", "system", "scheduled"]);
// A first line that names another session or agent as where the message
// comes from ("Nudge from Spencer's agent-audit session", "(From the release
// session", "Coordination from agent 7"). A hint from the wording, attached
// as a fact; it decides nothing.
const NAMES_ANOTHER_SESSION_RE = /^\W{0,3}(?:[\w'’-]+\s+){0,4}from\s+[^\n]{0,80}?\b(?:session|agent|chat|thread)\b/i;

// A text with every run of white space made one space.
export const squeeze = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// Whether a text opens as one of the Supervisor's playbook messages does:
// with the fixed words its template has before the first placeholder. The
// templates are the bundled ones, read once. A playbook the owner reworded
// is not known here, and a message sent with that wording is treated as
// written for the occasion.
let playbookOpenings = null;
function opensAsAPlaybook(text) {
  playbookOpenings ??= [...loadPlaybooks().values()]
    .map((playbook) => squeeze(playbook.body.split("{")[0]).toLowerCase().slice(0, PLAYBOOK_OPENING_AT_MOST))
    .filter((opening) => opening.length >= PLAYBOOK_OPENING_AT_LEAST);
  const start = squeeze(text).toLowerCase();
  return playbookOpenings.some((opening) => start.startsWith(opening));
}

function openagiMarks(text) {
  const first = PRODUCT_BRACKET_RE.exec(text)?.[0] ?? null;
  let rest = text;
  while (SUPERVISOR_LABEL_RE.test(rest)) rest = rest.replace(SUPERVISOR_LABEL_RE, "");
  const charter = CHARTER_RE.test(rest);
  // The charter is context OpenAGI's owner-message path puts before a
  // message; the message is what follows it.
  const body = (charter ? stripCharterHeader(rest) : rest).trim() || rest.trim() || text;
  const answer = OWNER_ANSWER_RE.exec(body);
  const relay = answer ? { kind: "owner-answer", answer: answer[1].trim() }
    : OWNER_SAYS_RE.test(body) ? { kind: "owner-reply" }
      : AUTOMATIC_REPLY_RE.test(body) ? { kind: "automatic-reply" } : null;
  // Behind the Supervisor's own label, with no charter and no relay: one of
  // its stock messages, or words written for the occasion.
  const bareLabel = Boolean(first) && SUPERVISOR_LABEL_RE.test(first) && !charter && !relay;
  return {
    opening: "openagi",
    text: body,
    // The label as written, or the name of a longer bracket without its detail.
    prefix: first ? (SUPERVISOR_LABEL_RE.test(first) ? first : `${first.split(/[:\]]/)[0]}]`) : charter ? "[Project Charter]" : null,
    ...(charter ? { charter: true } : {}),
    ...(relay ? { relay } : {}),
    ...(bareLabel && !STOCK_SUPERVISOR_RE.test(body) && !opensAsAPlaybook(body) ? { freeText: true } : {}),
    ...(first && RECOVERY_BRACKET_RE.test(first) ? { recovery: true } : {})
  };
}

// The messages Paseo glued into one turn, read from the tag after each:
// the kinds it names, each piece's kind and the id Paseo's timeline holds
// it under, and the text without the tags. Null for a text with no such tag.
function paseoPieces(text) {
  const pieces = [...text.matchAll(PASEO_TAG_RE)].map(([, attributes]) => ({
    kind: /\bkind="([^"]*)"/.exec(attributes)?.[1] ?? null,
    id: /\bmessage-id="([^"]*)"/.exec(attributes)?.[1] ?? null
  })).filter((piece) => piece.kind);
  if (!pieces.length) return null;
  return {
    kinds: [...new Set(pieces.map((piece) => piece.kind))],
    pieces,
    text: text.replace(PASEO_TAG_RE, "\n").replace(PASEO_TAG_ATTACHMENT_RE, "").replace(/\n{3,}/g, "\n\n").trim()
  };
}

// The marks in one user-side message, read from its raw text and from the
// provider's own row when there is one (`row`: what Claude records about
// where a row came from). Returns { opening, text, ... } with opening one of
// "openagi" (delivered by OpenAGI: its label, a charter header or one of its
// composer's sentences), "insert" (an app, a harness or a schedule put it
// in) or "plain" (no mark at all). Null for an empty text. "plain" says
// nothing about who wrote the message.
export function readUserMarks(raw, row = null) {
  const whole = String(raw ?? "").trim();
  if (!whole) return null;
  let core = whole;
  while (LEADING_WRAPPER_RE.test(core)) core = core.replace(LEADING_WRAPPER_RE, "");
  core = core.trim();
  if (!core) return { opening: "insert", text: whole, insert: "context an app supplied" };
  // Said on the message, so a quote that does not start where the record
  // does is not taken for the whole of it.
  const dropped = core.length < whole.length ? { contextBlockDroppedFromItsStart: true } : {};
  const glued = paseoPieces(core);
  if (glued) {
    core = glued.text || core;
    // Paseo's own word on the sender: nothing a person wrote is in a turn
    // made only of a schedule's prompt or another agent's notification.
    if (!glued.kinds.some((kind) => kind === "user-message" || kind === "agent-message")) return { opening: "insert", text: core, insert: "a message Paseo marks as sent by a schedule or as another agent's notification" };
  }
  const paseoTag = glued ? { paseoTag: { kinds: glued.kinds, pieces: glued.pieces } } : {};
  // Codex Desktop may wrap what it was handed, OpenAGI's text too.
  const unwrapped = cleanCodexUserText(core) || core;
  for (const candidate of [core, unwrapped]) {
    if (PRODUCT_BRACKET_RE.test(candidate) || CHARTER_RE.test(candidate) || UNBRACKETED_SUPERVISOR_RE.test(candidate)) return { ...openagiMarks(candidate), ...dropped };
  }
  const insert = (reason) => ({ opening: "insert", text: core, insert: reason });
  if (row) {
    if (row.isMeta || row.isCompactSummary) return insert("a harness note");
    if (CLAUDE_NOT_A_PERSON_ORIGINS.has(row.origin) || CLAUDE_NOT_A_PERSON_TURNS.has(row.turnOrigin) || row.promptSource === "system") return insert("a harness or system insert");
  }
  if (scheduledRunLabel(core)) return insert("a scheduled run");
  if (HARNESS_NOTE_RE.test(core) || HARNESS_TAG_RE.test(core)) {
    // The Codex app's tagged list of answers to a question card.
    const reply = /^<send_user_message_question_reply>/i.test(core) ? ownerRequestText(core, { includeReplies: true }) : "";
    return reply ? { opening: "plain", text: reply, cardReply: true } : insert("a harness or system insert");
  }
  // The product's shared reading of a service envelope: retries, injected
  // instructions and context blocks are not a message.
  const message = ownerRequestText(core, { includeReplies: true });
  if (!message || HARNESS_NOTE_RE.test(message) || HARNESS_TAG_RE.test(message)) return insert("a harness or system insert");
  // The words can sit at the end of an envelope that quotes earlier turns
  // (a provider failover hands the conversation over this way).
  const lead = core.indexOf(message.slice(0, 60));
  return {
    opening: "plain",
    text: message,
    ...dropped,
    ...paseoTag,
    ...(lead > 200 ? { takenFromEnvelope: { charactersBeforeIt: lead } } : {}),
    ...(NAMES_ANOTHER_SESSION_RE.test(message) ? { namesAnotherSession: true } : {}),
    ...(RESTART_PROMPT_RE.test(message.trim()) ? { restartPrompt: true } : {})
  };
}

// Whether a message with these marks could carry somebody's wish for the
// session: plain text, an owner relay, anything sent behind a charter
// header, and words behind the Supervisor's bare label that are not one of
// its stock messages (the owner's own words are passed on that way too).
// The Supervisor's stock nudges and app inserts could not.
export function couldCarryAWish(marks) {
  if (!marks || marks.opening === "insert") return false;
  if (marks.opening === "plain") return true;
  return Boolean(marks.charter) || Boolean(marks.freeText) || marks.relay?.kind === "owner-answer" || marks.relay?.kind === "owner-reply";
}

// The hashes OpenAGI's action log may hold for a delivered text: the
// executor journals a hash of exactly what it sent, and an app can wrap that
// before a provider records it.
export function sendHashes(raw) {
  const whole = String(raw ?? "").trim();
  let core = whole;
  while (LEADING_WRAPPER_RE.test(core)) core = core.replace(LEADING_WRAPPER_RE, "");
  core = core.trim();
  return [...new Set([whole, core, cleanCodexUserText(core) || core].filter(Boolean).map((text) => shortHash(text)))];
}

// ---------- the same words, across records and across sessions ----------

const digestOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// A short fingerprint of a message's words, for telling that two records
// hold the same message. Only the opening is compared, because one record of
// a message can carry an attachment's tag after the words.
export function wordsDigest(text, chars = 300) {
  const words = squeeze(text).slice(0, chars);
  return words ? digestOf(words) : null;
}

// The message without its first paragraph, when it has one worth telling
// apart: the Supervisor's forward tool puts a note of its own on the first
// line and the owner's text after it, so the same owner text reaches two
// sessions under two different first lines. Null when what follows is
// shorter than `atLeast` characters.
export function afterFirstParagraph(text, atLeast) {
  const parts = String(text ?? "").trim().split(/\n\s*\n/);
  if (parts.length < 2) return null;
  const rest = squeeze(parts.slice(1).join("\n\n"));
  return rest.length >= atLeast ? rest : null;
}

// ---------- who opened a session ----------

// What a Codex session file's first line proves about who opened the
// session. `person` is true only when the session was opened in an app or
// terminal a person types into.
export function codexOpenedBy(meta) {
  if (!meta) return null;
  const originator = String(meta.originator ?? "").trim();
  const source = meta.source;
  if ((source && typeof source === "object" && source.subagent) || source === "subagent" || source === "guardian_review" || meta.thread_source === "subagent") {
    return { by: "another agent, as its sub-agent", person: false, subagent: true };
  }
  if (meta.thread_source === "automation") return { by: "a Codex automation", person: false };
  if (originator === "openagi-direct") return { by: "OpenAGI's own runner", person: false, openagi: true };
  if (originator === CODEX_DESKTOP_ORIGINATOR) return { by: "the Codex desktop app", person: true };
  if (originator === "codex-tui" || (originator === "codex_cli_rs" && source === "cli")) return { by: "the Codex terminal app", person: true };
  if (originator === "codex_exec" || source === "exec") return { by: "a program that ran Codex with nobody at it (codex exec)", person: false };
  if (originator === CONDUCTOR_CODEX_ORIGINATOR) return { by: "an app through the Codex SDK (Conductor runs Codex this way)", person: false };
  if (source === "vscode") return { by: "a program through Codex's app server (Paseo runs Codex this way)", person: false };
  return { by: originator ? `a client that calls itself "${originator}"` : "a client the session file does not name", person: false };
}

// ---------- the action log ----------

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
export function actionsByThread(context) {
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

// How close before an "Owner answer" relay the action log must show an
// automatic answer for the relay to be marked automatic. The six automatic
// answers of 2026-12-16 followed their log entry by 3 to 10 minutes.
const AUTOMATIC_ANSWER_BEFORE_MS = 30 * 60_000;
const AUTOMATIC_ANSWER_AFTER_MS = 2 * 60_000;
// How far the time of a logged send may lie from the message it sent.
const SEND_MATCH_MS = 30 * 60_000;

const isAutomaticAnswer = (action) => /auto-slice/i.test(`${action?.playbook ?? ""} ${action?.reason ?? ""}`);
// Who the log says gave what a send carried, when it says ("owner", a
// Supervisor chat turn, a standing rule).
const givenBy = (action) => action?.answeredBy ?? action?.actor?.by ?? action?.by ?? null;

// A relayed answer the action log does not reach counts as the owner's own
// specific words only when it is longer than this many words.
const SPECIFIC_ANSWER_OVER_WORDS = 3;
// Built at runtime: the embedded phone Node runtime is compiled without ICU
// and rejects literal \p{...} regexes at parse time (crashing the iOS app).
const WORD_TOKENS_RE = (() => {
  try { return new RegExp("[\\p{L}\\p{N}]+(?:['’-][\\p{L}\\p{N}]+)*", "gu"); }
  catch { return /[A-Za-z0-9\u0080-\uffff]+(?:['’-][A-Za-z0-9\u0080-\uffff]+)*/g; }
})();
const wordsIn = (text) => (String(text ?? "").match(WORD_TOKENS_RE) ?? []).length;

// The logged send that put this message into the session: its journaled
// hash is the hash of the message as delivered.
function loggedSend(message, actions) {
  const hashes = new Set(message.hashes ?? []);
  if (!hashes.size) return null;
  const at = Date.parse(message.at ?? "");
  const timed = Number.isFinite(at) && message.clock !== "unreliable";
  let best = null;
  for (const action of actions) {
    if (!action?.messageHash || !hashes.has(action.messageHash)) continue;
    const apart = timed ? Math.abs(Date.parse(action.finishedAt ?? action.at ?? "") - at) : 0;
    if (timed && !(apart <= SEND_MATCH_MS)) continue;
    if (!best || apart < best.apart) best = { action, apart };
  }
  return best?.action ?? null;
}

function automaticAnswerNear(message, actions) {
  const at = Date.parse(message.at ?? "");
  if (!Number.isFinite(at) || message.clock === "unreliable") return null;
  return actions.find((action) => isAutomaticAnswer(action) && Date.parse(action.at ?? "") >= at - AUTOMATIC_ANSWER_BEFORE_MS && Date.parse(action.at ?? "") <= at + AUTOMATIC_ANSWER_AFTER_MS) ?? null;
}

// ---------- the label ----------

const PASEO_ROW_FACTS = Object.freeze({
  "message-box": "It carries the id that only the Paseo app's message box writes.",
  api: "It arrived through Paseo's programming interface, not the message box, so a program sent it: OpenAGI, the Paseo command line or another agent.",
  "auto-resume": "Paseo's automatic resume wrote it.",
  none: "Paseo's row for it carries no sender id (Paseo rebuilt the row from the provider's history), so the message box can be neither confirmed nor ruled out."
});

// What the session's own records say about how it was opened, as reasons a
// plain message in it is not proven to be the owner's.
function sessionReasons(session) {
  const reasons = [];
  if (session?.startedBySupervisor) reasons.push("The Supervisor opened this session.");
  if (session?.scheduleId) reasons.push("The agent record carries a schedule label: a schedule opened this session.");
  if (session?.subagent) reasons.push("This session is a sub-agent of another.");
  if (session?.openedBy && !session.openedBy.person) reasons.push(`The session was opened by ${session.openedBy.by}.`);
  return reasons;
}

// Whether the provider's own row says a person typed this where the session
// was opened. Returns the basis, or null.
function typedPerTheProvider(message, session) {
  const row = message.row ?? null;
  // Claude's word that a person is the origin counts only where a person
  // types: its terminal, or a prompt it marks as typed. Through the SDK a
  // host program sends every prompt, its own recovery prompts included, and
  // names the origin itself.
  if (row?.origin === "human" && (row.entrypoint === "cli" || row.promptSource === "typed")) return "Claude's own row records a person as the origin of this message, typed where the session was opened.";
  if (row?.entrypoint === "cli" && row.promptSource !== "system") return "Claude Code wrote this row from its interactive terminal, where a person types.";
  // Codex keeps no sender per message. A session opened in the Codex app or
  // terminal that no other program is attached to has one way in.
  if (message.source === "codex-rollout" && session?.openedBy?.person && !session.managedByPaseo && !session.startedBySupervisor) {
    return `The session was opened in ${session.openedBy.by} and no other program is attached to it; Codex keeps no sender for each message, so a program that resumed the same session would look the same.`;
  }
  return null;
}

// One user-side message with its label. `message` holds the marks read from
// its text, the provider row's facts and Paseo's client id kind; `evidence`
// holds what the records around it say: { session, actions, logStartsAt,
// sameWordsElsewhere }. Returns the fields that say who it is from:
// { author, basis } for a proven or routed message, { author, sender, why }
// for one that is not proven, and `facts` either way.
export function labelUserMessage(message, evidence = {}) {
  const marks = message.marks ?? { opening: "plain" };
  const actions = evidence.actions ?? [];
  const session = evidence.session ?? null;
  const sent = loggedSend(message, actions);
  const elsewhere = evidence.sameWordsElsewhere ?? 0;
  // The action log can say something about a message only when the
  // message's own time is known and the log had started by then. A time
  // taken from an import is neither: the message is that old or older.
  const timed = message.clock !== "unreliable" && Number.isFinite(Date.parse(message.at ?? ""));
  const beforeLog = Boolean(evidence.logStartsAt) && timed && Date.parse(message.at) < Date.parse(evidence.logStartsAt);
  const covered = Boolean(evidence.logStartsAt) && timed && !beforeLog;
  // Why the log is silent on it, in words.
  const logGap = !evidence.logStartsAt ? "there is no action log on this computer"
    : beforeLog ? `the action log here starts ${evidence.logStartsAt}, after this message`
      : !timed ? "this message's time is the time of an import, so the action log cannot be laid beside it" : null;
  const sdkHuman = message.row?.origin === "human" && !(message.row.entrypoint === "cli" || message.row.promptSource === "typed");
  const facts = {
    ...(message.paseo ? { paseoRow: message.paseo } : {}),
    ...(message.timeFrom ? { timeTakenFrom: message.timeFrom } : {}),
    ...(sent ? { openagiSend: { type: sent.playbook ?? sent.kind ?? null, at: sent.at ?? null, status: sent.status ?? null, ...(givenBy(sent) ? { givenBy: givenBy(sent) } : {}), ...(sent.answeredVia ? { via: sent.answeredVia } : {}) } } : {}),
    ...(marks.opening === "openagi" && !sent ? { actionLogCoversIt: covered } : {}),
    ...(elsewhere ? { sameWordsInOtherSessionsWithin90Seconds: elsewhere } : {}),
    ...(message.row?.queued ? { queuedWhileTheAgentWasBusy: true } : {}),
    ...(marks.takenFromEnvelope ? { takenFromAnEnvelope: marks.takenFromEnvelope } : {}),
    ...(marks.namesAnotherSession ? { firstLineNamesAnotherSessionOrAgent: true } : {}),
    ...(marks.cardReply ? { answersToAQuestionCard: true } : {}),
    ...(marks.contextBlockDroppedFromItsStart ? { contextBlockDroppedFromItsStart: true } : {}),
    ...(marks.paseoTag ? { paseoTagsOnIt: marks.paseoTag.kinds } : {}),
    ...(message.copyOfPaseoRows ? { copyOfMessagesInPaseoTimeline: message.copyOfPaseoRows } : {})
  };
  const unproven = (sender, why) => ({ author: AUTHOR.UNPROVEN, sender, why, facts });
  const routed = (basis) => ({ author: AUTHOR.ROUTED, basis, facts });
  const typed = (basis) => ({ author: AUTHOR.TYPED, basis, facts });

  if (marks.opening === "insert") return unproven(SENDER.INSERT, `It is ${marks.insert}, not a message from a person.`);
  if (message.paseo === "auto-resume") return unproven(SENDER.INSERT, PASEO_ROW_FACTS["auto-resume"]);

  if (marks.opening === "openagi" || sent) {
    const who = givenBy(sent);
    if (marks.relay?.kind === "automatic-reply") return unproven(SENDER.AUTOMATIC, "The message itself says the Supervisor answered on its own; the owner did not give it.");
    if (marks.relay) {
      if (who && who !== "owner") return unproven(SENDER.AUTOMATIC, `The action log records "${who}" as the one who gave this answer, not the owner.`);
      const automatic = who ? null : automaticAnswerNear(message, actions);
      if (automatic) return unproven(SENDER.AUTOMATIC, `The action log shows an automatic answer for this session at ${automatic.at} (${automatic.playbook}); the owner did not give it.`);
      if (who === "owner") return routed("The action log records the owner as the one who gave it.");
      // Nothing on this machine can check a relay the log does not reach.
      if (!covered) facts.noRecordConfirmsWhoGaveIt = true;
      if (marks.relay.kind === "owner-reply") return routed(`Passed on by the Supervisor as the owner's own reply${covered ? "; the action log shows no automatic answer for it" : `; ${logGap}, so nothing confirms it`}.`);
      if (covered) return routed("Relayed by the Supervisor as the owner's answer; the action log shows no automatic answer for this session at that time.");
      // Where no log reaches, an answer the automatic answering also gives
      // ("yes", "continue", "keep going") cannot be told from one it gave.
      if (AFFIRMATIVE_ANSWERS.has(String(marks.relay.answer ?? "").trim().toLowerCase())) {
        return unproven(SENDER.ANSWER_RELAY, `Relayed as the owner's answer, and the answer ("${marks.relay.answer}") is one the Supervisor's automatic answering also gives. No record says which this was: ${logGap}.`);
      }
      // Nor can an answer of a few words that is not on that list ("Keep
      // going!", "yes please", "sure"): it names no work, and any automatic
      // answer could be worded so.
      if (wordsIn(marks.relay.answer) <= SPECIFIC_ANSWER_OVER_WORDS) {
        return unproven(SENDER.ANSWER_RELAY, `Relayed as the owner's answer, and the answer ("${marks.relay.answer}") is ${SPECIFIC_ANSWER_OVER_WORDS} words or fewer: too short to say what work it asks for or to tell it from an automatic answer. No record says who gave it: ${logGap}.`);
      }
      return routed(`Relayed by the Supervisor as the owner's answer, and its words are not an answer the Supervisor's automatic answering gives. No record confirms who gave it: ${logGap}.`);
    }
    const ownerPath = Boolean(marks.charter) || sent?.playbook === "owner-message";
    if (ownerPath) {
      if (who === "owner") {
        return routed(/verbatim/i.test(String(sent.answeredVia ?? ""))
          ? "The action log records this as the owner's own text, forwarded word for word by the Supervisor's forward tool; a first line before it is the Supervisor's note."
          : "The action log records the owner as the sender.");
      }
      if (who) return unproven(SENDER.SUPERVISOR, `The action log records "${who}" as the writer of this message, not the owner.`);
      return unproven(SENDER.OWNER_PATH, `${marks.charter ? "It was sent behind a project charter header, which only OpenAGI's owner-message path adds." : "The action log shows it went out on OpenAGI's owner-message path."} That path carries words the owner typed in the OpenAGI app, texts of the owner's that the Supervisor's forward tool passed on word for word under a first line of its own, and briefs OpenAGI wrote; no record on this machine says which this is${sent ? "" : covered ? " (the action log here holds no send that matches it; another OpenAGI node may have sent it)" : ` (${logGap})`}.`);
    }
    if (sent) return unproven(SENDER.SUPERVISOR, `The action log shows OpenAGI sent it (${sent.playbook ?? "a send"}).`);
    // Behind the bare label and not one of the Supervisor's stock messages:
    // written for the occasion, and nothing says by whom.
    if (marks.freeText) {
      return unproven(SENDER.LABEL_PATH, `It opens with the Supervisor's label, so OpenAGI delivered it, and its words are not one of the Supervisor's stock messages. The Supervisor chat writes such a message itself and also passes on the owner's own words this way; no record on this machine says which this is (${covered ? "the action log here holds no send that matches it; another OpenAGI node may have sent it" : logGap}).`);
    }
    return unproven(SENDER.SUPERVISOR, "It opens with the Supervisor's label and is one of the Supervisor's own stock messages, not a relay of the owner's words.");
  }

  // Paseo's own tag on the message, written where it handed the message to
  // the provider, names another agent as the sender.
  const taggedKinds = marks.paseoTag?.kinds ?? [];
  if (taggedKinds.includes("agent-message") && !taggedKinds.includes("user-message")) {
    return unproven(SENDER.OTHER_AGENT, "Paseo's own tag on this message, written where it handed the message to the agent, says another agent sent it.");
  }
  if (message.paseo === "message-box") {
    return typed(message.copyOfPaseoRows
      ? `Paseo handed the agent this text with its tag for a message from the app's user, and Paseo's timeline holds each such message under the id that only the Paseo app's message box writes.${taggedKinds.some((kind) => kind !== "user-message") ? " Part of the text is another sender's by Paseo's tags: it glued several waiting messages into this one turn." : ""}`
      : PASEO_ROW_FACTS["message-box"]);
  }
  // A row Paseo holds with a sender id decides over the provider's own
  // record: the program that sent it is known.
  const perProvider = message.paseo === "api" ? null : typedPerTheProvider(message, session);
  if (perProvider) return typed(perProvider);

  // Known not to be a person's: the prompt an app sends an agent it has
  // restarted.
  if (marks.restartPrompt) return unproven(SENDER.INSERT, "Its whole text is the prompt an app sends an agent it has restarted, and no record shows a person typed it here.");
  // By its own first line it comes from another session or agent, and no
  // record says a person typed it.
  if (marks.namesAnotherSession) return unproven(SENDER.OTHER_AGENT, "Its first line names another session or agent as where it comes from, and no record shows a person typed it here.");

  const why = [
    ...(message.paseo ? [PASEO_ROW_FACTS[message.paseo]] : []),
    ...(taggedKinds.includes("user-message") && !message.copyOfPaseoRows ? ["Paseo's tag on it says the app's user sent it, but Paseo's timeline row with the id the tag quotes was not found in the part that was read, so the message box is not confirmed."] : []),
    ...(sdkHuman ? [`Claude's row names a person as its origin, but the row came in through the SDK (${message.row.entrypoint ?? "no entry point recorded"}), where a host program sends every prompt, its own included.`] : []),
    ...(elsewhere ? [`The same words arrived in ${elsewhere} other session${elsewhere === 1 ? "" : "s"} within 90 seconds, as a broadcast or an automatic prompt does.`] : []),
    ...(message.row?.queued ? ["It was queued while the agent was busy, and the provider recorded no sender for it."] : []),
    ...sessionReasons(session),
    ...(marks.takenFromEnvelope ? ["It was taken from the end of an envelope that quotes earlier turns."] : [])
  ];
  return unproven(SENDER.UNKNOWN, why.length ? why.join(" ") : "Nothing in the session's records says who sent it.");
}

// Whether a labelled message can stand for the owner's wish in the rule for
// the main list: typed here and proven, or routed in as the owner's words.
export const isOwnersWish = (message) => message?.author === AUTHOR.TYPED || message?.author === AUTHOR.ROUTED;

// Whether a labelled message may be the owner's although nothing proves it:
// no record names its writer. The Supervisor's own stock messages, automatic
// answers, app inserts and other agents' messages are known not to be.
const WRITER_NOT_ON_RECORD = new Set([SENDER.UNKNOWN, SENDER.OWNER_PATH, SENDER.LABEL_PATH, SENDER.ANSWER_RELAY]);
export const mayBeTheOwners = (message) => message?.author === AUTHOR.UNPROVEN && WRITER_NOT_ON_RECORD.has(message.sender);

// Whether a labelled message is one of the Supervisor's own.
export const isTheSupervisors = (message) => message?.author === AUTHOR.UNPROVEN && (message.sender === SENDER.SUPERVISOR || message.sender === SENDER.AUTOMATIC);
