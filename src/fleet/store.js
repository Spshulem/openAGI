// Owner-only persistent state for the fleet supervisor: mode, last snapshot,
// per-thread nudge ledger, needs-you questions, escalations, and the action
// log. One JSON file (0600) plus an append-only actions.jsonl journal.
// Ordinary writes retain disk errors in lastWriteError. Mode changes throw
// and roll back on failure: an unsaved Auto choice must never be acknowledged.

import { ownerAnswerText, questionItemsFor } from "./decision-items.js";
import { decisionSource } from "./decision-context.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendJsonLine, ensureDir, readJsonFile, writeJsonAtomic, writeTextAtomic } from "../file-utils.js";
import { trackHeldWrites, untrackHeldWrites } from "../held-writes.js";
import { REMEDIES, suggestionPlan } from "./remedies.js";
import { DEFAULTS, DELIVERED_NOTHING_RE, MODES, UNCERTAIN_DELIVERY_RE, UNDELIVERED_RETRY_MS, clampTail, clampText, clampTextLines, parsePaseoThreadKey, redactSecrets, shortHash } from "./contracts.js";
import { feedbackPatch, fixRevision, normalizeFeedback, normalizeFixRequest } from "./feedback.js";
import { ACTION_LOG_MAX, DAY_MS, foldActions } from "./diagnose.js";
import { CLOSEOUT_COMBINED_MAX_ITEMS, defaultPreferences, normalizePreferences } from "./preferences.js";
import { hasFollowupChoice, foldTerminalOutcome, mergeCardBlocked, terminalEntry, terminalKey, prune as pruneTerminalPrs } from "./terminal-prs.js";
import { extractCharterInput, normalizeProjectCharter } from "./project-charters.js";
import { normalizeStallReviewFailures, normalizeStallReviewRuns, normalizeStallReviews } from "./stall-review-state.js";

// A question lives this long from when it was first put to the owner, asked
// again or not; then it expires, and the same ask stays quiet as long again.
// An agent's own question does not come back when that quiet time is over:
// it stays closed until its session changes (changedSince).
const QUESTION_TTL_MS = 24 * 60 * 60 * 1000;
export const OWNER_DECISION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OWNER_DECISION_KINDS = new Set(["agent-ask", "agent-card", "owner-step", "prompt", "ready"]);
const COMPLETED_NOTICE_TTL_MS = 2 * 60 * 60 * 1000;
// A ready/mergeAsk PR card closed for a specific (prRef, askedHead) stays
// suppressed for 30 days unless a strictly newer head commit lands.
export const READY_PR_HEAD_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

export function normalizePrRefKey(prRef) {
  return String(prRef ?? "").trim().toLowerCase();
}

function isReadyOrMergeAsk(questionOrFields, key = null) {
  if (!questionOrFields && !key) return false;
  if (questionOrFields?.kind === "ready") return true;
  const dKey = String(key ?? questionOrFields?.dedupeKey ?? "").trim().toLowerCase();
  return dKey.startsWith("ready:");
}

function prRefForReadyAsk(questionOrFields, key = null) {
  const direct = normalizePrRefKey(questionOrFields?.prRef);
  if (direct) return direct;
  const dKey = String(key ?? questionOrFields?.dedupeKey ?? "").trim();
  const m = /^ready:([^:\s]+#\d+)$/i.exec(dKey);
  return m ? normalizePrRefKey(m[1]) : "";
}

function readyKeysEqual(a, b) {
  const sa = String(a ?? "").trim();
  const sb = String(b ?? "").trim();
  if (sa === sb) return true;
  if (/^ready:/i.test(sa) && /^ready:/i.test(sb)) return sa.toLowerCase() === sb.toLowerCase();
  return false;
}

function questionTtlMs(question, limits = null) {
  if (question?.kind === "work-blocker") return Infinity;
  if (question?.kind === "completed" && question?.pinned !== true) {
    return COMPLETED_NOTICE_TTL_MS;
  }
  if (OWNER_DECISION_KINDS.has(question?.kind)) {
    const configured = Number(limits?.ownerDecisionTtlMs);
    if (Number.isFinite(configured) && configured > 0) return configured;
  }
  return QUESTION_TTL_MS;
}
// Pending undelivered-reply recoveries kept: far above the owner-message
// queue's 100, so none is dropped before its card is put back.
const UNDELIVERED_REPLIES_MAX = 1000;

// Every card a queued owner message answers (older entries: just questionId).
export function questionLinksOf(item) {
  if (Array.isArray(item?.questionLinks) && item.questionLinks.length) return item.questionLinks.filter((l) => l && typeof l.questionId === "string");
  return item?.questionId ? [{ questionId: item.questionId, questionAnswer: item.questionAnswer ?? null }] : [];
}
// A question the supervisor closed and that is asked again this soon was a
// blip: the same record comes back instead of a new one.
const REOPEN_MS = 60 * 60 * 1000;
const PUSH_KEEP_MS = 24 * 60 * 60 * 1000;
const NUDGES_KEPT = 20;
const FACTS_KEPT = 8;
const CLOSED_QUESTIONS_KEPT = 200;
// Records of closed owner decisions kept (consideredAsks), one or two per
// session: several times the sessions a busy node sees in a month.
const CONSIDERED_ASKS_KEPT = 2000;
// Spans of time the service was not running that are kept (downtime): weeks
// of restarts on a node that restarts twenty times a day. Past that the
// oldest span is forgotten and its time counts against a question's day.
const DOWNTIME_SPANS_KEPT = 500;
// A stop that begins within a minute of the last one's end is the same
// outage: a service that crashes on start runs for seconds between stops,
// and the owner had none of that time. Joined, so one crash loop takes one
// span and cannot push earlier outages off the list.
const DOWNTIME_JOIN_MS = 60 * 1000;
// The service marks itself running once a minute (markRunning). A mark this
// late means the process did not run in between: its host slept. Ten missed
// marks are no hiccup of a running process, and a sleep too short to notice
// costs an agent question under one percent of its day.
const RUNNING_MARK_GAP_MS = 10 * 60 * 1000;
const OPTIONS_MAX = 4;
const OPTION_MAX_CHARS = 240;
const INFRA_BLOCKED_KEPT = 200;
const FEEDBACK_KEPT = 500;
const FIXES_KEPT = 100;
const SELF_SESSIONS_KEPT = 50;
// The owner closed these; the same ask stays quiet for a TTL.
const OWNER_CLOSED = new Set(["answered", "dismissed"]);
// Who gave a question's answer. "answered" alone does not say the owner
// did: the Supervisor answers under a standing rule (answeredVia names it)
// and from its chat turns, and the system closes its own bookkeeping cards.
// A caller that names no actor leaves it unknown (null), never the owner.
export const ANSWER_ACTORS = Object.freeze(["owner", "supervisor-rule", "supervisor-chat", "system"]);

// Card and HTTP callers name their server-verified initiator ("owner",
// "session:<id>", "agent:<id>", "client:<name>", "api-token"). A session or
// an agent is a model acting. A client or token the server could not verify
// as the owner is recorded as it named itself: unknown, never the owner.
// No initiator at all is an in-process owner surface, as actCard reads it.
export function answerActorForInitiator(by, via = null) {
  const who = String(by ?? "").trim();
  if (!who || who === "owner") return { by: "owner", via: via ?? null };
  if (/^(?:session|agent):/.test(who)) return { by: "supervisor-chat", via: who };
  return { by: null, via: who };
}

export function answerActorFields(actor) {
  const by = typeof actor === "string" ? actor : actor?.by;
  const via = actor && typeof actor === "object" ? clampText(actor.via ?? "", 120) || null : null;
  return { answeredBy: ANSWER_ACTORS.includes(by) ? by : null, answeredVia: via };
}

// An answer the Supervisor gave with no act of the owner's behind it: a
// standing rule's, or a chat turn's that ran on a standing auto-approval
// (actor.standing names its category) instead of the owner approving the
// call. The agent is told so wherever it reads the answer.
export function isSupervisorOwnAnswer(actor) {
  return actor?.by === "supervisor-rule" || (actor?.by === "supervisor-chat" && Boolean(actor.standing));
}
// A review close is the model's guess, so it holds only this long; then the
// same ask comes back as a new question, reviewed again before it pings.
// Not an agent's own question: the owner decided (2026-12-17) that no clock
// brings one back, only a change in its session or the owner reopening it.
const REVIEW_HOLD_MS = 6 * 60 * 60 * 1000;
// The owner's Later on a card: snoozed this long unless the action names a
// time (ISO, with its zone) or a number of hours; never longer than a week.
export const SNOOZE_DEFAULT_MS = 4 * 60 * 60 * 1000;
export const SNOOZE_MAX_HOURS = 7 * 24;
const SNOOZE_MAX_MS = SNOOZE_MAX_HOURS * 60 * 60 * 1000;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const HOURS = /^\d+(?:\.\d+)?$/;
// The agent message an ask came from, for the review.
const ASK_CONTEXT_MAX = 600;
// An agent's own question: one it wrote, or an item of its question card.
const AGENT_KINDS = new Set(["agent-ask", "agent-card"]);

// Only a delivered nudge spends the no-progress budget. A failed send still
// starts the cooldown so a broken route is not retried every tick; dry-runs,
// proposals, and blocked attempts are history only.
const ATTEMPT_STATUSES = new Set(["sent"]);
const COOLDOWN_STATUSES = new Set(["sent", "failed", "owner-answer"]);
// A send that never reached the thread, for backoff and for telling the
// owner. The owner at the keyboard, or a turn still running, is not the
// route failing: those wait for the next tick and leave the streak alone.
const UNDELIVERED_STATUSES = new Set(["blocked", "failed"]);
const REACHED_STATUSES = new Set(["sent", "owner-answer", "escalated"]);
const UNCONFIRMED_DELIVERY_HOLD_RE = /both unconfirmed; held, no automatic resend/i;
// The owner being active is no failure. A presence probe that keeps failing
// ("front app unknown", "presence check too slow") is: it builds the streak
// so the owner hears why nothing lands.
// A chat stopped on a provider limit, a nudge found delivered (its turn
// confirmed, answered, running, or failed), or one status check sent after
// an unconfirmable delivery, is not a route failing either: the Supervisor
// owns what comes next.
const BENIGN_BLOCKS = /^(owner using |turn running|frontmost app changed|waiting for idle|screen saver on|Provider (?:usage|session)-limit until |Previous nudge was delivered|Previous Paseo turn confirmed|Sent one status check)/;

function emptyState() {
  return {
    version: 1,
    savedAt: null,
    downtime: [],
    mode: null,
    snapshot: null,
    ledger: {},
    questions: [],
    actions: [],
    escalations: {},
    infraDown: {},
    infraBlocked: {},
    uiBlockedSince: {},
    infraUp: {},
    pushes: [],
    muted: {},
    appRestarts: {},
    restartedAt: {},
    feedback: [],
    fixes: [],
    suggestions: [],
    diagnosis: {},
    fixLocks: {},
    fixCommands: {},
    selfSessions: [],
    preferences: defaultPreferences(),
    organization: { projects: [], threadAssignments: {}, projectAliases: {}, reviewedCompletions: {} },
    followThroughWatches: [],
    pendingChatNotices: [],
    queuedOwnerMessages: [],
    undeliveredOwnerReplies: [],
    supervisorChatNotices: {},
    lastProactiveChatAt: null,
    lastOwnerAckAt: null,
    surfacedDecisions: {},
    checkinVerdicts: {},
    checkinFailures: {},
    stallReviews: {},
    stallReviewFailures: {},
    stallReviewRuns: normalizeStallReviewRuns(null),
    dismissedAgentTurns: {},
    consideredAsks: {},
    providerFailovers: {},
    failoverIntents: {},
    failoverHoldRounds: {},
    unavailableModelRoutes: {},
    noticeHolds: {},
    continuationBudgets: {},
    contextRequestLog: {},
    terminalPrs: {},
    sourceHealth: {},
    usage: {},
    lastPrReads: {},
    createdSessions: {},
    closeoutChecks: {},
    sessionTags: {}
  };
}

const CREATED_SESSIONS_MAX = 500;
const CLOSEOUT_CHECKS_MAX = 500;
const SESSION_TAGS_MAX = 1000;
const SESSION_TAG_VALUES = new Set(["standing_project", "finite"]);
const CLOSEOUT_STATUSES = new Set(["awaiting_reply", "ready_to_archive", "has_remaining_work"]);

function normalizeSessionTags(raw) {
  if (!isObject(raw)) return {};
  const entries = Object.entries(raw)
    .filter(([key, val]) => Boolean(key) && isObject(val) && SESSION_TAG_VALUES.has(String(val.tag ?? "").trim().toLowerCase()))
    .sort((a, b) => String(a[1].updatedAt ?? "").localeCompare(String(b[1].updatedAt ?? "")))
    .slice(-SESSION_TAGS_MAX);
  const out = {};
  for (const [key, val] of entries) {
    const cleanKey = String(key).trim();
    if (!cleanKey) continue;
    out[cleanKey] = {
      key: cleanKey,
      tag: String(val.tag).trim().toLowerCase(),
      note: typeof val.note === "string" && val.note.trim() ? clampText(redactSecrets(val.note.trim()), 200) : null,
      updatedBy: clampText(String(val.updatedBy ?? "owner"), 40),
      updatedAt: typeof val.updatedAt === "string" && Number.isFinite(Date.parse(val.updatedAt)) ? val.updatedAt : null
    };
  }
  return out;
}

function normalizeCreatedSessions(raw) {
  if (!isObject(raw)) return {};
  const entries = Object.entries(raw)
    .filter(([key, val]) => Boolean(key) && isObject(val))
    .sort((a, b) => String(a[1].createdAt ?? "").localeCompare(String(b[1].createdAt ?? "")))
    .slice(-CREATED_SESSIONS_MAX);
  const out = {};
  for (const [key, val] of entries) {
    out[key] = {
      createdAt: typeof val.createdAt === "string" && Number.isFinite(Date.parse(val.createdAt)) ? val.createdAt : iso(Date.now()),
      source: clampText(val.source || "supervisor", 40),
      ...(typeof val.workspace === "string" && val.workspace.trim() ? { workspace: clampText(val.workspace.trim(), 120) } : {}),
      ...(typeof val.project === "string" && val.project.trim() ? { project: clampText(val.project.trim(), 120) } : {}),
      ...(typeof val.title === "string" && val.title.trim() ? { title: clampText(redactSecrets(val.title.trim()), 160) } : {})
    };
  }
  return out;
}

function normalizeCloseoutChecks(raw) {
  if (!isObject(raw)) return {};
  const entries = Object.entries(raw)
    .filter(([key, val]) => Boolean(key) && isObject(val) && typeof val.requestedAt === "string")
    .sort((a, b) => String(a[1].requestedAt ?? "").localeCompare(String(b[1].requestedAt ?? "")))
    .slice(-CLOSEOUT_CHECKS_MAX);
  const out = {};
  for (const [key, val] of entries) {
    const status = CLOSEOUT_STATUSES.has(val.status) ? val.status : "awaiting_reply";
    out[key] = {
      requestedAt: Number.isFinite(Date.parse(val.requestedAt)) ? val.requestedAt : iso(Date.now()),
      checklist: Array.isArray(val.checklist) ? val.checklist.filter((s) => typeof s === "string" && s.trim()).slice(0, CLOSEOUT_COMBINED_MAX_ITEMS).map((s) => clampText(redactSecrets(s), 240)) : [],
      extraChecks: Array.isArray(val.extraChecks) ? val.extraChecks.filter((s) => typeof s === "string" && s.trim()).slice(0, 10).map((s) => clampText(redactSecrets(s), 240)) : [],
      status,
      repliedAt: typeof val.repliedAt === "string" && Number.isFinite(Date.parse(val.repliedAt)) ? val.repliedAt : null,
      replySnippet: typeof val.replySnippet === "string" && val.replySnippet.trim() ? clampText(redactSecrets(val.replySnippet.trim()), 400) : null,
      verifiedAt: typeof val.verifiedAt === "string" && Number.isFinite(Date.parse(val.verifiedAt)) ? val.verifiedAt : null
    };
  }
  return out;
}

const SURFACED_DECISIONS_MAX = 500;

function normalizeDecisionText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\b\d+\s+(threads?|sessions?|chats?|items?|stuck|stopped)\b/g, "# $1")
    .replace(/\b((?:waiting|waited|no word in|queued|elapsed|idle|silent)\s+)\d+(?:\.\d+)?\s?(?:ms|s|m|h|d|min|mins|minutes?|hours?|days?)\b/gi, "$1#")
    .replace(/\s+/g, " ")
    .trim();
}

export function actionableDecisionKey(question) {
  if (!question || typeof question !== "object") return null;
  const kind = String(question.kind ?? "ask").trim().toLowerCase();
  const prRef = question.prRef ? String(question.prRef).trim().toLowerCase() : "";
  if (kind === "ready" && prRef) return `ready:${prRef}`;
  if (question.mergeAsk === true && prRef) return `merge:${prRef}`;
  const rawDedupe = String(question.dedupeKey ?? "").trim();
  const groupBase = rawDedupe.replace(/:\d+$/, "");
  if (!question.threadKey && /^(?:limit:group|open:group|deliver:group|infra:)/.test(groupBase)) {
    return `group:${groupBase}`;
  }
  if (question.threadKey) {
    if (kind === "prompt") return `prompt:${question.threadKey}`;
    if (kind === "agent-card" && rawDedupe) return `card:${question.threadKey}:${rawDedupe}`;
    return `thread:${question.threadKey}:${kind}:${prRef}`;
  }
  if (groupBase) return `dedupe:${groupBase}`;
  const rawTitle = normalizeDecisionText(question.askedAs?.title ?? question.title);
  return `other:${kind}:${shortHash(rawTitle)}`;
}

export function actionableDecisionMaterialHash(question) {
  if (!question || typeof question !== "object") return null;
  const kind = String(question.kind ?? "ask").trim().toLowerCase();
  const prRef = question.prRef ? String(question.prRef).trim().toLowerCase() : "";
  const rawTitle = question.askedAs?.title ?? question.title ?? "";
  const rawOptions = Array.isArray(question.askedAs?.options) && question.askedAs.options.length > 0
    ? question.askedAs.options
    : (Array.isArray(question.options) ? question.options : []);
  const normOpts = rawOptions
    .filter((opt) => typeof opt === "string" && opt.toLowerCase() !== "dismiss")
    .map(normalizeDecisionText)
    .filter(Boolean)
    .sort();
  if (kind === "ready" && prRef) {
    return shortHash(JSON.stringify(["ready", prRef]));
  }
  // A merge decision is the PR at a head with its choices: an agent or the
  // review rewording the ask is not a new decision; a new head is.
  if (question.mergeAsk === true && prRef) {
    return shortHash(JSON.stringify(["merge", prRef, String(question.askedHead ?? ""), normOpts]));
  }
  const rawDedupe = String(question.dedupeKey ?? "").trim().replace(/:\d+$/, "");
  if (!question.threadKey && /^(?:limit:group|open:group|deliver:group|infra:)/.test(rawDedupe)) {
    // Which sessions are affected is material (a different session's
    // blocker is a different decision); how many scans saw it is not.
    const members = (Array.isArray(question.threadKeys) ? question.threadKeys : []).map(String).sort();
    return shortHash(JSON.stringify(["group", rawDedupe, normOpts, members]));
  }
  const normTitle = normalizeDecisionText(rawTitle);
  // Generic titles (e.g. "Needs your decision" from the decisions-gate path)
  // place the actual request in `question.body`, so include normalized body
  // text there while keeping specific titles resilient to context-refresh prose.
  const genericTitle = !normTitle || /^(?:needs?\s+(?:your\s+)?decision|decision\s+needed|owner\s+decision|waiting\s+on\s+(?:you|owner)|question|action\s+needed|input\s+needed|needs\s+you)$/i.test(normTitle);
  const normBody = genericTitle ? normalizeDecisionText(question.body ?? "") : "";
  return shortHash(JSON.stringify([
    kind,
    prRef,
    Boolean(question.mergeAsk),
    normTitle,
    ...(normBody ? [normBody] : []),
    normOpts
  ]));
}

function normalizeSurfacedDecisions(raw, nowMs = Date.now()) {
  if (!isObject(raw)) return {};
  const out = {};
  const entries = Object.entries(raw)
    .filter(([key, val]) => Boolean(key) && isObject(val) && typeof val.materialHash === "string")
    .filter(([, val]) => {
      const seenMs = toMs(val.lastSeenAt ?? val.surfacedAt, 0);
      return seenMs === 0 || nowMs - seenMs < QUESTION_TTL_MS;
    })
    .slice(-SURFACED_DECISIONS_MAX);
  for (const [key, val] of entries) {
    out[key] = {
      materialHash: String(val.materialHash),
      surfacedAt: typeof val.surfacedAt === "string" ? val.surfacedAt : iso(nowMs),
      lastSeenAt: typeof val.lastSeenAt === "string" ? val.lastSeenAt : (typeof val.surfacedAt === "string" ? val.surfacedAt : iso(nowMs)),
      questionId: typeof val.questionId === "string" ? val.questionId : null
    };
  }
  return out;
}

const CHECKIN_SKIP_VERDICTS = new Set(["already_asked", "already_answered", "moot", "suppressed"]);

// Decisions the check-in considered and did not post, each with why and for
// which material hash, so an unchanged one is not judged again every run.
// Separate from surfacedDecisions: nothing here says the owner saw it.
function normalizeCheckinVerdicts(raw, nowMs = Date.now()) {
  if (!isObject(raw)) return {};
  const out = {};
  const entries = Object.entries(raw)
    .filter(([key, val]) => Boolean(key) && isObject(val) && typeof val.materialHash === "string" && CHECKIN_SKIP_VERDICTS.has(val.verdict))
    .filter(([, val]) => {
      const seenMs = toMs(val.lastSeenAt ?? val.decidedAt, 0);
      return seenMs === 0 || nowMs - seenMs < QUESTION_TTL_MS;
    })
    .slice(-SURFACED_DECISIONS_MAX);
  for (const [key, val] of entries) {
    const decidedAt = typeof val.decidedAt === "string" ? val.decidedAt : iso(nowMs);
    out[key] = {
      verdict: val.verdict,
      reason: clampText(redactSecrets(String(val.reason ?? "")), 400),
      materialHash: String(val.materialHash),
      decidedAt,
      lastSeenAt: typeof val.lastSeenAt === "string" ? val.lastSeenAt : decidedAt,
      by: val.by === "gate" ? "gate" : "agent",
      questionId: typeof val.questionId === "string" ? val.questionId : null
    };
  }
  return out;
}

// Consecutive failed reviews per decision, for the same material hash.
function normalizeCheckinFailures(raw, nowMs = Date.now()) {
  if (!isObject(raw)) return {};
  const out = {};
  const entries = Object.entries(raw)
    .filter(([key, val]) => Boolean(key) && isObject(val) && typeof val.materialHash === "string" && Number(val.count) > 0)
    .filter(([, val]) => nowMs - toMs(val.lastAt, nowMs) < QUESTION_TTL_MS)
    .slice(-SURFACED_DECISIONS_MAX);
  for (const [key, val] of entries) {
    out[key] = {
      count: Math.min(99, Math.round(Number(val.count))), materialHash: String(val.materialHash), lastAt: typeof val.lastAt === "string" ? val.lastAt : iso(nowMs),
      ...(typeof val.reason === "string" && val.reason ? { reason: clampText(redactSecrets(val.reason), 240) } : {})
    };
  }
  return out;
}

function seedSurfacedDecisionsFromExisting(questions, notices, nowMs = Date.now()) {
  const out = {};
  for (const q of Array.isArray(questions) ? questions : []) {
    if (!isObject(q) || q.status !== "open" || q.kind === "completed") continue;
    // Only evidence that this question itself reached the owner counts; an
    // unrelated chat notice does not prove it appeared in a check-in.
    const alreadySurfaced = Boolean(q.outreachId || q.pushedAt);
    if (!alreadySurfaced) continue;
    const dKey = actionableDecisionKey(q);
    const mHash = actionableDecisionMaterialHash(q);
    if (!dKey || !mHash) continue;
    const stamp = typeof q.updatedAt === "string" ? q.updatedAt : (typeof q.createdAt === "string" ? q.createdAt : iso(nowMs));
    out[dKey] = {
      materialHash: mHash,
      surfacedAt: stamp,
      lastSeenAt: stamp,
      questionId: typeof q.id === "string" ? q.id : null
    };
  }
  return out;
}

const ORG_PROJECTS_MAX = 60;
const ORG_THEMES_MAX = 24;
const ORG_ASSIGNMENTS_MAX = 400;
const ORG_ALIASES_MAX = 120;
const ORG_REVIEWED_MAX = 500;
// A dismissed notice quiets its scope for a day (holdNotices).
export const NOTICE_HOLD_MS = DAY_MS;
const NOTICE_HOLDS_MAX = 300;

function normalizeNoticeHolds(raw) {
  const out = {};
  if (!isObject(raw)) return out;
  for (const [key, stamp] of Object.entries(raw).slice(-NOTICE_HOLDS_MAX)) {
    if (key && typeof stamp === "string" && Number.isFinite(Date.parse(stamp))) out[key] = stamp;
  }
  return out;
}

function slugifyOrgName(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const PROJECT_PRIORITIES = new Set(["asap", "high", "normal", "low"]);
const PROJECT_MATCHERS_MAX = 12;

function normalizeProjectPriority(raw, fallback = "normal") {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return fallback;
  if (s === "critical" || s === "urgent" || s === "p0" || s === "asap") return "asap";
  if (s === "p1" || s === "high") return "high";
  if (s === "p2" || s === "normal" || s === "medium") return "normal";
  if (s === "p3" || s === "low") return "low";
  return PROJECT_PRIORITIES.has(s) ? s : fallback;
}

function normalizeProjectDeadline(raw) {
  if (raw === null || raw === "") return null;
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function normalizeProjectMatchers(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    const clean = clampText(String(entry ?? "").trim(), 80);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= PROJECT_MATCHERS_MAX) break;
  }
  return out;
}

function normalizeOrganization(raw) {
  const out = { projects: [], threadAssignments: {}, projectAliases: {}, reviewedCompletions: {} };
  if (!isObject(raw)) return out;
  const seenProjects = new Set();
  if (Array.isArray(raw.projects)) {
    for (const item of raw.projects) {
      if (!isObject(item)) continue;
      const name = clampText(String(item.name ?? "").trim(), 80);
      const id = slugifyOrgName(item.id || name);
      if (!name || !id || id === "general" || seenProjects.has(id)) continue;
      seenProjects.add(id);
      const themes = [];
      const seenThemes = new Set();
      if (Array.isArray(item.themes)) {
        for (const t of item.themes) {
          const tName = clampText(String(isObject(t) ? t.name : t ?? "").trim(), 80);
          const tId = slugifyOrgName(isObject(t) ? (t.id || tName) : tName);
          if (!tName || !tId || tId === "general" || seenThemes.has(tId)) continue;
          seenThemes.add(tId);
          themes.push({ id: tId, name: tName });
          if (themes.length >= ORG_THEMES_MAX) break;
        }
      }
      const goal = typeof item.goal === "string" && item.goal.trim() ? clampText(item.goal.trim(), 400) : null;
      const charter = normalizeProjectCharter(item.charter, {
        existing: null,
        fallbackGoal: goal,
        projectName: name,
        nowIso: typeof item.charter?.updatedAt === "string"
          ? item.charter.updatedAt
          : (typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString())
      });
      out.projects.push({
        id,
        name,
        themes,
        pinned: item.pinned === true,
        approvedDone: item.approvedDone === true,
        priority: normalizeProjectPriority(item.priority, "normal"),
        deadlineAt: normalizeProjectDeadline(item.deadlineAt ?? item.deadline ?? null),
        goal: goal ?? charter?.objective ?? null,
        matchers: normalizeProjectMatchers(item.matchers),
        charter,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : null,
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null
      });
      if (out.projects.length >= ORG_PROJECTS_MAX) break;
    }
  }
  if (isObject(raw.threadAssignments)) {
    for (const [key, entry] of Object.entries(raw.threadAssignments).slice(0, ORG_ASSIGNMENTS_MAX)) {
      if (!key || !isObject(entry)) continue;
      const project = clampText(String(entry.project ?? "").trim(), 80) || null;
      const theme = clampText(String(entry.theme ?? "").trim(), 80) || null;
      if (!project && !theme) continue;
      out.threadAssignments[key] = {
        project,
        theme,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null
      };
    }
  }
  if (isObject(raw.projectAliases)) {
    for (const [aliasKey, canonical] of Object.entries(raw.projectAliases).slice(0, ORG_ALIASES_MAX)) {
      const cleanAlias = slugifyOrgName(aliasKey);
      const cleanTarget = clampText(String(canonical ?? "").trim().replace(/^#/, ""), 80);
      if (!cleanAlias || !cleanTarget || cleanAlias === "general") continue;
      out.projectAliases[cleanAlias] = cleanTarget;
    }
  }
  if (isObject(raw.reviewedCompletions)) {
    for (const [tKey, stamp] of Object.entries(raw.reviewedCompletions).slice(-ORG_REVIEWED_MAX)) {
      if (!tKey || typeof stamp !== "string" || !Number.isFinite(Date.parse(stamp))) continue;
      out.reviewedCompletions[tKey] = stamp;
    }
  }
  return out;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Short metadata plus a bounded, typed improvement plan; no arbitrary objects.
function questionMeta(meta) {
  if (!isObject(meta)) return null;
  const out = {};
  for (const [key, value] of Object.entries(meta).slice(0, 20)) {
    if (key === "items") continue;
    if (typeof value === "string") out[key] = value.slice(0, 120);
    else if (Array.isArray(value)) out[key] = value.filter((item) => typeof item === "string").slice(0, 20).map((item) => item.slice(0, 200));
  }
  if (Array.isArray(meta.items)) {
    const cleanItems = meta.items
      .filter((item) => isObject(item))
      .slice(0, 10)
      .map((item) => ({
        itemId: clampText(String(item.itemId ?? ""), 120),
        question: clampText(redactSecrets(String(item.question ?? "")), 300),
        options: Array.isArray(item.options)
          ? item.options.filter((opt) => typeof opt === "string").slice(0, 12).map((opt) => clampText(redactSecrets(opt), 240))
          : [],
        multiSelect: item.multiSelect === true,
        freeText: item.freeText !== false,
        ...(isObject(item.source) ? {
          source: {
            ...(typeof item.source.app === "string" ? { app: clampText(item.source.app, 40) } : {}),
            ...(typeof item.source.cardId === "string" ? { cardId: clampText(item.source.cardId, 120) } : {}),
            ...(typeof item.source.itemId === "string" ? { itemId: clampText(item.source.itemId, 120) } : {}),
            ...(typeof item.source.threadKey === "string" ? { threadKey: clampText(item.source.threadKey, 160) } : {})
          }
        } : {})
      }))
      .filter((item) => item.question);
    if (cleanItems.length) out.items = cleanItems;
  }
  if (isObject(meta.plan) && REMEDIES.includes(meta.plan.remedy)) {
    out.plan = suggestionPlan({ remedy: meta.plan.remedy,
      nextAction: redactSecrets(clampText(meta.plan.nextAction, 2000)),
      acceptance: redactSecrets(clampText(meta.plan.acceptance, 2000)) });
  }
  if (isObject(meta.clarification) && typeof meta.clarification.answer === "string") {
    out.clarification = { answer: redactSecrets(clampText(meta.clarification.answer, 2000)),
      answeredAt: clampText(meta.clarification.answeredAt, 40), reconsideredAt: clampText(meta.clarification.reconsideredAt, 40) };
  }
  return Object.keys(out).length ? out : null;
}

function makeId(prefix) {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function toMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// When the question was last asked (records saved before lastAskedAt used
// createdAt), or closed if that came later.
function lastAskMs(question) {
  return Math.max(toMs(question.lastAskedAt ?? question.createdAt, 0), toMs(question.answeredAt, 0));
}

// A question ID belongs to a short-lived presentation. A dismissal belongs
// to the originating agent turn, even if a later scan uses another card ID.
// Never reuse that dismissal for a permission, PR gate, or group.
function dismissalKey(q) {
  return q?.kind === "agent-ask" && q.threadKey && !q.threadKeys?.length && !q.mergeAsk
    && !q.meta?.ownerGate && !q.meta?.cardId && !q.askedHead && !q.prRef
    && !String(q.dedupeKey ?? "").startsWith("goal-gate:") ? q.threadKey : null;
}

function rememberDismissal(turns, q) {
  const key = dismissalKey(q);
  const at = toMs(q?.agentAskedAt, null);
  if (q?.status !== "dismissed" || !key || !at || at > toMs(q.answeredAt, 0)) return;
  if (at >= (turns[key]?.at ?? 0)) turns[key] = { at, body: shortHash(q.askedAs?.body ?? q.body ?? "") };
}

function restoredDismissals(raw) {
  const turns = isObject(raw.dismissedAgentTurns) ? { ...raw.dismissedAgentTurns } : {};
  for (const q of Array.isArray(raw.questions) ? raw.questions : []) rememberDismissal(turns, q);
  return turns;
}

// The supervisor's review closed it (stale, junk, a duplicate).
function isReviewClosed(question) {
  return question.status === "resolved" && question.resolvedBy === "review";
}

// How a session's last owner decision ended, kept apart from the question
// history. That history holds CLOSED_QUESTIONS_KEPT closed records shared
// with every notice, and a notice asked again each scan always ranks newest,
// so a closed ask fell out within minutes and the portfolio sweep carded the
// same agent message again (one node, 2026-12-16: 1,014 of 1,821 cards).
// One record per session, written only when a decision about that one
// session closes, so no notice can push it out.
const CONSIDERED_KINDS = new Set(["agent-ask", "agent-card", "ready"]);

// An agent's own question is asked under a key that names its session and
// agent message: the scan's ask, the judge's wording of it, an item of its
// question card, the sweep's card for it. Any other question of an agent
// kind is the Supervisor's, about a condition its key names (a goal gate, a
// hold, a blocker): when the condition changes it is asked under a new key.
const OWN_ASK_KEY = /^(?:ask|card|reconcile):/;

// A rule's close that no later scan can undo: the PR the ask was about
// merged or closed. The rule that closes it says so (resolveQuestion's
// final), since its reasons are worded many ways ("#12 merged", "merged
// acme/app#12", "#12 complete and merged externally"). A close recorded
// before 2026-12-17 says neither yes nor no, and is told by the two wordings
// that then stood for it (settledAsk's and reapGhostQuestions's).
const FINAL_CLOSE_WORDING = /^(?:#\d+|PR) (?:already )?(?:merged|closed)\b/;

function isFinalClose(q) {
  return Object.hasOwn(q, "resolvedFinal") ? q.resolvedFinal === true : FINAL_CLOSE_WORDING.test(String(q.resolveReason ?? ""));
}

function closedMs(q) {
  return toMs(q.status === "expired" ? q.expiredAt : q.answeredAt, null);
}

// How an agent question's close stands until something changes, or null for
// a close that keeps its own hold. The review's, an expiry and a rule's
// final close stand. A rule whose condition can come back (CI running
// again, a mute) does not, nor does the owner's answer or dismissal.
function standingOutcome(q) {
  if (!AGENT_KINDS.has(q.kind)) return null;
  if (q.status === "expired") return "expired";
  if (isReviewClosed(q)) return "review";
  return q.status === "resolved" && isFinalClose(q) ? "resolved" : null;
}

// Where an agent question's standing close is remembered, apart from its
// session's own record: one slot per session for the agent's own question,
// whatever key and wording it is asked with, and one per key for a question
// of the Supervisor's. A merge card's close, a rule's or the owner's answer
// to another card replaces the session's record and leaves these.
function askSlot(threadKey, key) {
  return OWN_ASK_KEY.test(String(key ?? "")) ? ownAskSlot(threadKey) : String(key ?? "");
}

function ownAskSlot(threadKey) {
  return `ask:${threadKey}`;
}

// The PR commit an ask stood at: the PR it named (else its session's) and
// the head it was asked at (else what the last scan read for that PR). A
// later head on the same PR is a change worth a new card. The PR is kept
// with the head because an ask can name another PR than its session's row
// shows, and that head read as a new commit on the row's PR every time.
function consideredCommit(q, snapshot) {
  const pr = (Array.isArray(snapshot?.threads) ? snapshot.threads : []).find((row) => row?.key === q.threadKey)?.pr;
  const sessionPr = terminalKey(pr?.ref);
  const prRef = terminalKey(q.prRef) ?? sessionPr;
  if (!prRef) return { prRef: null, head: null };
  const head = typeof q.askedHead === "string" && q.askedHead ? q.askedHead : prRef === sessionPr ? pr.headOid ?? pr.head : null;
  return { prRef, head: String(head ?? "").slice(0, 10) || null };
}

// The agent message a closed question covers: the one it names. A card that
// names none (a merge card) covers what the agent had said when the card
// opened: a question the agent posted while it stood open is not what was
// closed.
function consideredAt(q) {
  return toMs(q.agentAskedAt, null) ?? toMs(q.createdAt, null) ?? closedMs(q);
}

// Another commit on the PR that was considered. Only within one PR: the head
// of another PR the ask named is no commit on this one. A review close made
// before that PR was ever read kept no commit: its first read is news to the
// review, which then looks at the ask once more with the PR in view.
function newCommitSince(considered, { prRef = null, head = null } = {}) {
  const headNow = String(head ?? "").slice(0, 10);
  if (!headNow || !considered.prRef || considered.prRef !== terminalKey(prRef)) return false;
  return considered.head ? considered.head !== headNow : considered.outcome === "review";
}

// What brings back an agent's own question once it was closed or left to
// expire: the agent says something newer than what was considered, or the
// PR that was considered gets another commit. Time passing never does (the
// owner's decision, 2026-12-17). seen: the agent message an ask is about
// now, and the PR commit it stands at.
function changedSince(considered, seen) {
  return (Number.isFinite(seen.agentMs) && seen.agentMs > considered.at) || newCommitSince(considered, seen);
}

// A review close that cites a merged or closed PR says nothing about an ask
// the agent made after that PR closed.
export function reviewCitesEarlierPrClose(reason, pr, agentMs) {
  const reasonText = String(reason ?? "");
  const closedForMergedPr = /\b(?:merged|closed)\b/i.test(reasonText)
    && !/\b(?:owner|user)\s+(?:replied|answered|already\s+answered|chose|approved|decided|confirmed)\b/i.test(reasonText);
  const prIsClosed = pr?.state === "MERGED" || pr?.state === "CLOSED";
  const prClosedMs = toMs(pr?.mergedAt, null) ?? toMs(pr?.closedAt, null);
  return closedForMergedPr && prIsClosed && prClosedMs !== null && agentMs !== null && agentMs > prClosedMs;
}

// The one close that does not stand although nothing changed: the review's,
// when its reason cites a PR that merged or closed before the agent asked.
// The ask is put to the owner once more. Once: the card that does so is
// marked (secondLook) and so is the record of its close, which then stands
// whatever it cites. Else the scan's ask and the sweep's, which come under
// different keys, each opened a card on the other's close, scan after scan.
function owedSecondLook(considered, { agentMs = null, pr = null } = {}) {
  return considered.outcome === "review" && !considered.secondLook
    && reviewCitesEarlierPrClose(considered.reason, pr, agentMs ?? considered.at);
}

// A session's record of its last closed ask (consideredAsks) still stands
// for an ask about the agent message at agentMs: nothing changed since.
// However that ask ended, the same message is not put to the owner again.
// One rule for the portfolio sweep and for the scan's own ask
// (upsertQuestion), so the two cannot drift. pr: the session's PR as last
// read; prRef and head: the PR commit the ask stands at, when it names one.
export function consideredStands(considered, { agentMs = null, pr = null, prRef = pr?.ref ?? null, head = pr?.headOid ?? pr?.head ?? null } = {}) {
  if (!considered || !Number.isFinite(considered.at)) return false;
  if (changedSince(considered, { agentMs, prRef, head })) return false;
  return !owedSecondLook(considered, { agentMs, pr });
}

function boundConsidered(asks) {
  const keys = Object.keys(asks);
  if (keys.length <= CONSIDERED_ASKS_KEPT) return asks;
  keys.sort((a, b) => asks[a].closedAt - asks[b].closedAt);
  for (const key of keys.slice(0, keys.length - CONSIDERED_ASKS_KEPT)) delete asks[key];
  return asks;
}

function rememberConsidered(asks, q, { snapshot = null, muted = null } = {}) {
  if (!CONSIDERED_KINDS.has(q?.kind) || !q.threadKey || q.threadKeys?.length || q.status === "open") return;
  const closedAt = closedMs(q);
  if (closedAt === null) return;
  // A rule closing an ask on a muted session is the mute at work, not a
  // view on the ask: when the mute ends the ask is owed again.
  if (q.status === "resolved" && !isReviewClosed(q) && toMs(muted?.[q.threadKey], 0) > closedAt) return;
  const why = isReviewClosed(q) ? q.reviewReason ?? q.resolveReason : q.status === "resolved" ? q.resolveReason : null;
  const record = {
    closedAt,
    outcome: isReviewClosed(q) ? "review" : q.status,
    // What was closed. A record kept before 2026-12-17 says none and is
    // read once, on load (restoredConsidered).
    kind: q.kind,
    reason: clampText(redactSecrets(why), 160) || null,
    ...consideredCommit(q, snapshot),
    questionId: q.id ?? null,
    ...(q.secondLook ? { secondLook: true } : {})
  };
  // The agent message the session was considered up to; it only moves
  // forward.
  asks[q.threadKey] = { at: Math.max(consideredAt(q), asks[q.threadKey]?.at ?? 0), ...record };
  rememberStanding(asks, q, record);
  boundConsidered(asks);
}

// The standing close of an agent question, in its own slot (askSlot). The
// agent's own question is remembered by the agent message it was about and
// by nothing else: a merge card's opening time is later than a message the
// owner was never shown, and must not read as that message considered. One
// that names no agent message has no slot: only its closed card holds it.
function rememberStanding(asks, q, record) {
  if (!standingOutcome(q)) return;
  const slot = askSlot(q.threadKey, q.dedupeKey);
  const askedAt = toMs(q.agentAskedAt, null);
  if (slot !== ownAskSlot(q.threadKey)) asks[slot] = { at: consideredAt(q), ...record };
  else if (askedAt !== null) asks[slot] = { at: Math.max(askedAt, asks[slot]?.at ?? 0), ...record };
}

// An agent question is open (again): the standing close in its slot is over.
// For the agent's own question so is its session's record, unless that is a
// merge card's. Else a mute's close of the open card, which is not
// remembered, would leave the older close holding the ask when the mute
// ends. A card about a newer agent message is another question: what is
// remembered of the older message's close stays, so that message is not
// carded again once the newer card is answered or closed by a rule.
function standsNoMore(asks, q) {
  if (!AGENT_KINDS.has(q.kind) || !q.threadKey || q.threadKeys?.length) return;
  const slot = askSlot(q.threadKey, q.dedupeKey);
  const askedAt = toMs(q.agentAskedAt, null);
  const over = (record) => Boolean(record) && !(askedAt !== null && askedAt > record.at);
  if (over(asks[slot])) delete asks[slot];
  if (slot === ownAskSlot(q.threadKey) && asks[q.threadKey]?.kind !== "ready" && over(asks[q.threadKey])) delete asks[q.threadKey];
}

function restoredConsidered(raw) {
  const questions = (Array.isArray(raw.questions) ? raw.questions : []).filter(isObject);
  const asks = {};
  if (isObject(raw.consideredAsks)) {
    for (const [key, entry] of Object.entries(raw.consideredAsks)) {
      if (isObject(entry) && Number.isFinite(entry.at) && Number.isFinite(entry.closedAt)) asks[key] = entry;
    }
    // A record kept before 2026-12-17 is its session's only one and does not
    // say what was closed. Its card says, while the history still holds it:
    // an agent question's standing close gets its slot, a merge card's gets
    // none. With the card gone, a review close or an expiry counts as the
    // agent's own question, as it did until now.
    const cards = new Map(questions.map((q) => [q.id, q]));
    for (const [key, entry] of Object.entries(asks)) {
      if (Object.hasOwn(entry, "kind")) continue;
      const card = cards.get(entry.questionId);
      entry.kind = card?.kind ?? null;
      const { at: _at, ...record } = entry;
      if (card) rememberStanding(asks, card, record);
      else if (entry.outcome === "review" || entry.outcome === "expired") asks[ownAskSlot(key)] ??= { ...entry };
    }
  } else {
    // First start on a build that keeps this record: take what the question
    // history still holds, oldest close first so the latest one stands.
    const closed = questions.filter((q) => q.status !== "open");
    const seen = { snapshot: raw.snapshot, muted: isObject(raw.muted) ? raw.muted : null };
    for (const q of closed.sort((a, b) => (closedMs(a) ?? 0) - (closedMs(b) ?? 0))) rememberConsidered(asks, q, seen);
  }
  for (const q of questions) if (q.status === "open") standsNoMore(asks, q);
  return boundConsidered(asks);
}

// What the owner can bring back from the Cleared list: a question the
// review closed, or an agent question nobody answered in its day.
function reopenable(question) {
  return isReviewClosed(question) || (question.status === "expired" && AGENT_KINDS.has(question.kind));
}

// The Cleared list as the owner is shown it. An agent question stands until
// the owner reopens it (no clock brings it back), so none is cut. The
// Supervisor's other cards return by themselves: the newest `max` of them.
export function clearedShown(list, max) {
  const others = list.filter((q) => !AGENT_KINDS.has(q?.kind)).slice(0, max);
  return list.filter((q) => AGENT_KINDS.has(q?.kind) || others.includes(q));
}

// A dismissal holds while the same ask keeps coming, and so does an answer
// relayed to the agent's own question: its words stay up until it replies.
// A review close holds the same way: up to REVIEW_HOLD_MS, or with no limit
// on an agent's own question (holdEnded). Other answers ("later", "keep
// going", "opened", "retry") leave the condition to the owner, so the ask
// returns a TTL after the answer.
function holdsWhileAsked(question) {
  return question.status === "dismissed" || AGENT_KINDS.has(question.kind) || isReviewClosed(question);
}

// A group the review closed that now covers another thread is a new ask.
function widens(question, fields) {
  const covered = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
  return (fields.threadKeys ?? []).some((key) => !covered.includes(key));
}

// The review's wording stands while the policy asks the same way (askedAs
// is the policy's wording under the rewrite); a reworded ask shows the
// policy's words until the next review.
function keepReviewWording(question, fields) {
  if (!question.askedAs) return;
  const same = question.askedAs.title === fields.title && JSON.stringify(question.askedAs.options ?? []) === JSON.stringify(fields.options);
  if (same) Object.assign(fields, { title: question.title, options: question.options });
  else fields.askedAs = null;
}

// When the question was put to the owner (a reopen by the owner, or an
// answer handed back, puts it again): its expiry runs from here. A snoozed
// one is put again when its snooze ends, so it never expires mid-snooze.
function liveSinceMs(question) {
  return Math.max(toMs(question.liveSince ?? question.createdAt, 0), toMs(question.snoozedUntil, 0));
}

// How much of the time since `since` the service was not running. downtime:
// the spans it was stopped or its host slept ({ from, to } in ms), kept in
// the state apart from every question (FleetStore._leaveOut).
function downtimeSince(downtime, since) {
  let total = 0;
  for (const span of downtime ?? []) total += Math.max(0, span.to - Math.max(span.from, since));
  return total;
}

// When a question's day is over. Time the service was not running is not
// time the owner had, so it is left out of an agent question's day: else an
// outage longer than what was left of that day expires every open one on the
// first read, and no clock brings an expired agent question back. Every
// other card counts the wall clock, and comes back by itself. The day still
// starts when the question was put to the owner (liveSinceMs), so a Later
// ends when the owner said and nothing a card's revision is made of moves.
function expiryMs(question, downtime, limits = null) {
  const since = liveSinceMs(question);
  return since + questionTtlMs(question, limits) + (AGENT_KINDS.has(question.kind) ? downtimeSince(downtime, since) : 0);
}

function questionHasExpired(question, now, downtime, limits = null) {
  if (question?.kind === "work-blocker") return false; // Lifetime follows the tracked goal.
  return now >= expiryMs(question, downtime, limits);
}

function restoredDowntime(raw) {
  const spans = (Array.isArray(raw) ? raw : []).filter((span) => isObject(span) && Number.isFinite(span.from) && Number.isFinite(span.to) && span.to > span.from);
  return spans.slice(-DOWNTIME_SPANS_KEPT);
}

// An open question the owner snoozed (Later) and whose snooze has not ended:
// off every list, count and push until then. It needs no wake-up job: the
// state compares times, so it is back on the first read after.
export function isQuestionSnoozed(question, now = Date.now()) {
  if (question?.status !== "open") return false;
  const until = toMs(question.snoozedUntil, null);
  return Number.isFinite(until) && until > toMs(now, Date.now());
}

// When a Later with this value ends: an ISO time with its zone, or a
// positive number of hours, each capped at a week; anything else (none, the
// old "dismiss" or "later" labels, a time already past) is the default.
export function snoozeUntilFor(value, now = Date.now()) {
  const base = toMs(now, Date.now());
  const fallback = base + SNOOZE_DEFAULT_MS;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? base + Math.min(value, SNOOZE_MAX_HOURS) * 60 * 60 * 1000 : fallback;
  }
  const text = typeof value === "string" ? value.trim() : "";
  if (HOURS.test(text)) {
    const hours = Number(text);
    return hours > 0 ? base + Math.min(hours, SNOOZE_MAX_HOURS) * 60 * 60 * 1000 : fallback;
  }
  if (ISO_WITH_ZONE.test(text)) {
    const at = Date.parse(text);
    return Number.isFinite(at) && at > base ? Math.min(at, base + SNOOZE_MAX_MS) : fallback;
  }
  return fallback;
}

// When a Later ends, for the owner: in their zone when one is configured,
// with the zone named so the time is never ambiguous.
export function formatSnoozeEnd(when, timeZone = null) {
  const at = toMs(when, null);
  if (!Number.isFinite(at)) return String(when ?? "later");
  const options = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" };
  try { return new Date(at).toLocaleString("en-US", { ...options, ...(timeZone ? { timeZone } : {}) }); }
  catch { return new Date(at).toLocaleString("en-US", options); }
}

// Start of an owner close's TTL.
function heldSinceMs(question) {
  return holdsWhileAsked(question) ? lastAskMs(question) : toMs(question.answeredAt, 0);
}

// Whether time alone has ended a close's hold. It never ends the review's
// close of an agent's own question: only a change does (changedSince).
function holdEnded(question, now) {
  if (isReviewClosed(question)) return !AGENT_KINDS.has(question.kind) && now - toMs(question.answeredAt, 0) >= REVIEW_HOLD_MS;
  return now - heldSinceMs(question) >= QUESTION_TTL_MS;
}

// Progress marks come from different producers; compare them key-order-free.
function markKey(mark) {
  if (mark === null || mark === undefined) return "null";
  if (!isObject(mark)) return JSON.stringify(mark);
  return JSON.stringify(Object.keys(mark).sort().map((key) => [key, mark[key]]));
}

function cleanBriefField(raw, max) {
  if (!raw) return null;
  const cleaned = redactSecrets(String(raw))
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\*{2,}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= max) return cleaned;
  const slice = cleaned.slice(0, max - 1);
  const minSentencePos = Math.floor(max * 0.45);
  let bestEnd = -1;
  const endRe = /[.!?](?=\s|$)/g;
  let m;
  while ((m = endRe.exec(slice)) !== null) {
    if (m.index + 1 >= minSentencePos) bestEnd = m.index + 1;
  }
  if (bestEnd > 0) return slice.slice(0, bestEnd).trim();
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(max * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-–—\s]+$/, "")}…`;
}

function sanitizeOptionConsequenceEntry(oc) {
  const undo = ["easy", "hard", "impossible"].includes(String(oc.undo ?? "").toLowerCase())
    ? String(oc.undo).toLowerCase()
    : null;
  const consequence = typeof oc.consequence === "string" && oc.consequence.trim()
    ? clampText(redactSecrets(oc.consequence), 400)
    : (typeof oc.after === "string" && oc.after.trim() ? clampText(redactSecrets(oc.after), 400) : null);
  return {
    option: clampText(redactSecrets(oc.option), 240),
    consequence,
    ...(typeof oc.title === "string" && oc.title.trim() ? { title: clampText(redactSecrets(oc.title), 180) } : {}),
    ...(typeof oc.after === "string" && oc.after.trim() ? { after: clampText(redactSecrets(oc.after), 320) } : {}),
    ...(typeof oc.tradeoff === "string" && oc.tradeoff.trim() ? { tradeoff: clampText(redactSecrets(oc.tradeoff), 200) } : {}),
    ...(undo ? { undo } : {}),
    ...(typeof oc.undoHow === "string" && oc.undoHow.trim() ? { undoHow: clampText(redactSecrets(oc.undoHow), 140) } : {}),
    ...(typeof oc.notChecked === "string" && oc.notChecked.trim() ? { notChecked: clampText(redactSecrets(oc.notChecked), 180) } : {})
  };
}

function sanitizeReviewBlocker(raw) {
  if (!isObject(raw)) return null;
  const need = cleanBriefField(raw.need, 240);
  const usedFor = cleanBriefField(raw.usedFor, 240);
  const whyYou = cleanBriefField(raw.whyYou, 260);
  const tried = Array.isArray(raw.tried)
    ? raw.tried.map((t) => cleanBriefField(t, 180)).filter(Boolean).slice(0, 5)
    : [];
  const site = cleanBriefField(raw.site, 120);
  const account = cleanBriefField(raw.account, 120);
  const windowLabel = cleanBriefField(raw.window, 140);
  const completableFrom = Array.isArray(raw.completableFrom)
    ? raw.completableFrom.map((v) => String(v ?? "").trim().toLowerCase()).filter((v) => v === "iphone" || v === "mac")
    : [];
  const resume = cleanBriefField(raw.resume, 240);
  if (!need && !whyYou && !tried.length && !resume) return null;
  return {
    ...(need ? { need } : {}),
    ...(usedFor ? { usedFor } : {}),
    ...(whyYou ? { whyYou } : {}),
    tried,
    ...(site ? { site } : {}),
    ...(account ? { account } : {}),
    ...(windowLabel ? { window: windowLabel } : {}),
    ...(completableFrom.length ? { completableFrom: [...new Set(completableFrom)] } : {}),
    ...(resume ? { resume } : {})
  };
}

function normalizeOptions(options, max = OPTIONS_MAX) {
  const out = [];
  for (const option of Array.isArray(options) ? options : []) {
    const text = clampText(option, OPTION_MAX_CHARS);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function emptyLedger() {
  return { nudges: [], lastProgressMark: null, attemptsWithoutProgress: 0, lastNudgeAt: null, undelivered: null };
}

export class FleetStore {
  constructor({ dir, defaultMode = null, limits = {}, now = () => Date.now() } = {}) {
    if (!dir) throw new TypeError("FleetStore needs a dir");
    this.dir = dir;
    this.statePath = path.join(dir, "state.json");
    this.journalPath = path.join(dir, "actions.jsonl");
    this.defaultMode = MODES.includes(defaultMode) ? defaultMode : null;
    this.limits = { ...DEFAULTS, ...limits };
    this.now = now;
    this.lastWriteError = null;
    this.mutationVersion = 0;
    this.state = this._load();
    // When the service last marked itself running (markRunning). Until it
    // does, a long time between two calls is time passing, not a host asleep.
    this.ranAt = null;
    // This process is starting: nothing ran since the state was last written.
    this._leaveOut(this._lastWrittenMs(), this.now());
    // Expired questions whose outreach copy the supervisor still has to
    // close; after a restart that includes older ones (closing is idempotent).
    this.expired = this.state.questions.filter((q) => q.status === "expired" && q.outreachId).map((q) => ({ ...q }));
  }

  // ─── mode and snapshot ──────────────────────────────────────────────────

  // null until the owner picks a mode, so the env/config default still wins.
  get mode() {
    return this.state.mode ?? this.defaultMode;
  }

  setMode(mode) {
    if (!MODES.includes(mode)) return null;
    const previous = this.state.mode;
    this.state.mode = mode;
    this._saveNow();
    if (this.lastWriteError) {
      this.state.mode = previous;
      throw new Error("Supervisor mode could not be saved. Check available disk space and retry.");
    }
    return mode;
  }

  recordSnapshot(snapshot) {
    this.state.snapshot = snapshot ?? null;
    this._save();
    return this.state.snapshot;
  }

  get snapshot() {
    return this.state.snapshot;
  }

  // ─── nudge ledger ───────────────────────────────────────────────────────

  ledgerFor(key) {
    const ledger = this.state.ledger[key];
    return ledger ? structuredClone(ledger) : emptyLedger();
  }

  // The owner answered or dismissed the can't-deliver question for this
  // thread: it is not asked about again for this failure streak.
  ackUndelivered(key) {
    const ledger = this.state.ledger[key];
    if (!ledger?.undelivered) return;
    ledger.undelivered.ackedAt = iso(this.now());
    // The owner's own acknowledgment: it stands for the streak, whatever an
    // automatic retry had recorded before (recordNudge keeps an owner ack).
    delete ledger.undelivered.retriedBy;
    this._save();
  }

  // The Supervisor's own retry of a failure streak that delivered nothing
  // (busy, closed, unreachable): once its last failed send is
  // UNDELIVERED_RETRY_MS old, it is acknowledged as the owner's "done"
  // would be, so sends resume without an owner answer. A streak that may
  // have landed (UNCERTAIN_DELIVERY_RE) waits for the owner. Returns the
  // retried thread keys.
  retryUndelivered(now = this.now(), { threadsByKey = null } = {}) {
    const retried = [];
    for (const [key, ledger] of Object.entries(this.state.ledger ?? {})) {
      const streak = ledger?.undelivered;
      if (!streak?.count || streak.ackedAt) continue;
      const lastAt = Date.parse(streak.lastAt ?? "");
      if (!Number.isFinite(lastAt) || now - lastAt < UNDELIVERED_RETRY_MS) continue;
      const isSafeRetry = streak.safe === true && streak.uncertain !== true;
      let isExpiredUnconfirmedHold = false;
      if (!isSafeRetry && (streak.unconfirmedHold === true || UNCONFIRMED_DELIVERY_HOLD_RE.test(String(streak.reason ?? "")))) {
        const liveThread = threadsByKey?.get?.(key)
          ?? (Array.isArray(this.state.snapshot?.threads) ? this.state.snapshot.threads.find((t) => t?.key === key) : null);
        if (
          liveThread
          && liveThread.agentStatus === "idle"
          && !liveThread.meta?.activeTurn
          && liveThread.state !== "running"
        ) {
          isExpiredUnconfirmedHold = true;
        }
      }
      if (!isSafeRetry && !isExpiredUnconfirmedHold) continue;
      streak.ackedAt = iso(now);
      streak.retriedBy = "supervisor";
      if (isExpiredUnconfirmedHold) streak.holdExpiredAt = iso(now);
      retried.push(key);
    }
    if (retried.length) this._save();
    return retried;
  }

  recordNudge(key, entry = {}, progressMark) {
    if (!key) return null;
    const ledger = this.state.ledger[key] ?? emptyLedger();
    const status = entry.status ?? "sent";
    const at = iso(toMs(entry.at, this.now()));
    ledger.nudges.push({
      at,
      playbook: entry.playbook ?? null,
      route: entry.route ?? null,
      status,
      messageHash: entry.messageHash ?? null,
      // When the send started, and the facts the nudge was about.
      ...(entry.sentAt ? { sentAt: iso(toMs(entry.sentAt, toMs(at, this.now()))) } : {}),
      ...(entry.factsKey ? { factsKey: String(entry.factsKey), facts: (Array.isArray(entry.facts) ? entry.facts : []).slice(0, FACTS_KEPT).map((item) => clampText(item, 80)) } : {})
    });
    if (ledger.nudges.length > NUDGES_KEPT) ledger.nudges.splice(0, ledger.nudges.length - NUDGES_KEPT);
    if (progressMark !== undefined && markKey(progressMark) !== markKey(ledger.lastProgressMark)) {
      ledger.attemptsWithoutProgress = 0;
      ledger.lastProgressMark = progressMark ?? null;
    }
    if (ATTEMPT_STATUSES.has(status)) ledger.attemptsWithoutProgress += 1;
    if (COOLDOWN_STATUSES.has(status)) ledger.lastNudgeAt = at;
    const detail = String(entry.detail ?? "");
    if (UNDELIVERED_STATUSES.has(status) && !BENIGN_BLOCKS.test(detail)) {
      // The thread worked since the last failure: this is a new incident,
      // and an answer to the old one does not cover it.
      const workedSince = toMs(entry.threadActivityAt, null);
      const ended = ledger.undelivered && workedSince !== null && workedSince > toMs(ledger.undelivered.lastAt, 0);
      const prev = ended ? null : (ledger.undelivered ?? null);
      const reason = clampText(detail, 160) || status;
      // Whether this send may have landed, judged on the whole outcome (the
      // structured flag, and the full detail before it is shortened: a long
      // error can push "unconfirmed: may have been sent" past the cut). It
      // sticks for the streak: one send that may have landed is enough.
      const fullDetail = String(entry.certaintyDetail ?? "") || detail;
      // Safe only when this failure says, in a known form, that nothing left
      // (DELIVERED_NOTHING_RE) and nothing marks it as possibly delivered.
      // A failure with no word on what happened, or one in words no rule
      // knows, may have landed.
      const uncertain = entry.unconfirmed === true || UNCERTAIN_DELIVERY_RE.test(detail) || UNCERTAIN_DELIVERY_RE.test(fullDetail);
      const nothingSent = !uncertain && DELIVERED_NOTHING_RE.test(fullDetail);
      // The Supervisor's own retry (retryUndelivered) acknowledged a streak
      // that had delivered nothing. If a retry now may have landed, that
      // acknowledgment does not cover it: only the owner resumes it, so
      // the owner is asked again. An owner's acknowledgment stands.
      const keepAck = prev?.ackedAt && !(prev.retriedBy === "supervisor" && !nothingSent);
      const unconfirmedHold = UNCONFIRMED_DELIVERY_HOLD_RE.test(detail)
        || UNCONFIRMED_DELIVERY_HOLD_RE.test(fullDetail)
        || prev?.unconfirmedHold === true;
      ledger.undelivered = {
        count: (prev?.count ?? 0) + 1, since: prev?.since ?? at, lastAt: at, reason,
        ackedAt: keepAck ? prev.ackedAt : null,
        ...(keepAck && prev.retriedBy ? { retriedBy: prev.retriedBy } : {}),
        ...(uncertain || prev?.uncertain === true ? { uncertain: true } : {}),
        ...(unconfirmedHold ? { unconfirmedHold: true } : {}),
        // Every failure of the streak delivered nothing: the Supervisor may
        // resume it itself. One that may have landed ends that for the streak.
        ...(nothingSent && (!prev || prev.safe === true) ? { safe: true } : {})
      };
    } else if (REACHED_STATUSES.has(status)) {
      ledger.undelivered = null;
    }
    this.state.ledger[key] = ledger;
    this._save();
    return structuredClone(ledger);
  }

  // ─── needs-you questions ────────────────────────────────────────────────

  // meta: small facts the supervisor acts on when the owner answers (a
  // permission card's stateId, an app and the chats running in it).
  // askedHead: the PR head the ask was made at (a move past it settles it).
  // An agent's own ask (agent-ask) also carries mergeAsk (it asks to merge,
  // so it holds until answered or merged) and askedBy ("judge" when the
  // judge raised it, which reads the chat only before a nudge).
  upsertQuestion({ dedupeKey, kind = null, threadKey = null, threadKeys = null, prRef = null, title, body = "", options = [], playbook = null, askContext = null, agentAskedAt = null, originalMessage = null, meta = null, askedHead = null, mergeAsk = false, askedBy = null, card = null, contextSnapshot = null, reviewBrief = null, needsYou = undefined } = {}) {
    if (hasFollowupChoice({ kind, title, body, askContext, contextSnapshot })) mergeAsk = false;
    const now = this.now();
    this._expireQuestions(now);
    // Where an agent's ask came from, as first seen: the thread may move on
    // while the ask stays open.
    const origin = { askContext: clampTail(redactSecrets(askContext), ASK_CONTEXT_MAX) || null, agentAskedAt: agentAskedAt ?? null };
    if (originalMessage) Object.assign(origin, decisionSource({ threadKey, threadKeys, originalMessage }));
    const cleanReviewBrief = isObject(reviewBrief)
      ? {
          ...(reviewBrief.ask ? { ask: cleanBriefField(reviewBrief.ask, 200) } : {}),
          ...(reviewBrief.today ? { today: cleanBriefField(reviewBrief.today, 360) } : {}),
          ...(reviewBrief.heldUp ? { heldUp: cleanBriefField(reviewBrief.heldUp, 120) } : {}),
          ...(isObject(reviewBrief.blocker) ? { blocker: sanitizeReviewBlocker(reviewBrief.blocker) } : {}),
          context: cleanBriefField(reviewBrief.context, 240),
          whatChanged: cleanBriefField(reviewBrief.whatChanged, 500),
          decision: cleanBriefField(reviewBrief.decision, 260),
          recommendation: cleanBriefField(reviewBrief.recommendation, 420),
          suggestedReplies: Array.isArray(reviewBrief.suggestedReplies)
            ? reviewBrief.suggestedReplies.map((r) => clampText(redactSecrets(r), 120)).filter(Boolean).slice(0, 4)
            : [],
          ...(Array.isArray(reviewBrief.optionConsequences) && reviewBrief.optionConsequences.length
            ? {
                optionConsequences: reviewBrief.optionConsequences
                  .filter((oc) => isObject(oc) && typeof oc.option === "string" && oc.option.trim() && (typeof oc.consequence === "string" && oc.consequence.trim() || typeof oc.after === "string" && oc.after.trim()))
                  .slice(0, 5)
                  .map((oc) => sanitizeOptionConsequenceEntry(oc))
              }
            : {}),
          ...(reviewBrief.deterministic === true ? { deterministic: true } : {})
        }
      : null;
    const cleanContext = isObject(contextSnapshot) ? structuredClone(contextSnapshot) : null;
    const mergeContext = (prev, next, expectedPrRef = null) => {
      if (!next && !isObject(prev)) return undefined;
      const keepPrevPr = isObject(prev?.pr)
        && (!expectedPrRef || !prev.pr.ref || prev.pr.ref === expectedPrRef)
        && (!next?.pr?.ref || !prev.pr.ref || prev.pr.ref === next.pr.ref);
      if (!isObject(next)) {
        if (!isObject(prev)) return undefined;
        return keepPrevPr ? prev : { ...prev, pr: null };
      }
      if (!isObject(prev)) return next;
      const nextClean = Object.fromEntries(
        Object.entries(next).filter(([k, v]) => k !== "pr" && v !== null && v !== undefined && (!Array.isArray(v) || v.length > 0))
      );
      const nextPrClean = isObject(next.pr)
        ? Object.fromEntries(Object.entries(next.pr).filter(([, v]) => v !== null && v !== undefined && (!Array.isArray(v) || v.length > 0)))
        : null;
      const mergedPr = nextPrClean
        ? { ...(keepPrevPr ? prev.pr : {}), ...nextPrClean }
        : (keepPrevPr ? prev.pr : null);
      return {
        ...prev,
        ...nextClean,
        pr: mergedPr
      };
    };
    const fields = {
      ...(card ? { card: clampText(redactSecrets(card), this.limits.cardBodyMax) } : {}),
      threadKey: threadKey ?? null,
      prRef: prRef ?? null,
      title: clampText(redactSecrets(title), this.limits.titleMax) || "(untitled)",
      // A card item's body is its whole question and its choices.
      // Grouped delivery-failure summaries stay compact (220 chars max) so
      // long per-member error lists never bloat the stored summary prose.
      body: clampText(redactSecrets(body), kind === "agent-card" ? Math.max(this.limits.cardBodyMax, 1800) : (kind === "deliver" ? Math.min(this.limits.bodyMax, 220) : this.limits.bodyMax)),
      options: normalizeOptions(options, kind === "agent-card" ? 5 : OPTIONS_MAX),
      playbook: playbook ?? null,
      kind: kind ?? null,
      // Grouped questions ("5 threads capped") cover several threads.
      threadKeys: Array.isArray(threadKeys) && threadKeys.length ? threadKeys.slice(0, 50) : null,
      ...(questionMeta(meta) ? { meta: questionMeta(meta) } : {}),
      ...(kind === "agent-ask" ? { mergeAsk: Boolean(mergeAsk), askedBy: askedBy ?? null } : {}),
      ...(typeof needsYou === "boolean" ? { needsYou } : {})
    };
    const head = typeof askedHead === "string" && askedHead ? askedHead : null;
    let key = String(dedupeKey ?? "").trim() || `${fields.threadKey ?? "fleet"}:${fields.title}`;
    // A deploy decision can outlive the PR a long-running QA thread tracks.
    // Never rewrite the target behind an existing card ID. Keep legacy holds
    // (including owner dismissals) only for the target they actually covered.
    if (key.startsWith("goal-gate:") && (meta?.ownerGate === "deploy_approval" || /:deploy_approval(?::|$)/.test(key))) {
      const target = normalizePrRefKey(prRef);
      const legacy = this.state.questions.find((q) => q.dedupeKey === key);
      if (legacy && normalizePrRefKey(legacy.prRef) !== target) key += `:target:${shortHash(target)}`;
    }
    if (!this.state.questions.some((q) => q.status === "open" && readyKeysEqual(q.dedupeKey, key))) this._adoptLegacyAsk(key, fields, origin);
    const existing = this.state.questions.find((q) => q.status === "open" && readyKeysEqual(q.dedupeKey, key));
    if (existing) {
      // Not saved on its own: the next write (at least the tick's snapshot)
      // carries it.
      // scanAskedAt: only a scan asking it sets this (a reopen does not).
      // Asking again does not push its expiry back (liveSinceMs).
      Object.assign(existing, { lastAskedAt: iso(now), scanAskedAt: iso(now) });
      const existingAgentMs = toMs(existing.agentAskedAt, null);
      const originAgentMs = toMs(origin.agentAskedAt, null);
      const askContentChanged = existing.title !== fields.title || existing.body !== fields.body;
      const isGoalGateKey = String(key).startsWith("goal-gate:") || Boolean(fields.meta?.goalContractId);
      const newerAgentTurn = Number.isFinite(originAgentMs)
        && (!Number.isFinite(existingAgentMs) || originAgentMs > existingAgentMs)
        && (askContentChanged || isGoalGateKey);
      let refreshedTurn = false;
      let compiledInvalidated = false;
      const existingCompiled = existing.compiledDecision;
      if (existingCompiled && typeof existingCompiled === "object") {
        const askBackMs = toMs(existingCompiled.critic?.askBackAt, null);
        const replyAfterAskBack = Number.isFinite(originAgentMs) && Number.isFinite(askBackMs) && originAgentMs > askBackMs;
        if (newerAgentTurn || askContentChanged || replyAfterAskBack) {
          existing.compiledDecision = { ...existingCompiled, sourceHash: "" };
          compiledInvalidated = true;
        }
      }
      if (newerAgentTurn) {
        existing.agentAskedAt = origin.agentAskedAt;
        if (origin.askContext) existing.askContext = origin.askContext;
        if (origin.originalMessage) {
          existing.originalMessage = origin.originalMessage;
          existing.originalMessageTruncated = origin.originalMessageTruncated;
        } else {
          delete existing.originalMessage;
          delete existing.originalMessageTruncated;
        }
        // Clear stale review cache so the card reflects the newer agent turn immediately.
        existing.reviewedAt = null;
        existing.reviewFingerprint = null;
        existing.reviewReason = null;
        existing.reviewCategory = null;
        existing.reviewStreak = 0;
        existing.reviewBrief = cleanReviewBrief ?? null;
        refreshedTurn = true;
      } else {
        if (!existing.askContext && (!existing.agentAskedAt || existing.agentAskedAt === origin.agentAskedAt)) {
          existing.askContext = origin.askContext;
          existing.agentAskedAt ??= origin.agentAskedAt;
        }
        if (!existing.originalMessage && origin.originalMessage && existing.agentAskedAt === origin.agentAskedAt) {
          existing.originalMessage = origin.originalMessage;
          existing.originalMessageTruncated = origin.originalMessageTruncated;
        }
      }
      if (cleanContext) existing.contextSnapshot = mergeContext(existing.contextSnapshot, cleanContext, fields.prRef);
      // Asked again at a new head: the ask stands at that head.
      if (head) existing.askedHead = head;
      keepReviewWording(existing, fields);
      // A rescan refreshes scan metadata but never the owner's progress on a
      // multi-question ask.
      if (existing.meta?.itemAnswers) {
        fields.meta = {
          ...(fields.meta ?? {}),
          itemAnswers: existing.meta.itemAnswers,
          ...(existing.meta.questionItemDefs ? { questionItemDefs: existing.meta.questionItemDefs } : {}),
          ...(existing.meta.questionItemsTotal ? { questionItemsTotal: existing.meta.questionItemsTotal } : {})
        };
      }
      const changed = Object.keys(fields).some((name) => JSON.stringify(existing[name]) !== JSON.stringify(fields[name]));
      const needsBriefFill = Boolean(!refreshedTurn && cleanReviewBrief && (!existing.reviewBrief ||
        (kind === "work-blocker" && JSON.stringify(cleanReviewBrief) !== JSON.stringify(existing.reviewBrief))));
      if (kind === "work-blocker") fields.askContext = origin.askContext;
      if (changed || needsBriefFill || refreshedTurn || compiledInvalidated) {
        Object.assign(existing, fields, ...(needsBriefFill ? [{ reviewBrief: cleanReviewBrief }] : []), { updatedAt: iso(now) });
        this._save();
      }
      return { ...existing };
    }
    // An answer, dismissal or review close holds (see holdsWhileAsked), so
    // the next tick neither reopens it with a new id nor pushes the phone again.
    // A delivery-failure answer holds on each thread's failure streak (see
    // ackUndelivered), so the group question itself never holds: a thread
    // that starts failing later is asked about, one already answered is not.
    // A merge card for a PR already verified merged is never opened again,
    // whatever late read asked for it (terminal-prs.js).
    const terminal = mergeCardBlocked(this.state.terminalPrs, { ...fields, mergeAsk: Boolean(mergeAsk) || fields.mergeAsk === true });
    if (terminal) {
      return { id: null, dedupeKey: key, ...fields, status: "resolved", resolveReason: `${fields.prRef} merged`, suppressed: true, terminal: { ...terminal } };
    }
    // What this ask is about now, for the holds on an agent question: the
    // agent message it came from and the PR commit it stands at.
    const seen = { agentMs: toMs(origin.agentAskedAt, null), ...consideredCommit({ threadKey: fields.threadKey, prRef: fields.prRef, askedHead: head }, this.state.snapshot) };
    // An ask that ran out before its PR was ever read kept no commit. The
    // first head read since is the one it stood at, so the next one counts.
    const standing = AGENT_KINDS.has(fields.kind) ? this.state.consideredAsks?.[askSlot(fields.threadKey, key)] : null;
    if (standing && standing.outcome !== "review" && !standing.head && seen.head && standing.prRef === seen.prRef) standing.head = seen.head;
    const closed = fields.kind === "deliver" ? null : this._ownerClosed(key, now, fields, origin, head, seen);
    if (closed) {
      if (holdsWhileAsked(closed)) closed.lastAskedAt = iso(now);
      return { ...closed, suppressed: true };
    }
    const scope = dismissalKey({ ...fields, dedupeKey: key, askedHead: head });
    const dismissed = scope && this.state.dismissedAgentTurns?.[scope];
    if (dismissed && dismissed.at === toMs(origin.agentAskedAt, null) && dismissed.body === shortHash(fields.body)) {
      return { id: null, dedupeKey: key, ...fields, status: "dismissed", suppressed: true };
    }
    // It expired while still asked: quiet for a TTL, then asked anew. An
    // agent's own question stays closed instead, until its session changes.
    const expired = this._expiredHold(key, now, fields, seen);
    if (expired) {
      expired.lastAskedAt = iso(now);
      return { ...expired, suppressed: true };
    }
    // The agent asks again in a newer message while its last ask is still
    // open: one question per agent, so the open one takes the new ask in
    // place (same id, same outreach copy, no second push).
    const superseded = this._supersedeAgentAsk(key, fields, origin, head, now, cleanContext, mergeContext);
    if (superseded) return superseded;
    // The ask's last close still stands (the review's, an expiry, a rule's
    // final close): nothing changed since, so it is neither a blip to reopen
    // nor a new card.
    const remembered = this._rememberedClose(key, fields, seen);
    if (remembered?.stands) {
      const { considered } = remembered;
      const stoodOn = this._standsOn(considered, key, fields, origin, now);
      return { id: stoodOn?.id ?? null, dedupeKey: key, ...fields, status: considered.outcome === "expired" ? "expired" : "resolved", suppressed: true };
    }
    // The card that opens from here is the ask's one second look when that
    // is all that keeps its last close from standing (owedSecondLook).
    const secondLook = remembered?.secondLook ? { secondLook: true } : {};
    // Same record, same outreach copy, no second push.
    const resolved = this._recentlyResolved(key, now);
    if (resolved) {
      this._reconsider(resolved);
      keepReviewWording(resolved, fields);
      const mergedSnap = mergeContext(resolved.contextSnapshot, cleanContext, fields.prRef);
      if (origin.agentAskedAt && resolved.agentAskedAt !== origin.agentAskedAt) {
        delete resolved.originalMessage;
        delete resolved.originalMessageTruncated;
      }
      Object.assign(resolved, fields, (origin.askContext || origin.agentAskedAt || origin.originalMessage) ? origin : {}, mergedSnap ? { contextSnapshot: mergedSnap } : {}, cleanReviewBrief && !resolved.reviewBrief ? { reviewBrief: cleanReviewBrief } : {}, secondLook, {
        status: "open", answeredAt: null, resolveReason: null, reopenedAt: iso(now), updatedAt: iso(now),
        reopenHistory: [...(resolved.reopenHistory ?? []), iso(now)].filter((at) => now - Date.parse(at) <= 7 * DAY_MS),
        lastAskedAt: iso(now), scanAskedAt: iso(now), expiresAt: iso(expiryMs(resolved, this.state.downtime, this.limits))
      });
      this._save();
      return { ...resolved, reopened: true };
    }
    const question = {
      id: makeId("fq"),
      dedupeKey: key,
      ...fields,
      ...((origin.askContext || origin.agentAskedAt || origin.originalMessage) ? origin : {}),
      ...(cleanContext ? { contextSnapshot: cleanContext } : {}),
      ...(cleanReviewBrief ? { reviewBrief: cleanReviewBrief } : {}),
      ...(head ? { askedHead: head } : {}),
      ...secondLook,
      status: "open",
      answer: null,
      createdAt: iso(now),
      updatedAt: iso(now),
      answeredAt: null,
      lastAskedAt: iso(now),
      scanAskedAt: iso(now),
      expiresAt: iso(now + questionTtlMs(fields, this.limits)),
      outreachId: null,
      pushedAt: null
    };
    this._reconsider(question);
    this.state.questions.push(question);
    this._pruneQuestions();
    this._save();
    return { ...question };
  }

  // actor: who gave the answer ({ by, via }, see ANSWER_ACTORS).
  answerQuestion(id, answer, actor = null) {
    const text = clampText(answer, this.limits.bodyMax);
    if (!text) return null;
    // A new answer replaces whatever happened to the last one.
    const question = this._findQuestion(id);
    if (question?.deliveryNote) { delete question.deliveryNote; delete question.deliveryNoteAt; }
    return this._closeQuestion(id, "answered", text, answerActorFields(actor));
  }

  markQuestionDelivered(id, threadKey) {
    const question = this.state.questions.find((q) => q.id === id && q.status === "open");
    if (!question) return;
    question.deliveredThreadKeys = [...new Set([...(question.deliveredThreadKeys ?? []), threadKey])];
    this._save();
  }

  dismissQuestion(id) {
    return this._closeQuestion(id, "dismissed", null);
  }

  // The owner's Later: the question stays open with its id, outreach copy and
  // push record, and leaves the owner's lists until `until` (ms or ISO); then
  // it simply comes back (isQuestionSnoozed). Its day restarts from there.
  snoozeQuestion(id, until, { stewardDelegation = null } = {}) {
    const now = this.now();
    this._expireQuestions(now);
    const question = this._findQuestion(id);
    const untilMs = toMs(until, null);
    if (!question || question.status !== "open" || !Number.isFinite(untilMs) || untilMs <= now) return null;
    Object.assign(question, { snoozedAt: iso(now), snoozedUntil: iso(untilMs), updatedAt: iso(now) });
    if (stewardDelegation && typeof stewardDelegation === "object") {
      question.stewardDelegation = {
        at: iso(toMs(stewardDelegation.at, now)),
        threadKey: clampText(stewardDelegation.threadKey ?? "", 160) || null,
        domain: clampText(stewardDelegation.domain ?? "", 48) || null
      };
    }
    question.expiresAt = iso(expiryMs(question, this.state.downtime, this.limits));
    this._save();
    return { ...question };
  }

  // Reverts a steward-delegation snooze when a background CLI delivery fails to
  // reach the steward, returning the blocker immediately to Needs You.
  clearStewardDelegation(id, { expectedDelegatedAt = null } = {}) {
    const question = this._findQuestion(id);
    if (!question || question.status !== "open") return null;
    if (expectedDelegatedAt && question.stewardDelegation?.at !== expectedDelegatedAt) return null;
    delete question.stewardDelegation;
    delete question.snoozedAt;
    delete question.snoozedUntil;
    question.updatedAt = iso(this.now());
    this._save();
    return { ...question };
  }

  // The owner answered, but the answer could not be typed yet: the question
  // is answered (off the owner's list) and its message waits to be sent.
  // typedOnly: a risky ask's, sent only typed into the app. messageMax: an
  // owner's reply keeps all its words. The kept message keeps its line
  // breaks, as an immediate send would.
  queueAnswer(id, answer, message, { typedOnly = false, messageMax = this.limits.bodyMax, actor = null } = {}) {
    const text = clampText(answer, this.limits.bodyMax);
    if (!text) return null;
    return this._closeQuestion(id, "answered", text, { ...answerActorFields(actor), pendingDelivery: { message: clampTextLines(message, Math.max(this.limits.bodyMax, messageMax)), since: iso(this.now()),
      ...(typedOnly ? { typedOnly: true } : {}) } });
  }

  queuedAnswers() {
    return this.state.questions.filter((q) => q.status === "answered" && q.pendingDelivery).map((q) => ({ ...q }));
  }

  // A background send of a kept answer is in flight (at), or failed (null).
  markQueuedSending(id, at = iso(this.now())) {
    const question = this._findQuestion(id);
    if (!question?.pendingDelivery) return null;
    if (at) question.pendingDelivery.sendingAt = at;
    else delete question.pendingDelivery.sendingAt;
    this._save();
    return { ...question };
  }

  // sent, superseded (the owner typed in the thread since, or the agent no
  // longer asks it), or dropped.
  settleQueuedAnswer(id, outcome) {
    const question = this._findQuestion(id);
    if (!question?.pendingDelivery) return null;
    delete question.pendingDelivery;
    question.deliveredAnswer = outcome;
    question.updatedAt = iso(this.now());
    this._save();
    return { ...question };
  }

  // A background send that never reached the agent puts the owner's answer
  // back in front of them instead of suppressing the question for a day,
  // and a retry sends to those threads again. A different, later answer
  // from the owner is not undone.
  // A queued reply to an owner's card that left the queue without reaching
  // the agent (expired). Kept until the supervisor puts the card back.
  _noteUndeliveredReply(item, reason) {
    if (!item?.questionId) return;
    const list = Array.isArray(this.state.undeliveredOwnerReplies) ? this.state.undeliveredOwnerReplies : [];
    if (list.some((entry) => entry.id === item.id)) return;
    list.push({ id: item.id, questionId: item.questionId, questionAnswer: item.questionAnswer ?? null, questionLinks: questionLinksOf(item), threadKey: item.threadKey, reason, at: iso(this.now()) });
    // Never evict one still waiting: each is a card that would stay closed.
    // Bounded anyway: the queue holds 100 and every entry expires in a day.
    this.state.undeliveredOwnerReplies = list.slice(-UNDELIVERED_REPLIES_MAX);
  }

  takeUndeliveredOwnerReplies() {
    const list = Array.isArray(this.state.undeliveredOwnerReplies) ? this.state.undeliveredOwnerReplies : [];
    if (!list.length) return [];
    this.state.undeliveredOwnerReplies = [];
    this._save();
    return list.map((entry) => ({ ...entry }));
  }

  // Puts an owner's card back after its reply never reached the agent, once,
  // and only while that reply is still the card's answer (a newer, different
  // answer from the owner stands). note: what happened, shown on the card.
  reopenUndeliveredReply(questionId, { answer = null, threadKey = null, note = null } = {}) {
    const question = this._findQuestion(questionId);
    if (!question || question.status !== "answered") return null;
    if (answer !== null && question.answer !== answer) return null;
    const reopened = this.reopenQuestion(questionId, threadKey ? [threadKey] : [], { answer: question.answer, asked: true });
    if (!reopened) return null;
    const live = this._findQuestion(questionId);
    if (live && note) { live.deliveryNote = clampText(note, 240); live.deliveryNoteAt = iso(this.now()); this._save(); }
    return live ? { ...live } : reopened;
  }

  // An open card whose answer did not reach the agent says so (the same
  // note a reopened one carries): refused, or sent with no confirmation.
  // A new answer clears it (answerQuestion).
  noteQuestionDelivery(id, note) {
    const question = this._findQuestion(id);
    if (!question || question.status !== "open" || !note) return null;
    question.deliveryNote = clampText(note, 240);
    question.deliveryNoteAt = iso(this.now());
    this._save();
    return { ...question };
  }

  reopenQuestion(id, undeliveredKeys = [], { answer = null, asked = false } = {}) {
    const question = this._findQuestion(id);
    if (!question || !["open", "answered"].includes(question.status)) return null;
    if (question.status === "answered" && (answer === null || question.answer === answer)) {
      this._reconsider(question);
      // Put back with a fresh day, so an answer that failed near the end of
      // the old one does not expire on the next read.
      Object.assign(question, { status: "open", answer: null, answeredAt: null, answeredBy: null, answeredVia: null, outreachId: null, reopenedAt: null, updatedAt: iso(this.now()), liveSince: iso(this.now()), expiresAt: iso(this.now() + QUESTION_TTL_MS) });
      if (asked) question.lastAskedAt = iso(this.now());
    }
    if (question.deliveredThreadKeys) question.deliveredThreadKeys = question.deliveredThreadKeys.filter((key) => !undeliveredKeys.includes(key));
    this._save();
    return { ...question };
  }

  // The supervisor closes a question itself once the condition behind it is
  // gone. final: the condition is the question's PR having merged or closed,
  // which no later scan can undo, so the close of an agent question stands
  // until something changes (standingOutcome). Any other rule's condition
  // can come back (CI running again, a mute), and its ask with it.
  resolveQuestion(id, reason = null, { final = false } = {}) {
    return this._closeQuestion(id, "resolved", null, { resolveReason: clampText(reason, 160) || null, resolvedFinal: final === true });
  }

  // The review kept an open question. A rewrite changes the same record
  // (same dedupeKey), so its outreach copy updates in place; askedAs keeps
  // the policy's wording so the next tick's ask does not undo it.
  // A close the review proposed but held back (its mass-close cap): the
  // question is reviewed again at the next review, whatever its evidence.
  markReviewDeferred(id) {
    const question = this._findQuestion(id);
    if (!question || question.status !== "open") return null;
    question.reviewDeferredAt = iso(this.now());
    this._save();
    return { ...question };
  }

  recordReview(id, { title = null, options = null, fingerprint = null, reason = null, category = null, brief = null, recommendation = null, suggestedReplies = null, items = null, sameDecisionAs = null, prEvidenceMissing = false } = {}) {
    const question = this._findQuestion(id);
    if (!question || question.status !== "open") return null;
    const now = iso(this.now());
    const nextTitle = clampText(redactSecrets(title), this.limits.titleMax);
    const nextOptions = normalizeOptions(options);
    const retitled = Boolean(nextTitle) && nextTitle !== question.title;
    const reoptioned = nextOptions.length > 0 && JSON.stringify(nextOptions) !== JSON.stringify(question.options);
    if (retitled || reoptioned) {
      question.askedAs ??= { title: question.title, options: [...(question.options ?? [])] };
      if (retitled) question.title = nextTitle;
      if (reoptioned) question.options = nextOptions;
      question.updatedAt = now;
    }
    // Kept again with nothing changed: the supervisor checks it less often.
    const streak = fingerprint && fingerprint === question.reviewFingerprint ? (question.reviewStreak ?? 0) + 1 : 0;
    const nextBrief = (brief && typeof brief === "object") || recommendation || (Array.isArray(suggestedReplies) && suggestedReplies.length)
      ? {
          ...((brief?.ask || question.reviewBrief?.ask) ? { ask: cleanBriefField(brief?.ask ?? question.reviewBrief?.ask, 200) } : {}),
          ...((brief?.today || question.reviewBrief?.today) ? { today: cleanBriefField(brief?.today ?? question.reviewBrief?.today, 360) } : {}),
          ...((brief?.heldUp || question.reviewBrief?.heldUp) ? { heldUp: cleanBriefField(brief?.heldUp ?? question.reviewBrief?.heldUp, 120) } : {}),
          ...((isObject(brief?.blocker) || isObject(question.reviewBrief?.blocker)) ? { blocker: sanitizeReviewBlocker(isObject(brief?.blocker) ? brief.blocker : question.reviewBrief.blocker) } : {}),
          context: brief?.context ? clampText(redactSecrets(brief.context), 1200) : (question.reviewBrief?.context ?? null),
          whatChanged: brief?.whatChanged ? clampText(redactSecrets(brief.whatChanged), 1600) : (question.reviewBrief?.whatChanged ?? null),
          decision: brief?.decision ? clampText(redactSecrets(brief.decision), 800) : (question.reviewBrief?.decision ?? null),
          recommendation: recommendation ? cleanBriefField(recommendation, 600) : (question.reviewBrief?.recommendation ?? null),
          suggestedReplies: Array.isArray(suggestedReplies) && suggestedReplies.length
            ? suggestedReplies.slice(0, 4).map((item) => clampText(redactSecrets(item), 120)).filter(Boolean)
            : (question.reviewBrief?.suggestedReplies ?? []),
          ...((Array.isArray(brief?.optionConsequences) && brief.optionConsequences.length)
            ? {
                optionConsequences: brief.optionConsequences
                  .filter((oc) => isObject(oc) && typeof oc.option === "string" && oc.option.trim() && (typeof oc.consequence === "string" && oc.consequence.trim() || typeof oc.after === "string" && oc.after.trim()))
                  .slice(0, 5)
                  .map((oc) => sanitizeOptionConsequenceEntry(oc))
              }
            : (Array.isArray(question.reviewBrief?.optionConsequences) && question.reviewBrief.optionConsequences.length
                ? { optionConsequences: question.reviewBrief.optionConsequences }
                : {}))
        }
      : (question.reviewBrief ?? null);
    // Freeze question item IDs once the owner has answered/skipped/queued any
    // item so subsequent review refreshes never shift or lose partial answers.
    const hasAnsweredItems = Object.values(question.meta?.itemAnswers ?? {}).some(
      (entry) => entry && entry.status && entry.status !== "unanswered"
    );
    if (Array.isArray(items) && items.length > 0 && !hasAnsweredItems) {
      question.meta ??= {};
      question.meta.questionItemDefs = items.map((it, idx) => {
        const index = Number.isFinite(Number(it?.index)) ? Number(it.index) : idx + 1;
        const label = it?.label ?? it?.header ?? null;
        const basis = String(label || it?.question || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
        const itemId = it?.itemId || `rv${index}-${shortHash(basis).slice(0, 8)}`;
        return {
          itemId,
          index,
          label,
          header: label,
          question: it.question,
          whyPaused: it.whyPaused ?? null,
          context: it.context ?? null,
          choices: Array.isArray(it.choices) ? it.choices : [],
          ...(Array.isArray(it.optionDetails) && it.optionDetails.length ? { optionDetails: it.optionDetails } : {}),
          recommendedChoice: it.recommendedChoice ?? null,
          recommendation: it.recommendation ?? null,
          unblocks: it.unblocks ?? null,
          freeText: it.freeText !== false,
          ...(Array.isArray(it.prStories) && it.prStories.length ? { prStories: it.prStories } : {}),
          source: "review"
        };
      });
      question.meta.questionItemDefsSource = "review";
      question.meta.questionItemsTotal = question.meta.questionItemDefs.length;
    }
    if (sameDecisionAs && sameDecisionAs !== id) {
      question.sameDecisionAs = sameDecisionAs;
    }
    Object.assign(question, {
      reviewedAt: now, reviewFingerprint: fingerprint, reviewReason: clampText(reason, 160) || null, reviewCategory: category ?? null,
      reviewDeferredAt: null,
      reviewStreak: streak,
      // Reviewed while its PR could not be read (the fingerprint holds the
      // last good read): reviewed again once the PR reads live.
      reviewPrEvidenceMissing: prEvidenceMissing === true,
      ...(nextBrief ? { reviewBrief: nextBrief } : {})
    });
    this._save();
    return { ...question };
  }

  // The review closed it. It holds like a dismissal while the same ask keeps
  // coming (up to REVIEW_HOLD_MS; an agent's own question until its session
  // changes), and the reopen window never revives it. A pinned one stays.
  closeByReview(id, { category = "stale", reason = null, fingerprint = null, duplicateOf = null } = {}) {
    const question = this._findQuestion(id);
    if (!question || question.pinned) return null;
    const why = clampText(reason, 160) || null;
    return this._closeQuestion(id, "resolved", null, {
      resolvedBy: "review",
      resolveReason: clampText(`review: ${category}: ${why ?? "no longer needs you"}`, 160),
      reviewedAt: iso(this.now()), reviewFingerprint: fingerprint, reviewReason: why, reviewCategory: category,
      reviewDeferredAt: null,
      duplicateOf: duplicateOf ?? null
    });
  }

  // The owner brings back a question the review closed, or an agent question
  // nobody answered in its day: same record, same id and outreach copy.
  // Pinned, so the review keeps it until its ask changes.
  reopenReviewed(id) {
    const now = this.now();
    const question = this._findQuestion(id);
    if (!question || !reopenable(question)) return null;
    // A new copy of the same ask is already open (the hold ran out, or its
    // session changed).
    if (this.state.questions.some((q) => q.status === "open" && q.dedupeKey === question.dedupeKey)) return null;
    this._reconsider(question);
    Object.assign(question, {
      status: "open", answeredAt: null, resolvedBy: null, resolveReason: null, duplicateOf: null, pinned: true,
      reopenedAt: iso(now), updatedAt: iso(now), lastAskedAt: iso(now), liveSince: iso(now), expiresAt: iso(now + QUESTION_TTL_MS)
    });
    // The owner brought it back: shown now, whatever Later it had.
    delete question.snoozedAt;
    delete question.snoozedUntil;
    delete question.expiredAt;
    this._save();
    return { ...question };
  }

  // Every close the owner can undo whose ask was asked in the last day: a
  // review close, so a wrong one can be reopened, and an agent question
  // nobody answered, which no clock brings back. Newest first and one per
  // ask. One whose ask is open again (a widened group, a hold that ran out,
  // a session that changed) is left out: it cannot be reopened.
  reviewClosed() {
    const since = this.now() - QUESTION_TTL_MS;
    const openKeys = new Set(this.state.questions.filter((q) => q.status === "open").map((q) => q.dedupeKey));
    const seen = new Set();
    return this.state.questions
      .filter((q) => reopenable(q) && lastAskMs(q) > since && !openKeys.has(q.dedupeKey))
      .sort((a, b) => (closedMs(b) ?? 0) - (closedMs(a) ?? 0))
      .filter((q) => !seen.has(q.dedupeKey) && seen.add(q.dedupeKey))
      .map((q) => ({ ...q }));
  }

  // The running service says so once a minute (FleetSupervisor.start). A
  // mark that comes more than RUNNING_MARK_GAP_MS late is how a host that
  // slept without a restart is told from one that ran (_leaveOutSleep).
  markRunning() {
    const now = this.now();
    this._leaveOutSleep(now);
    this.ranAt = now;
  }

  // The service was stopped on purpose (FleetSupervisor.stop): no mark is
  // due any more, so a quiet store is not a host asleep.
  markStopped() {
    this.ranAt = null;
  }

  // Expired questions not yet handed out; each is returned once.
  takeExpired() {
    return this.expired.splice(0);
  }

  // Records how the notifier reached the owner so a later tick neither
  // re-posts the outreach item nor re-pushes the phone.
  // Per-question answer state for an ask with several questions:
  // { itemId: { status, answer, at, detail } }. Unanswered items stay open.
  recordQuestionItemAnswers(id, updates = {}, { now = this.now(), defs = null, total = null } = {}) {
    const question = this._findQuestion(id);
    if (!question || question.status !== "open") return null;
    const at = iso(toMs(now, this.now()));
    const meta = question.meta && typeof question.meta === "object" ? question.meta : {};
    const current = meta.itemAnswers && typeof meta.itemAnswers === "object" ? { ...meta.itemAnswers } : {};
    for (const [itemId, update] of Object.entries(updates ?? {})) {
      if (typeof itemId !== "string" || !itemId || itemId.length > 80 || !update || typeof update !== "object") continue;
      current[itemId] = {
        status: String(update.status ?? "unanswered").slice(0, 20),
        // As typed (line breaks and indentation kept), so a retry sends the
        // same answer.
        answer: typeof update.answer === "string" ? ownerAnswerText(update.answer, 1200) : (current[itemId]?.answer ?? null),
        at,
        detail: typeof update.detail === "string" ? clampText(update.detail, 240) : null,
        ...(typeof update.handoffKey === "string" ? { handoffKey: update.handoffKey.slice(0, 160) } : {}),
        ...(update.background === true ? { background: true } : {}),
        // Confirmed non-deliveries so far: a retry after one is a new attempt.
        attempts: (Number(current[itemId]?.attempts) || 0) + (update.status === "failed" ? 1 : 0)
      };
    }
    // The questions themselves are kept with the ask once answering starts:
    // the agent's full message may later be gone from the excerpts.
    const minDefs = meta.questionItemDefsSource === "review" ? 1 : 2;
    const keepDefs = Array.isArray(meta.questionItemDefs) && meta.questionItemDefs.length >= minDefs
      ? meta.questionItemDefs
      : (Array.isArray(defs) && defs.length >= minDefs ? defs.slice(0, 25) : null);
    const keepTotal = Number.isFinite(meta.questionItemsTotal) ? meta.questionItemsTotal : (Number.isFinite(total) && total > 0 ? total : null);
    question.meta = { ...meta, itemAnswers: current, ...(keepDefs ? { questionItemDefs: keepDefs } : {}), ...(keepTotal ? { questionItemsTotal: keepTotal } : {}) };
    this._save();
    return { ...question };
  }

  // Answers composed for a multi-question ask are never owner precedents.
  markQuestionNoPrecedent(id) {
    const question = this._findQuestion(id);
    if (!question) return null;
    question.noPrecedent = true;
    this._save();
    return { ...question };
  }

  // Persists the full canonical `CompiledDecision` v3 object onto a question
  // without 120-char meta truncation.
  recordCompiledDecision(id, compiledDecision) {
    const question = this._findQuestion(id);
    if (!question) return null;
    question.compiledDecision = compiledDecision ? structuredClone(compiledDecision) : null;
    question.updatedAt = iso(this.now());
    this._save();
    return { ...question };
  }

  markQuestionNotified(id, { outreachId, pushedAt, followupRemindedAt } = {}) {
    const question = this._findQuestion(id);
    if (!question) return null;
    if (outreachId) question.outreachId = outreachId;
    if (pushedAt) question.pushedAt = iso(toMs(pushedAt, this.now()));
    if (followupRemindedAt) question.followupRemindedAt = iso(toMs(followupRemindedAt, this.now()));
    this._save();
    return { ...question };
  }

  // The owning agent was asked to supply the decision context this ask lacks.
  // One request per distinct set of gaps; `sent` says whether it reached the agent.
  markContextRequested(id, { at = this.now(), missing = [], sent = false, reason = null, attempts = 1 } = {}) {
    const question = this._findQuestion(id);
    if (!question) return null;
    question.contextRequest = {
      at: iso(toMs(at, this.now())),
      missing: Array.isArray(missing) ? missing.slice(0, 8).map(String) : [],
      sent: Boolean(sent),
      attempts: Math.max(1, Math.min(10, Number(attempts) || 1)),
      ...(reason ? { reason: clampText(String(reason), 120) } : {})
    };
    this._save();
    return { ...question };
  }

  // The supervisor closed this question itself (a merge settled it) and no
  // copy of it is open. A latest close by the review is left to
  // upsertQuestion, which holds it and keeps its ask time fresh.
  resolvedOnly(dedupeKey) {
    const same = this.state.questions.filter((q) => q.dedupeKey === dedupeKey);
    if (same.some((q) => q.status === "open")) return false;
    const latest = same.filter((q) => q.status === "resolved").sort((a, b) => toMs(b.answeredAt, 0) - toMs(a.answeredAt, 0))[0];
    return Boolean(latest) && !isReviewClosed(latest);
  }

  openQuestions() {
    this._expireQuestions(this.now());
    return this.state.questions
      .filter((q) => q.status === "open")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((q) => ({ ...q }));
  }

  // Activity reporting projects expiry without retiring a question.
  activityQuestions(now = this.now()) {
    return this.state.questions.filter((q) => q.status === "open" && !questionHasExpired(q, now, this.state.downtime, this.limits));
  }

  question(id) {
    this._expireQuestions(this.now());
    const question = this._findQuestion(id);
    return question ? { ...question } : null;
  }

  getThread(threadKey) {
    const key = String(threadKey ?? "").trim();
    if (!key) return null;
    const threads = this.state?.snapshot?.threads;
    const found = Array.isArray(threads) ? (threads.find((t) => t && t.key === key) ?? null) : null;
    const parsedPaseo = parsePaseoThreadKey(key);
    if (!found) {
      if (!parsedPaseo) return null;
      return {
        key,
        kind: "paseo",
        id: parsedPaseo.agentId,
        meta: {
          serverId: parsedPaseo.serverId
        }
      };
    }
    const existingMeta = found.meta && typeof found.meta === "object" ? found.meta : {};
    if (!parsedPaseo) {
      return found.meta === existingMeta ? found : { ...found, meta: existingMeta };
    }
    return {
      ...found,
      kind: found.kind || "paseo",
      id: found.id || parsedPaseo.agentId,
      meta: {
        ...existingMeta,
        ...(existingMeta.serverId ? {} : { serverId: parsedPaseo.serverId })
      }
    };
  }

  // ─── action log ─────────────────────────────────────────────────────────

  recordAction(action = {}) {
    const now = this.now();
    const record = {
      ...action,
      id: action.id ?? makeId("fa"),
      at: action.at ?? iso(now),
      status: action.status ?? "proposed"
    };
    this.state.actions.push(record);
    const max = this.limits.maxActionsKept;
    if (this.state.actions.length > max) this.state.actions.splice(0, this.state.actions.length - max);
    this._journal({ op: "record", ...record });
    this._save();
    return { ...record };
  }

  updateAction(id, patch = {}) {
    const action = this.state.actions.find((a) => a.id === id);
    if (!action) return null;
    const { id: _ignored, ...rest } = patch ?? {};
    const updatedAt = iso(this.now());
    Object.assign(action, rest, { updatedAt });
    this._journal({ op: "update", id, ...rest, updatedAt });
    this._save();
    return { ...action };
  }

  action(id) {
    const action = this.state.actions.find((a) => a.id === id);
    return action ? { ...action } : null;
  }

  actions(limit = 50) {
    return this.state.actions.slice(-Math.max(0, limit)).reverse().map((a) => ({ ...a }));
  }

  actionsForThread(threadKey, limit = 12) {
    const cleanKey = String(threadKey ?? "").trim();
    const max = Math.max(1, Math.min(50, Number(limit) || 12));
    if (!cleanKey) return [];
    const matched = this.state.actions.filter((a) => a?.threadKey === cleanKey);
    if (matched.length < max && this.journalPath) {
      const TAIL_BYTES = 512 * 1024;
      let fd = null;
      try {
        const stat = fs.statSync(this.journalPath);
        if (stat.size > 0) {
          const start = Math.max(0, stat.size - TAIL_BYTES);
          const length = stat.size - start;
          const buf = Buffer.allocUnsafe(length);
          fd = fs.openSync(this.journalPath, "r");
          const bytesRead = fs.readSync(fd, buf, 0, length, start);
          let text = buf.subarray(0, bytesRead).toString("utf8");
          if (start > 0) {
            const firstNl = text.indexOf("\n");
            text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
          }
          for (const line of text.split(/\r?\n/)) {
            if (!line || !line.includes(cleanKey)) continue;
            try {
              const row = JSON.parse(line);
              if (row?.threadKey === cleanKey) matched.push(row);
            } catch { /* skip malformed line */ }
          }
        }
      } catch (error) {
        if (error?.code !== "ENOENT") { /* best-effort tail read */ }
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    }
    const folded = foldActions(matched);
    folded.sort((a, b) => (Date.parse(b.finishedAt ?? b.updatedAt ?? b.at ?? "") || 0) - (Date.parse(a.finishedAt ?? a.updatedAt ?? a.at ?? "") || 0));
    return folded.slice(0, max).map((a) => ({ ...a }));
  }

  actionHistory() {
    let rows = [];
    try {
      rows = fs.readFileSync(this.journalPath, "utf8").split(/\r?\n/).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    return foldActions([...this.state.actions, ...rows]).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  // Keep complete folded records, newest first in priority, in a bounded log.
  rotateActions() {
    try {
      if (fs.statSync(this.journalPath).size <= ACTION_LOG_MAX) return false;
      const folded = this.actionHistory().sort((a, b) => Date.parse(a.updatedAt ?? a.at) - Date.parse(b.updatedAt ?? b.at));
      const tail = [];
      let bytes = 0;
      for (const action of folded.reverse()) {
        const line = JSON.stringify({ op: "record", ...action }) + "\n";
        const size = Buffer.byteLength(line);
        if (bytes + size > ACTION_LOG_MAX * 0.8) break;
        tail.push(line); bytes += size;
      }
      writeTextAtomic(this.journalPath, tail.reverse().join(""));
      return true;
    } catch (error) {
      if (error.code !== "ENOENT") this.lastWriteError = error?.message ?? String(error);
      return false;
    }
  }

  suggestions() { return structuredClone(this.state.suggestions); }

  saveSuggestion(record) {
    const at = this.state.suggestions.findIndex((s) => s.id === record.id);
    if (at < 0) this.state.suggestions.push(structuredClone(record));
    else this.state.suggestions[at] = structuredClone(record);
    this._save();
    return structuredClone(record);
  }

  saveDiagnosis(patch) {
    Object.assign(this.state.diagnosis, patch);
    this._save();
  }

  preferences() {
    return normalizePreferences(this.state.preferences);
  }

  savePreferences(next) {
    this.state.preferences = normalizePreferences(next);
    this._save();
    return this.preferences();
  }

  // ─── infra escalations and outages ──────────────────────────────────────

  recordEscalation(key, at) {
    this.state.escalations[key] = iso(toMs(at, this.now()));
    this._save();
    return this.state.escalations[key];
  }

  lastEscalation(key) {
    return this.state.escalations[key] ?? null;
  }

  setInfraDown(kind, down) {
    const current = this.state.infraDown[kind] ?? null;
    if (down && !current) this.state.infraDown[kind] = iso(this.now());
    else if (!down && current) {
      delete this.state.infraDown[kind];
      this.state.infraUp[kind] = iso(this.now());
    } else return this.infraDown(kind);
    this._save();
    return this.infraDown(kind);
  }

  infraDown(kind) {
    return Boolean(this.state.infraDown[kind]);
  }

  infraDownSince(kind) {
    return this.state.infraDown[kind] ?? null;
  }

  // When the last outage of this kind ended.
  infraUpSince(kind) {
    return this.state.infraUp[kind] ?? null;
  }

  // Threads seen blocked on an outage, so the recovery tick can resume them
  // even after the error rows that flagged them have aged out.
  setInfraBlocked(kind, keys) {
    const list = [...new Set((Array.isArray(keys) ? keys : []).filter((key) => typeof key === "string" && key))].slice(-INFRA_BLOCKED_KEPT);
    const current = this.state.infraBlocked[kind] ?? [];
    if (JSON.stringify(current) === JSON.stringify(list)) return this.infraBlocked(kind);
    if (list.length) this.state.infraBlocked[kind] = list;
    else delete this.state.infraBlocked[kind];
    this._save();
    return this.infraBlocked(kind);
  }

  infraBlocked(kind) {
    const list = this.state.infraBlocked[kind];
    return Array.isArray(list) ? [...list] : [];
  }

  // When each nudge first waited on computer use (thread key -> ISO time),
  // kept across restarts so the paused-nudge alert's clock does not reset.
  uiBlockedSince() {
    return new Map(Object.entries(this.state.uiBlockedSince ?? {}).map(([key, at]) => [key, toMs(at, null)]).filter(([, ms]) => ms !== null));
  }

  setUiBlockedSince(map) {
    const next = Object.fromEntries([...map].slice(0, INFRA_BLOCKED_KEPT).map(([key, ms]) => [key, iso(ms)]));
    if (JSON.stringify(next) === JSON.stringify(this.state.uiBlockedSince ?? {})) return;
    this.state.uiBlockedSince = next;
    this._save();
  }

  // ─── app restarts ───────────────────────────────────────────────────────

  // The chats an app quit or restart stopped (app -> { action, at, threadKeys,
  // due, done }), kept across a daemon restart so each still gets its one
  // resume once the app is back.
  appRestart(app) {
    const record = this.state.appRestarts?.[app];
    return isObject(record) ? structuredClone(record) : null;
  }

  appRestarts() {
    return Object.entries(this.state.appRestarts ?? {}).filter(([, record]) => isObject(record)).map(([app, record]) => ({ app, ...structuredClone(record) }));
  }

  setAppRestart(app, record) {
    this.state.appRestarts ??= {};
    if (record) this.state.appRestarts[app] = { ...record, threadKeys: (record.threadKeys ?? []).slice(0, 50), done: (record.done ?? []).slice(0, 50) };
    else delete this.state.appRestarts[app];
    this._save();
  }

  // When the fleet last restarted an app (ms), so a second answer does not
  // restart it again within minutes, a daemon restart included.
  restartedAt(app) {
    return toMs(this.state.restartedAt?.[app], null);
  }

  markRestarted(app, at = this.now()) {
    this.state.restartedAt ??= {};
    this.state.restartedAt[app] = iso(toMs(at, this.now()));
    this._save();
  }

  // ─── phone pushes (times only; never the endpoint) ──────────────────────

  recordPush(at) {
    const now = this.now();
    this.state.pushes.push(iso(toMs(at, now)));
    this.state.pushes = this.state.pushes.filter((p) => toMs(p, 0) >= now - PUSH_KEEP_MS);
    this._save();
  }

  pushesSince(ms, now = this.now()) {
    const since = toMs(now, this.now()) - ms;
    return this.state.pushes.filter((p) => toMs(p, 0) >= since).length;
  }

  // ─── owner overrides ────────────────────────────────────────────────────

  // A counted send that failed in the background gives its attempt back.
  // sent: that send's entry ({ at, messageHash }), else the newest one. Its
  // words never reached the agent, so it is failed whatever the budget says:
  // a "sent" hash would refuse the next identical nudge as a repeat.
  undoAttempt(key, sent = null) {
    const ledger = this.state.ledger[key];
    if (!ledger) return null;
    const entry = sent
      ? ledger.nudges.findLast((nudge) => nudge.status === "sent" && nudge.at === sent.at && nudge.messageHash === (sent.messageHash ?? null))
      : ledger.nudges.at(-1);
    const failed = entry?.status === "sent";
    if (failed) entry.status = "failed";
    if (!failed && !(ledger.attemptsWithoutProgress > 0)) return null;
    if (ledger.attemptsWithoutProgress > 0) ledger.attemptsWithoutProgress -= 1;
    this._save();
    return structuredClone(ledger);
  }

  // "keep going" on a stuck question gives the thread a fresh nudge budget.
  resetAttempts(key) {
    const ledger = this.state.ledger[key];
    if (!ledger) return null;
    ledger.attemptsWithoutProgress = 0;
    // Lifts the policy's hold on an answered nudge (resolveNudge).
    ledger.keepGoingAt = iso(this.now());
    this._save();
    return structuredClone(ledger);
  }

  // "stop" / "skip" silences a thread until the given time.
  mute(key, until) {
    if (!key) return null;
    this.state.muted[key] = iso(toMs(until, this.now()));
    this._save();
    return this.state.muted[key];
  }

  mutedUntil(key) {
    const until = this.state.muted[key];
    return until && toMs(until, 0) > this.now() ? until : null;
  }

  mutedKeys() {
    return new Set(Object.keys(this.state.muted).filter((key) => this.mutedUntil(key)));
  }

  // ─── owner feedback and self-fix requests ───────────────────────────────

  // Throws on bad input (the caller's words go back to the owner); a disk
  // error is kept in lastWriteError like every other write.
  recordFeedback(input) {
    const record = normalizeFeedback(input, { now: this.now() });
    this.state.feedback.push(record);
    if (this.state.feedback.length > FEEDBACK_KEPT) this.state.feedback.splice(0, this.state.feedback.length - FEEDBACK_KEPT);
    this._save();
    return { ...record };
  }

  // Newest first.
  feedback({ status = null, limit = 50 } = {}) {
    return this.state.feedback.filter((record) => !status || record.status === status)
      .slice(-Math.max(0, limit)).reverse().map((record) => structuredClone(record));
  }

  updateFeedback(id, patch) {
    const record = this.state.feedback.find((item) => item.id === id);
    if (!record) return null;
    Object.assign(record, feedbackPatch(record, patch));
    this._save();
    return structuredClone(record);
  }

  // Feedback cited by a repair moves to fix-queued.
  queueFix(input) {
    const fix = normalizeFixRequest(input, { now: this.now() });
    this.state.fixes.push(fix);
    if (this.state.fixes.length > FIXES_KEPT) this.state.fixes.splice(0, this.state.fixes.length - FIXES_KEPT);
    for (const id of fix.evidence.feedbackIds) {
      const record = this.state.feedback.find((item) => item.id === id);
      if (record && ["new", "triaged"].includes(record.status)) Object.assign(record, { status: "fix-queued", fixId: fix.id });
    }
    this._save();
    return structuredClone(fix);
  }

  importFix(input) {
    if (!input?.id) return this.queueFix(input);
    if (!/^fix_[a-f0-9]{16}$/.test(input.id)) throw new Error("Invalid fix id.");
    const existing = this.fix(input.id);
    if (existing) return existing;
    const fix = normalizeFixRequest(input, { now: this.now() });
    fix.id = input.id;
    this.state.fixes.push(fix);
    this._save();
    return structuredClone(fix);
  }

  updateFix(id, patch) {
    const fix = this.state.fixes.find((item) => item.id === id);
    if (!fix) return null;
    const next = structuredClone(patch);
    delete next.id;
    Object.assign(fix, next, { updatedAt: iso(this.now()) });
    for (const feedbackId of fix.evidence.feedbackIds) {
      const record = this.state.feedback.find((item) => item.id === feedbackId);
      const status = fix.outcome ?? (fix.prUrl ? "pr-open" : null);
      if (record && status && !["merged", "declined"].includes(record.status)) Object.assign(record, { status });
    }
    this._save();
    return structuredClone(fix);
  }

  fixCommands() { return structuredClone(this.state.fixCommands); }

  queueFixCommand(key, command) {
    this.state.fixCommands[key] = structuredClone(command);
    this._save();
  }

  clearFixCommand(key) { delete this.state.fixCommands[key]; this._save(); }

  acquireFixLock(id, area) {
    if (Object.values(this.state.fixLocks).some((owner) => owner !== id)) return false;
    this.state.fixLocks[area] = id;
    this._saveNow();
    return !this.lastWriteError;
  }

  releaseFixLock(id) {
    for (const [area, owner] of Object.entries(this.state.fixLocks)) if (owner === id) delete this.state.fixLocks[area];
    this._save();
  }

  fixes({ state = null } = {}) {
    return this.state.fixes.filter((fix) => !state || fix.state === state).slice().reverse().map((fix) => structuredClone(fix));
  }

  fix(id) {
    const fix = this.state.fixes.find((item) => item.id === id);
    return fix ? structuredClone(fix) : null;
  }

  reviseFix(id, instructions) {
    const fix = this.state.fixes.find((item) => item.id === id);
    if (!fix) return null;
    Object.assign(fix, fixRevision(fix, instructions, { now: this.now() }));
    this._save();
    return structuredClone(fix);
  }

  // "all" stops every fix not already stopped, except open PRs awaiting the owner. Returns the fixes it stopped.
  stopFix(id) {
    const at = iso(this.now());
    const stopped = this.state.fixes.filter((fix) => (id === "all" ? fix.state !== "owner-ask" : fix.id === id) && !["abandoned", "done", "failed"].includes(fix.state));
    for (const fix of stopped) Object.assign(fix, { state: "abandoned", stoppedAt: at, updatedAt: at });
    if (stopped.length) this._save();
    return stopped.map((fix) => structuredClone(fix));
  }

  // Codex session ids of the supervisor's own fixers, so it never nudges them.
  selfSessions() {
    return this.state.selfSessions.map((session) => session.id);
  }

  addSelfSession(id, fixId = null) {
    if (typeof id !== "string" || !id.trim() || this.state.selfSessions.some((session) => session.id === id)) return false;
    this.state.selfSessions.push({ id: id.slice(0, 200), fixId: typeof fixId === "string" ? fixId.slice(0, 80) : null, at: iso(this.now()) });
    if (this.state.selfSessions.length > SELF_SESSIONS_KEPT) this.state.selfSessions.splice(0, this.state.selfSessions.length - SELF_SESSIONS_KEPT);
    this._save();
    return true;
  }

  // The owner's Unmute: the thread is watched and nudged again.
  unmute(key) {
    if (!key || !Object.hasOwn(this.state.muted, key)) return false;
    delete this.state.muted[key];
    this._save();
    return true;
  }

  // thread key -> when its latest closed question closed (answered,
  // dismissed, resolved or expired), for the group its row falls back to.
  closedAtByThread() {
    const out = new Map();
    for (const question of this.state.questions) {
      if (question.status === "open") continue;
      const at = question.answeredAt ?? question.expiredAt ?? null;
      if (!Number.isFinite(toMs(at, NaN))) continue;
      for (const key of [question.threadKey, ...(question.threadKeys ?? [])].filter(Boolean)) {
        if (!out.has(key) || toMs(out.get(key), 0) < toMs(at, 0)) out.set(key, at);
      }
    }
    return out;
  }

  // ─── internals ──────────────────────────────────────────────────────────

  _findQuestion(id) {
    return this.state.questions.find((q) => q.id === id) ?? null;
  }

  // What a closed agent question had considered: the agent message it
  // covered and the PR commit it stood at. Its slot kept that commit when it
  // closed, for as long as the slot is still this question's; the question
  // itself knows only a head it was asked at.
  _consideredBy(question) {
    const record = this.state.consideredAsks?.[askSlot(question.threadKey, question.dedupeKey)];
    return record?.questionId === question.id ? record : { at: consideredAt(question), ...consideredCommit(question, null) };
  }

  // The standing close of an agent question (its slot in consideredAsks)
  // holds the same ask with no time limit: after the closed card has left
  // the history and across a restart. The agent's own question is held
  // under whatever key the scan gives the same agent message (the judge's
  // wording of it, the sweep's card), so it must name that message: nothing
  // else can be told to be the same one. A question of the Supervisor's is
  // held under its own key only: a renewed goal gate, or a hold whose
  // blockers changed, comes under another key and is a new ask.
  // Returns what is remembered of the ask's last close, or null: whether it
  // stands, and whether the ask is owed its one second look although
  // nothing changed (owedSecondLook).
  _rememberedClose(key, fields, seen) {
    if (!AGENT_KINDS.has(fields.kind) || !fields.threadKey || fields.threadKeys) return null;
    const slot = askSlot(fields.threadKey, key);
    if (slot === ownAskSlot(fields.threadKey) && seen.agentMs === null) return null;
    const considered = this.state.consideredAsks?.[slot];
    if (!considered) return null;
    const pr = (Array.isArray(this.state.snapshot?.threads) ? this.state.snapshot.threads : []).find((row) => row?.key === fields.threadKey)?.pr;
    return { considered, stands: consideredStands(considered, { ...seen, pr }), secondLook: !changedSince(considered, seen) && owedSecondLook(considered, { ...seen, pr }) };
  }

  // The closed card a standing close rests on, marked as asked just now so
  // it stays listed for the owner to reopen (reviewClosed) under whatever
  // key the ask comes. A card the history has dropped is put back as its
  // record remembers it, closed: with no clock to bring the ask back, that
  // list is the owner's only way to it. A rule's final close is not listed
  // (reopened, it would close again), so none is put back for it.
  _standsOn(considered, key, fields, origin, now) {
    let card = this._findQuestion(considered.questionId);
    if (!card && considered.outcome !== "resolved") {
      const closedAt = iso(considered.closedAt);
      card = {
        id: considered.questionId ?? makeId("fq"),
        dedupeKey: key,
        ...fields,
        ...((origin.askContext || origin.agentAskedAt || origin.originalMessage) ? origin : {}),
        ...(considered.outcome === "review"
          ? { status: "resolved", resolvedBy: "review", answeredAt: closedAt, reviewReason: considered.reason, resolveReason: clampText(`review: ${considered.reason ?? "no longer needs you"}`, 160) }
          : { status: "expired", answeredAt: null, expiredAt: closedAt }),
        answer: null,
        createdAt: iso(considered.at),
        updatedAt: iso(now),
        lastAskedAt: iso(now),
        outreachId: null,
        pushedAt: null
      };
      considered.questionId = card.id;
      this.state.questions.push(card);
      this._pruneQuestions();
    }
    if (card) card.lastAskedAt = iso(now);
    return card;
  }

  // An owner close, or a review close of the same ask, still holding it back.
  _ownerClosed(key, now, fields = {}, origin = null, incomingHead = null, seen = {}) {
    const incomingAskedAt = toMs(origin?.agentAskedAt, null);
    const incomingIsReady = isReadyOrMergeAsk(fields, key);
    const incomingPrRef = incomingIsReady ? prRefForReadyAsk(fields, key) : "";
    const normIncomingHead = typeof incomingHead === "string" && incomingHead.trim() ? incomingHead.trim() : null;
    let latest = null;
    for (const question of this.state.questions) {
      // A close covers the threads it named: a group that now names others
      // (widened, or members shifted in) is a new question.
      if (!(OWNER_CLOSED.has(question.status) || isReviewClosed(question)) || widens(question, fields)) continue;
      const closedAt = toMs(question.answeredAt, null);
      if (closedAt === null) continue;

      if (incomingIsReady && isReadyOrMergeAsk(question)) {
        const closedPrRef = prRefForReadyAsk(question);
        const samePrRef = Boolean(incomingPrRef && closedPrRef && incomingPrRef === closedPrRef);
        const sameKey = readyKeysEqual(question.dedupeKey, key);
        if (!sameKey && !samePrRef) continue;
        if (samePrRef) {
          const closedHead = typeof question.askedHead === "string" && question.askedHead.trim() ? question.askedHead.trim() : null;
          if (closedHead) {
            // Only re-open a closed ready PR card for a known head SHA if a strictly newer head commit landed.
            if (normIncomingHead && normIncomingHead !== closedHead) continue;
            if (now - closedAt >= READY_PR_HEAD_HOLD_MS) continue;
            if (!latest || heldSinceMs(question) > heldSinceMs(latest)) latest = question;
            continue;
          }
          if (holdEnded(question, now)) continue;
          if (!latest || heldSinceMs(question) > heldSinceMs(latest)) latest = question;
          continue;
        }
        if (holdEnded(question, now)) continue;
        if (isReviewClosed(question) && incomingAskedAt !== null && incomingAskedAt > closedAt) continue;
        if (!latest || heldSinceMs(question) > heldSinceMs(latest)) latest = question;
        continue;
      }

      if (question.dedupeKey !== key) continue;
      if (holdEnded(question, now)) continue;
      // A review-close of an older ask must never silence a newer agent message
      // posted strictly after the review closed the previous question.
      if (isReviewClosed(question) && incomingAskedAt !== null && incomingAskedAt > closedAt) continue;
      // Nor another commit on the PR of an agent question: no clock ends
      // that close, so the commit is what brings the ask back.
      if (isReviewClosed(question) && AGENT_KINDS.has(question.kind) && (newCommitSince(this._consideredBy(question), seen) || this._cameBackSince(question, closedAt))) continue;
      if (!latest || heldSinceMs(question) > heldSinceMs(latest)) latest = question;
    }
    return latest;
  }

  // The latest expiry of this ask, while it still holds the ask back: for a
  // TTL, or for an agent question until its session changes.
  _expiredHold(key, now, fields = {}, seen = {}) {
    let latest = null;
    for (const question of this.state.questions) {
      if (question.dedupeKey !== key || question.status !== "expired" || widens(question, fields)) continue;
      const expiredAt = toMs(question.expiredAt ?? question.updatedAt, null);
      if (expiredAt === null) continue;
      if (AGENT_KINDS.has(question.kind) ? changedSince(this._consideredBy(question), seen) || this._cameBackSince(question, expiredAt) : now - expiredAt >= QUESTION_TTL_MS) continue;
      if (!latest || expiredAt > toMs(latest.expiredAt ?? latest.updatedAt, 0)) latest = question;
    }
    return latest;
  }

  // An open agent ask on the same thread from an older agent message takes
  // this newer ask in place. Its review and wording start over; the owner's
  // reopen (pinned) holds while the ask is still about the same agent
  // message, which the judge words under a key of its own. The same
  // question restated (both ask to merge, or the same words, about the same
  // PR) keeps its push and its expiry; a different one is put to the owner
  // anew, with its own day and push (milan: a new decision 23 h into an old
  // ask would expire an hour later, never pushed, then stay quiet a day).
  _supersedeAgentAsk(key, fields, origin, head, now, contextSnapshot = null, mergeContext = null) {
    if (fields.kind !== "agent-ask" || !fields.threadKey) return null;
    // Renewed goal gates (e.g. after editing doneCriteria) must get a fresh
    // question ID instead of reusing an older/stale gate's ID in place.
    if (String(key).startsWith("goal-gate:") || fields.meta?.goalContractId) return null;
    const askedAt = toMs(origin.agentAskedAt, null);
    if (askedAt === null) return null;
    const older = this.state.questions.find((q) => {
      if (q.status !== "open" || q.kind !== "agent-ask" || q.threadKey !== fields.threadKey) return false;
      if (q.dedupeKey === key) return false;
      if (String(q.dedupeKey ?? "").startsWith("goal-gate:") || q.meta?.goalContractId) return false;
      const olderAt = toMs(q.agentAskedAt ?? q.createdAt, null);
      return olderAt !== null && olderAt <= askedAt;
    });
    if (!older) return null;
    const norm = (text) => String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    // A merge ask about another PR is a new question, whatever its words.
    const samePr = !older.prRef || !fields.prRef || older.prRef === fields.prRef;
    // Titles are generic per topic ("wants a prod step. OK?" for every prod
    // approval), so only the ask itself counts: the same body, or both merge
    // asks about the same PR. The title decides only when neither has a body.
    const body = norm(fields.body);
    const restated = samePr && ((older.mergeAsk && fields.mergeAsk)
      || (body ? norm(older.body) === body : !norm(older.body) && norm(older.title) === norm(fields.title)));
    const mergedSnap = typeof mergeContext === "function"
      ? mergeContext(older.contextSnapshot, contextSnapshot, fields.prRef)
      : (contextSnapshot ?? older.contextSnapshot);
    if (older.agentAskedAt !== origin.agentAskedAt) {
      delete older.originalMessage;
      delete older.originalMessageTruncated;
    }
    Object.assign(older, fields, origin, {
      ...(mergedSnap ? { contextSnapshot: mergedSnap } : {}),
      dedupeKey: key, askedAs: null, pinned: older.pinned === true && toMs(older.agentAskedAt, null) === askedAt,
      // A newer agent message is owed its own second look (owedSecondLook).
      ...(older.secondLook ? { secondLook: toMs(older.agentAskedAt, null) === askedAt } : {}),
      reviewedAt: null, reviewFingerprint: null, reviewReason: null, reviewCategory: null, reviewStreak: 0, reviewBrief: null,
      supersededAt: iso(now), updatedAt: iso(now), lastAskedAt: iso(now), scanAskedAt: iso(now), ...(head ? { askedHead: head } : {}),
      ...(restated ? {} : { liveSince: iso(now), expiresAt: iso(now + QUESTION_TTL_MS), pushedAt: null })
    });
    // A different ask is a new decision: the owner's Later on the old one
    // does not hide it. The same ask restated keeps it.
    if (!restated) {
      delete older.snoozedAt;
      delete older.snoozedUntil;
    }
    // A genuinely different ask doesn't inherit the old one's questions and
    // answers; they stay only when it asks the same numbered questions.
    if (!restated && older.meta && (older.meta.itemAnswers || older.meta.questionItemDefs)) {
      const savedIds = (older.meta.questionItemDefs ?? []).map((d) => d?.itemId).filter((id) => typeof id === "string" && !id.startsWith("main-"));
      const newIds = new Set(questionItemsFor([origin.originalMessage, fields.body, origin?.askContext, contextSnapshot?.agentSummary].filter((t) => typeof t === "string")).map((i) => i.itemId));
      const sameQuestions = savedIds.length >= 2 && savedIds.every((id) => newIds.has(id));
      if (!sameQuestions) {
        const { itemAnswers: _a, questionItemDefs: _d, questionItemsTotal: _t, ...rest } = older.meta;
        older.meta = rest;
        // The old ask's agent summary describes the old ask: it must not
        // rebuild the old questions on the new one.
        if (older.contextSnapshot && older.contextSnapshot.agentSummary && !contextSnapshot?.agentSummary) {
          older.contextSnapshot = { ...older.contextSnapshot, agentSummary: null };
        }
      }
    }
    this._save();
    return { ...older, superseded: true };
  }

  // Judge asks a build before 2026-10-12 saved under the judge's own key
  // (judge:<thread>:<hash>, no askedBy) take the key a scan now gives the
  // same ask (keyFor: policy's agentAskKey, on the agent message it came
  // from) and say the judge asked them. Else an answer kept for typing is
  // dropped as superseded on the first scan: the judge does not read a
  // thread whose answer waits, so nothing asks that key again.
  migrateJudgeAskKeys(keyFor) {
    const openKeys = new Set(this.state.questions.filter((q) => q.status === "open").map((q) => q.dedupeKey));
    let changed = false;
    for (const question of this.state.questions) {
      const key = String(question.dedupeKey ?? "");
      if (question.kind !== "agent-ask" || !question.threadKey || !key.startsWith(`judge:${question.threadKey}:`)) continue;
      if (!question.askedBy) {
        question.askedBy = "judge";
        changed = true;
      }
      if (!Number.isFinite(Date.parse(question.agentAskedAt ?? ""))) continue;
      const next = keyFor(question.threadKey, { at: question.agentAskedAt });
      // Never a second open question under one key.
      if (!next || (question.status === "open" && openKeys.has(next))) continue;
      if (question.status === "open") openKeys.add(next);
      question.dedupeKey = next;
      changed = true;
    }
    if (changed) this._save();
    return changed;
  }

  // An agent ask a build before 2026-10-12 saved under its wording's key
  // (ask:<thread>:<text hash>) is the same ask as one asked now about the
  // same agent message: it takes the new key, whatever its status, so an
  // open one is not asked twice, an answered or dismissed one holds, and an
  // answer kept for typing is not dropped as superseded. Records saved since
  // carry mergeAsk; a structured ask's key (its own id) never changed.
  _adoptLegacyAsk(key, fields, origin) {
    if (fields.kind !== "agent-ask" || !fields.threadKey) return;
    // A reread may refine an unanswered judge ask. Keep its card and update
    // the decision key; an answered card keeps its old key and cannot approve
    // changed details. Also adopts the earlier reply-only judge keys.
    if (fields.askedBy === "judge") {
      const replyKey = key.slice(0, key.lastIndexOf(":"));
      const open = this.state.questions.find((q) => q.status === "open" && q.askedBy === "judge" && q.threadKey === fields.threadKey
        && (q.dedupeKey === replyKey || String(q.dedupeKey ?? "").startsWith(`${replyKey}:`)));
      if (open) { open.dedupeKey = key; this._save(); return; }
      const normalize = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
      const choices = (options) => JSON.stringify((options ?? []).map(normalize).sort());
      const closed = this.state.questions.find((q) => ["answered", "dismissed"].includes(q.status) && q.askedBy === "judge"
        && q.threadKey === fields.threadKey && q.dedupeKey === replyKey
        && normalize(q.body) === normalize(fields.body) && choices(q.options) === choices(fields.options));
      if (closed) { closed.dedupeKey = key; this._save(); return; }
    }
    const askedAt = toMs(origin.agentAskedAt, null);
    if (askedAt === null) return;
    let latest = null;
    for (const question of this.state.questions) {
      if (question.kind !== "agent-ask" || question.threadKey !== fields.threadKey || Object.hasOwn(question, "mergeAsk")) continue;
      if (question.dedupeKey === key || !String(question.dedupeKey ?? "").startsWith(`ask:${fields.threadKey}:`)) continue;
      if (toMs(question.agentAskedAt, null) !== askedAt) continue;
      if (!latest || toMs(question.updatedAt, 0) > toMs(latest.updatedAt, 0)) latest = question;
    }
    if (!latest) return;
    latest.dedupeKey = key;
    this._save();
  }

  _recentlyResolved(key, now) {
    let latest = null;
    for (const question of this.state.questions) {
      // A review close is never a blip.
      if (question.dedupeKey !== key || question.status !== "resolved" || isReviewClosed(question)) continue;
      const closedAt = toMs(question.answeredAt, null);
      if (closedAt === null || now - closedAt >= REOPEN_MS) continue;
      if (!latest || closedAt > toMs(latest.answeredAt, 0)) latest = question;
    }
    return latest;
  }

  hasPriorUnansweredPush(question, now = this.now()) {
    const nowMs = toMs(now, this.now());
    const dKey = actionableDecisionKey(question);
    const mHash = actionableDecisionMaterialHash(question);
    if (!dKey || !mHash) return false;
    for (const q of this.state.questions) {
      if (!q || q.id === question.id) continue;
      if (OWNER_CLOSED.has(q.status) || isReviewClosed(q)) continue;
      if (!q.pushedAt) continue;
      const pushedMs = toMs(q.pushedAt, 0);
      if (!pushedMs || nowMs - pushedMs >= QUESTION_TTL_MS) continue;
      if (actionableDecisionKey(q) === dKey && actionableDecisionMaterialHash(q) === mHash) return true;
    }
    return false;
  }

  // An ask is open (again): a new card after a change, the owner brought
  // it back, its answer never reached the agent, or its close was a blip.
  // What was remembered of its last close no longer stands.
  _reconsider(question) {
    const asks = this.state.consideredAsks;
    if (!asks) return;
    if (asks[question.threadKey]?.questionId === question.id) delete asks[question.threadKey];
    standsNoMore(asks, question);
  }

  // The ask of a closed agent question came back since as another card (a
  // commit landed). However that later card ended, this close is no longer
  // the ask's last: a rule or a mute that closed the later one returns the
  // ask as rules and mutes do. A later card about a newer agent message is
  // not this ask come back: the agent said nothing new about this one.
  _cameBackSince(question, closedAt) {
    const slot = question.threadKey && !question.threadKeys?.length ? askSlot(question.threadKey, question.dedupeKey) : null;
    const about = toMs(question.agentAskedAt, null);
    return this.state.questions.some((q) => q !== question && AGENT_KINDS.has(q.kind) && toMs(q.createdAt, 0) >= closedAt
      && !(about !== null && toMs(q.agentAskedAt, about) > about)
      && (slot ? q.threadKey === question.threadKey && !q.threadKeys?.length && askSlot(q.threadKey, q.dedupeKey) === slot : q.dedupeKey === question.dedupeKey));
  }

  _closeQuestion(id, status, answer, extra = {}) {
    const now = this.now();
    this._expireQuestions(now);
    const question = this._findQuestion(id);
    if (!question || question.status !== "open") return null;
    question.status = status;
    question.answer = answer;
    question.answeredAt = iso(now);
    question.updatedAt = iso(now);
    Object.assign(question, extra);
    if (status === "dismissed") rememberDismissal(this.state.dismissedAgentTurns ??= {}, question);
    rememberConsidered(this.state.consideredAsks ??= {}, question, this.state);
    // The owner closed it: no Later left over, so an answer put back after a
    // failed delivery is shown (and alerted) like any reopened question. A
    // supervisor close keeps it: the same ask reopened on a blip stays snoozed.
    if (OWNER_CLOSED.has(status)) {
      delete question.snoozedAt;
      delete question.snoozedUntil;
    }
    // If the owner explicitly answered or dismissed the decision, clear its surfaced
    // ledger slot so a genuinely new future ask after the owner hold ends can surface;
    // automatic supervisor resolves retain the slot across transient close/reissue churn.
    if (OWNER_CLOSED.has(status) && isObject(this.state.surfacedDecisions)) {
      const dKey = actionableDecisionKey(question);
      if (dKey) {
        delete this.state.surfacedDecisions[dKey];
        delete this.state.checkinVerdicts?.[dKey];
        delete this.state.checkinFailures?.[dKey];
      }
    }
    this._save();
    return { ...question };
  }

  // A question expires a TTL after it was put to the owner, still asked or
  // not: an ask nobody answered in a day leaves the list (see _expiredHold).
  _expireQuestions(now) {
    this._leaveOutSleep(now);
    let changed = false;
    for (const question of this.state.questions) {
      if (question.status !== "open") continue;
      if (!questionHasExpired(question, now, this.state.downtime, this.limits)) continue;
      question.status = "expired";
      question.expiredAt = iso(now);
      question.updatedAt = iso(now);
      rememberConsidered(this.state.consideredAsks ??= {}, question, this.state);
      if (question.outreachId) this.expired.push({ ...question });
      changed = true;
    }
    if (changed) this._save();
    return changed;
  }

  // The service was not running from `from` to `to`: stopped until this
  // start, or its host asleep. The span is kept (downtime) for the day of
  // every agent question that was up then, and each one's shown expiry is
  // moved to match. Written at once, so a reload of the file cannot lose it.
  // With no such question there is nothing to keep.
  _leaveOut(from, to) {
    if (!Number.isFinite(from) || !(to > from)) return;
    const waiting = this.state.questions.filter((q) => q.status === "open" && AGENT_KINDS.has(q.kind) && liveSinceMs(q) < to);
    if (!waiting.length) return;
    const last = this.state.downtime.at(-1);
    this.state.downtime = last && from - last.to <= DOWNTIME_JOIN_MS
      ? [...this.state.downtime.slice(0, -1), { from: Math.min(last.from, from), to: Math.max(last.to, to) }]
      : [...this.state.downtime, { from, to }].slice(-DOWNTIME_SPANS_KEPT);
    for (const question of waiting) question.expiresAt = iso(expiryMs(question, this.state.downtime, this.limits));
    this._save();
  }

  // A host that slept without a restart: the service's last mark of itself
  // running is older than any running process leaves it. The time since is
  // left out like a stop, before any expiry is decided on it.
  _leaveOutSleep(now) {
    if (this.ranAt === null || now - this.ranAt <= RUNNING_MARK_GAP_MS) return;
    const asleepSince = this.ranAt;
    this.ranAt = now;
    this._leaveOut(asleepSince, now);
  }

  // When the state file was last written, on this store's clock. A file
  // written before savedAt was kept (the first start on this build) says
  // nothing, so its modification time stands in: an age on the machine's
  // clock, which is the clock that stamped it.
  _lastWrittenMs() {
    const savedAt = toMs(this.state.savedAt, null);
    if (savedAt !== null) return savedAt;
    try {
      return this.now() - Math.max(0, Date.now() - fs.statSync(this.statePath).mtimeMs);
    } catch {
      return null;
    }
  }

  _pruneQuestions() {
    // Least recently asked first, so a close still holding back an ask stays.
    // An answer still waiting to be typed is the only copy: never pruned.
    // A card whose reply is still queued, or waiting to be put back after it
    // never reached the agent, is kept too: without it there is nothing to
    // reopen and the owner never learns the reply went nowhere.
    const awaited = new Set([
      ...(Array.isArray(this.state.queuedOwnerMessages) ? this.state.queuedOwnerMessages : []),
      ...(Array.isArray(this.state.undeliveredOwnerReplies) ? this.state.undeliveredOwnerReplies : [])
    ].flatMap((item) => questionLinksOf(item).map((link) => link.questionId)));
    // So is a close a considered record stands on, while it is still listed
    // for the owner to reopen (reviewClosed): nothing asks about that
    // session again, so this card is the owner's only way back.
    const since = this.now() - QUESTION_TTL_MS;
    const asks = this.state.consideredAsks;
    const stoodOn = (q) => asks?.[q.threadKey]?.questionId === q.id || (AGENT_KINDS.has(q.kind) && asks?.[askSlot(q.threadKey, q.dedupeKey)]?.questionId === q.id);
    const listed = (q) => reopenable(q) && lastAskMs(q) > since && stoodOn(q);
    const closed = this.state.questions.filter((q) => q.status !== "open" && !q.pendingDelivery && !awaited.has(q.id) && !listed(q)).sort((a, b) => lastAskMs(a) - lastAskMs(b));
    if (closed.length <= CLOSED_QUESTIONS_KEPT) return;
    const drop = new Set(closed.slice(0, closed.length - CLOSED_QUESTIONS_KEPT));
    this.state.questions = this.state.questions.filter((q) => !drop.has(q));
  }

  _load() {
    const base = emptyState();
    let raw = null;
    try {
      ensureDir(this.dir);
      // An unusable file is quarantined by readJsonFile and we start empty.
      raw = readJsonFile(this.statePath, null);
    } catch (error) {
      this.lastWriteError = error?.message ?? String(error);
    }
    if (!isObject(raw)) return base;
    return {
      ...base,
      savedAt: Number.isFinite(toMs(raw.savedAt, null)) ? raw.savedAt : null,
      downtime: restoredDowntime(raw.downtime),
      mode: MODES.includes(raw.mode) ? raw.mode : null,
      snapshot: raw.snapshot ?? null,
      ledger: isObject(raw.ledger) ? raw.ledger : {},
      questions: Array.isArray(raw.questions) ? raw.questions.filter(isObject) : [],
      dismissedAgentTurns: restoredDismissals(raw),
      consideredAsks: restoredConsidered(raw),
      actions: Array.isArray(raw.actions) ? raw.actions.filter(isObject) : [],
      escalations: isObject(raw.escalations) ? raw.escalations : {},
      infraDown: isObject(raw.infraDown) ? raw.infraDown : {},
      infraBlocked: isObject(raw.infraBlocked) ? raw.infraBlocked : {},
      uiBlockedSince: isObject(raw.uiBlockedSince) ? raw.uiBlockedSince : {},
      infraUp: isObject(raw.infraUp) ? raw.infraUp : {},
      pushes: Array.isArray(raw.pushes) ? raw.pushes.filter((p) => typeof p === "string") : [],
      muted: isObject(raw.muted) ? raw.muted : {},
      appRestarts: isObject(raw.appRestarts) ? raw.appRestarts : {},
      restartedAt: isObject(raw.restartedAt) ? raw.restartedAt : {},
      feedback: Array.isArray(raw.feedback) ? raw.feedback.filter(isObject) : [],
      fixCommands: isObject(raw.fixCommands) ? raw.fixCommands : {},
      fixLocks: isObject(raw.fixLocks) ? raw.fixLocks : {},
      fixes: Array.isArray(raw.fixes) ? raw.fixes.filter(isObject) : [],
      suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.filter(isObject) : [],
      diagnosis: isObject(raw.diagnosis) ? raw.diagnosis : {},
      selfSessions: Array.isArray(raw.selfSessions) ? raw.selfSessions.filter((s) => isObject(s) && typeof s.id === "string") : [],
      preferences: normalizePreferences(raw.preferences),
      organization: normalizeOrganization(raw.organization),
      followThroughWatches: Array.isArray(raw.followThroughWatches) ? raw.followThroughWatches.filter((w) => isObject(w) && typeof w.id === "string" && typeof w.threadKey === "string") : [],
      pendingChatNotices: Array.isArray(raw.pendingChatNotices)
        ? raw.pendingChatNotices.filter((n) => isObject(n) && typeof n.id === "string" && typeof n.text === "string").slice(-30)
        : [],
      queuedOwnerMessages: Array.isArray(raw.queuedOwnerMessages)
        ? raw.queuedOwnerMessages.filter((q) => isObject(q) && typeof q.id === "string" && typeof q.threadKey === "string" && typeof q.message === "string").slice(-100)
        : [],
      // Cards whose queued reply expired undelivered, waiting to be put back:
      // the queued message is already gone, so a restart must keep these.
      undeliveredOwnerReplies: Array.isArray(raw.undeliveredOwnerReplies)
        ? raw.undeliveredOwnerReplies.filter((u) => isObject(u) && typeof u.id === "string" && typeof u.questionId === "string").slice(-UNDELIVERED_REPLIES_MAX)
        : [],
      supervisorChatNotices: isObject(raw.supervisorChatNotices) ? raw.supervisorChatNotices : {},
      lastProactiveChatAt: typeof raw.lastProactiveChatAt === "string" && Number.isFinite(Date.parse(raw.lastProactiveChatAt)) ? raw.lastProactiveChatAt : null,
      lastOwnerAckAt: typeof raw.lastOwnerAckAt === "string" && Number.isFinite(Date.parse(raw.lastOwnerAckAt)) ? raw.lastOwnerAckAt : null,
      surfacedDecisions: isObject(raw.surfacedDecisions)
        ? normalizeSurfacedDecisions(raw.surfacedDecisions, this.now())
        : seedSurfacedDecisionsFromExisting(raw.questions, raw.supervisorChatNotices, this.now()),
      checkinVerdicts: normalizeCheckinVerdicts(raw.checkinVerdicts, this.now()),
      checkinFailures: normalizeCheckinFailures(raw.checkinFailures, this.now()),
      stallReviews: normalizeStallReviews(raw.stallReviews, this.now()),
      stallReviewFailures: normalizeStallReviewFailures(raw.stallReviewFailures, this.now()),
      stallReviewRuns: normalizeStallReviewRuns(raw.stallReviewRuns),
      providerFailovers: isObject(raw.providerFailovers) ? raw.providerFailovers : {},
      failoverIntents: isObject(raw.failoverIntents) ? raw.failoverIntents : {},
      failoverHoldRounds: isObject(raw.failoverHoldRounds) ? raw.failoverHoldRounds : {},
      unavailableModelRoutes: isObject(raw.unavailableModelRoutes) ? raw.unavailableModelRoutes : {},
      noticeHolds: normalizeNoticeHolds(raw.noticeHolds),
      continuationBudgets: isObject(raw.continuationBudgets) ? raw.continuationBudgets : {},
      contextRequestLog: isObject(raw.contextRequestLog) ? raw.contextRequestLog : {},
      terminalPrs: isObject(raw.terminalPrs) ? pruneTerminalPrs({ ...raw.terminalPrs }, this.now()) : {},
      sourceHealth: isObject(raw.sourceHealth) ? raw.sourceHealth : {},
      usage: isObject(raw.usage) ? raw.usage : {},
      lastPrReads: isObject(raw.lastPrReads) ? raw.lastPrReads : {},
      createdSessions: normalizeCreatedSessions(raw.createdSessions),
      closeoutChecks: normalizeCloseoutChecks(raw.closeoutChecks),
      sessionTags: normalizeSessionTags(raw.sessionTags)
    };
  }

  // ─── supervisor-created sessions & close-out checks ────────────────────

  markSessionCreated(threadKey, { source = "supervisor", workspace = null, project = null, title = null, at = this.now() } = {}) {
    const key = typeof threadKey === "string" ? threadKey.trim() : "";
    if (!key) return null;
    this.state.createdSessions ??= {};
    const entry = {
      createdAt: iso(toMs(at, this.now())),
      source: clampText(source || "supervisor", 40),
      ...(typeof workspace === "string" && workspace.trim() ? { workspace: clampText(workspace.trim(), 120) } : {}),
      ...(typeof project === "string" && project.trim() ? { project: clampText(project.trim(), 120) } : {}),
      ...(typeof title === "string" && title.trim() ? { title: clampText(redactSecrets(title.trim()), 160) } : {})
    };
    this.state.createdSessions[key] = entry;
    this.state.createdSessions = normalizeCreatedSessions(this.state.createdSessions);
    this._save();
    return { ...this.state.createdSessions[key] };
  }

  createdSessionMeta(threadKey) {
    const key = typeof threadKey === "string" ? threadKey.trim() : "";
    const rec = key ? this.state.createdSessions?.[key] : null;
    return isObject(rec) ? { ...rec } : null;
  }

  isSupervisorCreatedSession(threadKey) {
    return Boolean(this.createdSessionMeta(threadKey));
  }

  createdSessions() {
    return structuredClone(this.state.createdSessions ?? {});
  }

  recordCloseoutRequest(threadKey, { checklist = [], extraChecks = [], at = this.now() } = {}) {
    const key = typeof threadKey === "string" ? threadKey.trim() : "";
    if (!key) return null;
    this.state.closeoutChecks ??= {};
    const cleanChecklist = (Array.isArray(checklist) ? checklist : [])
      .filter((s) => typeof s === "string" && s.trim())
      .slice(0, CLOSEOUT_COMBINED_MAX_ITEMS)
      .map((s) => clampText(redactSecrets(s.trim()), 240));
    const cleanExtra = (Array.isArray(extraChecks) ? extraChecks : [])
      .filter((s) => typeof s === "string" && s.trim())
      .slice(0, 10)
      .map((s) => clampText(redactSecrets(s.trim()), 240));
    this.state.closeoutChecks[key] = {
      requestedAt: iso(toMs(at, this.now())),
      checklist: cleanChecklist,
      extraChecks: cleanExtra,
      status: "awaiting_reply",
      repliedAt: null,
      replySnippet: null,
      verifiedAt: null
    };
    this.state.closeoutChecks = normalizeCloseoutChecks(this.state.closeoutChecks);
    this._save();
    return structuredClone(this.state.closeoutChecks[key]);
  }

  recordCloseoutVerdict(threadKey, { status = "has_remaining_work", repliedAt = null, replySnippet = null, at = this.now() } = {}) {
    const key = typeof threadKey === "string" ? threadKey.trim() : "";
    if (!key) return null;
    this.state.closeoutChecks ??= {};
    const existing = this.state.closeoutChecks[key];
    if (!existing) return null;
    const nextStatus = CLOSEOUT_STATUSES.has(status) ? status : "has_remaining_work";
    const nowIso = iso(toMs(at, this.now()));
    const next = {
      ...existing,
      status: nextStatus,
      repliedAt: repliedAt ? iso(toMs(repliedAt, this.now())) : (existing.repliedAt ?? nowIso),
      replySnippet: typeof replySnippet === "string" && replySnippet.trim()
        ? clampText(redactSecrets(replySnippet.trim()), 400)
        : existing.replySnippet,
      verifiedAt: nextStatus === "ready_to_archive" ? nowIso : null
    };
    this.state.closeoutChecks[key] = next;
    this._save();
    return structuredClone(next);
  }

  closeoutStatus(threadKey) {
    const key = typeof threadKey === "string" ? threadKey.trim() : "";
    const rec = key ? this.state.closeoutChecks?.[key] : null;
    return isObject(rec) ? structuredClone(rec) : null;
  }

  closeoutChecks() {
    return structuredClone(this.state.closeoutChecks ?? {});
  }

  clearCloseout(threadKey) {
    const key = typeof threadKey === "string" ? threadKey.trim() : "";
    if (!key || !this.state.closeoutChecks?.[key]) return false;
    delete this.state.closeoutChecks[key];
    this._save();
    return true;
  }

  organization() {
    const org = normalizeOrganization(this.state.organization);
    return {
      projects: org.projects.map((p) => ({
        ...p,
        matchers: [...(p.matchers ?? [])],
        themes: p.themes.map((t) => ({ ...t })),
        charter: p.charter ? structuredClone(p.charter) : null
      })),
      threadAssignments: Object.fromEntries(
        Object.entries(org.threadAssignments).map(([k, v]) => [k, { ...v }])
      ),
      projectAliases: { ...org.projectAliases },
      reviewedCompletions: { ...org.reviewedCompletions }
    };
  }

  projectAliases() {
    return { ...(this.state.organization?.projectAliases ?? {}) };
  }

  projectAlias(rawName) {
    const slug = slugifyOrgName(rawName);
    if (!slug) return null;
    return this.state.organization?.projectAliases?.[slug] ?? null;
  }

  setProjectAlias(aliasName, canonicalName) {
    const aliasSlug = slugifyOrgName(aliasName);
    if (!aliasSlug || aliasSlug === "general") throw new Error("Pass a valid project alias.");
    this.state.organization = normalizeOrganization(this.state.organization);
    const cleanTarget = clampText(String(canonicalName ?? "").trim().replace(/^#/, ""), 80);
    if (!cleanTarget || slugifyOrgName(cleanTarget) === aliasSlug) {
      delete this.state.organization.projectAliases[aliasSlug];
      this._save();
      return null;
    }
    this.state.organization.projectAliases[aliasSlug] = cleanTarget;
    const keys = Object.keys(this.state.organization.projectAliases);
    if (keys.length > ORG_ALIASES_MAX) {
      delete this.state.organization.projectAliases[keys[0]];
    }
    try {
      this.upsertProject({ name: cleanTarget });
    } catch {
      this._save();
    }
    return { alias: aliasSlug, target: cleanTarget };
  }

  reviewedCompletionAt(threadKey) {
    if (!threadKey) return 0;
    const stamp = this.state.organization?.reviewedCompletions?.[threadKey];
    return stamp ? toMs(stamp, 0) : 0;
  }

  markCompletionReviewed(threadKey, at = this.now()) {
    const key = String(threadKey ?? "").trim();
    if (!key) return null;
    this.state.organization = normalizeOrganization(this.state.organization);
    const stamp = iso(toMs(at, this.now()));
    this.state.organization.reviewedCompletions[key] = stamp;
    const keys = Object.keys(this.state.organization.reviewedCompletions);
    if (keys.length > ORG_REVIEWED_MAX) {
      delete this.state.organization.reviewedCompletions[keys[0]];
    }
    this._save();
    return stamp;
  }

  threadAssignment(threadKey) {
    if (!threadKey) return null;
    const entry = this.state.organization?.threadAssignments?.[threadKey];
    return entry && isObject(entry) ? { ...entry } : null;
  }

  upsertProject({ name, theme = null, pinned = undefined, approvedDone = undefined, priority = undefined, deadlineAt = undefined, goal = undefined, matchers = undefined, charter = undefined, ...charterShorthand } = {}) {
    const cleanName = clampText(String(name ?? "").trim().replace(/^#/, ""), 80);
    const id = slugifyOrgName(cleanName);
    if (!cleanName || !id || id === "general") {
      throw new Error("Project name must be 1-80 characters and cannot be 'general'.");
    }
    this.state.organization = normalizeOrganization(this.state.organization);
    const nowIso = iso(this.now());
    let project = this.state.organization.projects.find((p) => p.id === id);
    if (!project) {
      if (this.state.organization.projects.length >= ORG_PROJECTS_MAX) {
        throw new Error(`Maximum of ${ORG_PROJECTS_MAX} custom projects reached.`);
      }
      project = {
        id,
        name: cleanName,
        themes: [],
        pinned: false,
        approvedDone: false,
        priority: "normal",
        deadlineAt: null,
        goal: null,
        matchers: [],
        charter: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      this.state.organization.projects.push(project);
    } else {
      project.name = cleanName;
      project.updatedAt = nowIso;
    }
    if (typeof pinned === "boolean") project.pinned = pinned;
    if (typeof approvedDone === "boolean") project.approvedDone = approvedDone;
    if (priority !== undefined && priority !== null) {
      project.priority = normalizeProjectPriority(priority, project.priority ?? "normal");
    }
    if (deadlineAt !== undefined) {
      project.deadlineAt = deadlineAt === null || deadlineAt === ""
        ? null
        : (normalizeProjectDeadline(deadlineAt) ?? project.deadlineAt ?? null);
    }
    const goalUpdated = goal !== undefined;
    if (goalUpdated) {
      project.goal = typeof goal === "string" && goal.trim() ? clampText(goal.trim(), 400) : null;
    }
    if (Array.isArray(matchers)) {
      project.matchers = normalizeProjectMatchers(matchers);
    }
    const { hasCharter, charter: charterInput } = extractCharterInput({ charter, ...charterShorthand });
    if (hasCharter) {
      if (charterInput === null) {
        project.charter = null;
      } else {
        const mergedCharterInput = { ...charterInput };
        const explicitObjective = Object.prototype.hasOwnProperty.call(mergedCharterInput, "objective") && mergedCharterInput.objective !== undefined;
        if (goalUpdated && !explicitObjective) {
          mergedCharterInput.objective = project.goal;
        }
        project.charter = normalizeProjectCharter(mergedCharterInput, {
          existing: project.charter ?? null,
          fallbackGoal: project.goal ?? null,
          projectName: project.name,
          nowIso
        });
        if (!goalUpdated) {
          if (explicitObjective) {
            project.goal = project.charter?.objective ?? null;
          } else if (project.charter?.objective && !project.goal) {
            project.goal = project.charter.objective;
          }
        }
      }
    } else if (goalUpdated && project.charter) {
      project.charter = normalizeProjectCharter(
        { objective: project.goal },
        { existing: project.charter, fallbackGoal: project.goal, projectName: project.name, nowIso }
      );
    }
    const cleanTheme = clampText(String(theme ?? "").trim().replace(/^[/#]+/, ""), 80);
    if (cleanTheme) {
      const themeId = slugifyOrgName(cleanTheme);
      if (themeId && themeId !== "general" && themeId !== id) {
        const existingTheme = project.themes.find((t) => t.id === themeId);
        if (existingTheme) {
          existingTheme.name = cleanTheme;
        } else if (project.themes.length < ORG_THEMES_MAX) {
          project.themes.push({ id: themeId, name: cleanTheme });
        }
      }
    }
    this._save();
    return {
      ...project,
      matchers: [...(project.matchers ?? [])],
      themes: project.themes.map((t) => ({ ...t })),
      charter: project.charter ? structuredClone(project.charter) : null
    };
  }

  deleteProject(projectIdOrName) {
    const id = slugifyOrgName(projectIdOrName);
    if (!id) return false;
    this.state.organization = normalizeOrganization(this.state.organization);
    const before = this.state.organization.projects.length;
    this.state.organization.projects = this.state.organization.projects.filter((p) => p.id !== id);
    if (this.state.organization.projects.length === before) return false;
    this._save();
    return true;
  }

  assignThread(threadKey, { project = null, theme = null } = {}) {
    const key = String(threadKey ?? "").trim();
    if (!key) throw new Error("Pass a valid thread key.");
    this.state.organization = normalizeOrganization(this.state.organization);
    const cleanProject = clampText(String(project ?? "").trim().replace(/^#/, ""), 80) || null;
    const cleanTheme = clampText(String(theme ?? "").trim().replace(/^[/#]+/, ""), 80) || null;
    if (!cleanProject && !cleanTheme) {
      delete this.state.organization.threadAssignments[key];
      this._save();
      return null;
    }
    const nowIso = iso(this.now());
    const assignment = { project: cleanProject, theme: cleanTheme, updatedAt: nowIso };
    this.state.organization.threadAssignments[key] = assignment;
    const keys = Object.keys(this.state.organization.threadAssignments);
    if (keys.length > ORG_ASSIGNMENTS_MAX) {
      delete this.state.organization.threadAssignments[keys[0]];
    }
    if (cleanProject && slugifyOrgName(cleanProject) !== "general") {
      try {
        this.upsertProject({ name: cleanProject, theme: cleanTheme });
      } catch {
        this._save();
      }
    } else {
      this._save();
    }
    return { ...assignment };
  }

  openFollowThroughWatches() {
    const list = Array.isArray(this.state.followThroughWatches) ? this.state.followThroughWatches : [];
    return list.filter((w) => w?.status === "watching").map((w) => ({ ...w }));
  }

  upsertFollowThroughWatch(input = {}) {
    const threadKey = String(input.threadKey ?? "").trim();
    if (!threadKey) return null;
    const nowIso = iso(this.now());
    this.state.followThroughWatches = (this.state.followThroughWatches ?? []).map((w) => (
      w?.threadKey === threadKey && w.status === "watching"
        ? { ...w, status: "superseded", resolvedAt: nowIso }
        : w
    ));
    const watch = {
      id: makeId("ftw"),
      status: "watching",
      threadKey,
      title: clampText(redactSecrets(String(input.title ?? threadKey)), 120),
      goalId: input.goalId ? clampText(String(input.goalId), 80) : null,
      directiveSummary: clampText(redactSecrets(String(input.directiveSummary ?? "")), 240),
      source: clampText(String(input.source ?? "owner-message"), 40),
      sentAt: typeof input.sentAt === "string" && Number.isFinite(Date.parse(input.sentAt)) ? input.sentAt : nowIso,
      baselineAgentAt: typeof input.baselineAgentAt === "string" ? input.baselineAgentAt : null,
      baselineActivityAt: typeof input.baselineActivityAt === "string" ? input.baselineActivityAt : null,
      ...(typeof input.originMessageId === "string" && input.originMessageId.trim() ? { originMessageId: input.originMessageId.trim().slice(0, 200) } : {}),
      ...(typeof input.threadRootId === "string" && input.threadRootId.trim() ? { threadRootId: input.threadRootId.trim().slice(0, 200) } : {}),
      ...(typeof input.originTextSnippet === "string" && input.originTextSnippet.trim() ? { originTextSnippet: clampText(redactSecrets(input.originTextSnippet.trim()), 160) } : {}),
      createdAt: nowIso
    };
    this.state.followThroughWatches = [...this.state.followThroughWatches, watch].slice(-60);
    this._save();
    return { ...watch };
  }

  resolveFollowThroughWatch(id, { outcome = "settled", detail = null } = {}) {
    const list = Array.isArray(this.state.followThroughWatches) ? this.state.followThroughWatches : [];
    const match = list.find((w) => w?.id === id);
    if (!match) return null;
    match.status = "resolved";
    match.outcome = clampText(String(outcome), 40);
    match.detail = detail ? clampText(redactSecrets(String(detail)), 300) : null;
    match.resolvedAt = iso(this.now());
    this._save();
    return { ...match };
  }

  pendingChatNotices() {
    return Array.isArray(this.state.pendingChatNotices) ? this.state.pendingChatNotices : [];
  }

  removeConfirmedBriefs(ids) {
    const list = this.pendingChatNotices();
    const keep = list.filter(n => n.kind !== "portfolio_brief" || !ids.includes(n.id));
    if (keep.length === list.length) return;
    this.state.pendingChatNotices = keep;
    this._save();
  }

  enqueuePendingChatNotice(notice) {
    if (!notice || typeof notice.id !== "string" || !notice.id || typeof notice.text !== "string" || !notice.text) {
      return null;
    }
    const list = this.pendingChatNotices();
    if (list.some((n) => n?.id === notice.id)) return list.find((n) => n?.id === notice.id) ?? null;
    const entry = {
      id: notice.id,
      text: notice.text,
      at: typeof notice.at === "string" ? notice.at : iso(this.now()),
      kind: typeof notice.kind === "string" ? notice.kind : "proactive_supervisor",
      dedupeKey: typeof notice.dedupeKey === "string" ? notice.dedupeKey : null,
      threadKey: typeof notice.threadKey === "string" ? notice.threadKey : null,
      outcome: typeof notice.outcome === "string" ? notice.outcome : null,
      goalId: typeof notice.goalId === "string" ? notice.goalId : null,
      replyToMessageId: typeof notice.replyToMessageId === "string" ? notice.replyToMessageId : null,
      threadRootId: typeof notice.threadRootId === "string" ? notice.threadRootId : null,
      replyToText: typeof notice.replyToText === "string" ? notice.replyToText : null,
      proactive: notice.proactive !== false,
      ...(Array.isArray(notice.decisionCards) && notice.decisionCards.length > 0 ? { decisionCards: notice.decisionCards } : {}),
      metadata: isObject(notice.metadata) ? notice.metadata : {}
    };
    this.state.pendingChatNotices = [...list, entry].slice(-30);
    this._save();
    return { ...entry };
  }

  lastSupervisorChatNotice(dedupeKey) {
    if (!dedupeKey) return null;
    const entry = this.state.supervisorChatNotices?.[dedupeKey];
    return entry && isObject(entry) ? { ...entry } : null;
  }

  lastProactiveChatAt() {
    const stamp = this.state.lastProactiveChatAt;
    return typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) ? stamp : null;
  }

  recordProactiveChatAt(at = this.now()) {
    const stamp = iso(toMs(at, this.now()));
    this.state.lastProactiveChatAt = stamp;
    this._save();
    return stamp;
  }

  lastOwnerAckAt() {
    const stamp = this.state.lastOwnerAckAt;
    return typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) ? stamp : null;
  }

  recordOwnerAck(at = this.now()) {
    const nextMs = toMs(at, this.now());
    const prevMs = Date.parse(this.state.lastOwnerAckAt ?? "");
    const stamp = iso(Number.isFinite(prevMs) && prevMs > nextMs ? prevMs : nextMs);
    this.state.lastOwnerAckAt = stamp;
    this._save();
    return stamp;
  }

  resolvedDecisionKeys() {
    const openKeys = new Set();
    const resolvedKeys = new Set();
    for (const q of this.state.questions ?? []) {
      const key = actionableDecisionKey(q);
      if (!key) continue;
      if (q.status === "open") openKeys.add(key);
      else resolvedKeys.add(key);
    }
    for (const key of openKeys) resolvedKeys.delete(key);
    return resolvedKeys;
  }

  enqueueOwnerMessage({ threadKey, message, images = null, files = null, goalId = null, ownerChoice = null, source = "owner-message", idempotencyKey = null, questionId = null, questionAnswer = null, questionItemIds = null, exactThread = false } = {}) {
    // Items of a multi-question ask this message answers: settled to
    // delivered or failed when the queued message is (see settleQuestionItems).
    const itemIds = Array.isArray(questionItemIds) && questionItemIds.length ? questionItemIds.map((i) => String(i).slice(0, 80)).slice(0, 25) : null;
    const cleanKey = String(threadKey ?? "").trim();
    const cleanMsg = String(message ?? "").trim();
    // Preserve full owner directives (ActiveWork follow-ups can reach 6,000+
    // chars with acceptance criteria appended at the end) rather than silently
    // truncating trailing requirements. Reject genuinely oversized payloads.
    if (!cleanKey || !cleanMsg || cleanMsg.length > 24_000) return null;
    const cleanIdempotencyKey = typeof idempotencyKey === "string" && idempotencyKey.trim()
      ? idempotencyKey.trim().slice(0, 160)
      : null;
    const nowMs = this.now();
    const nowIso = iso(nowMs);
    this.state.queuedOwnerMessages = (Array.isArray(this.state.queuedOwnerMessages) ? this.state.queuedOwnerMessages : [])
      .filter((item) => {
        const createdMs = toMs(item?.createdAt, 0);
        const live = createdMs === 0 || nowMs - createdMs < QUESTION_TTL_MS;
        if (!live) this._noteUndeliveredReply(item, "expired");
        return live;
      });
    const normalizedImages = Array.isArray(images) && images.length > 0 ? images.slice(0, 20) : null;
    const imageSig = (imgs) => (Array.isArray(imgs) && imgs.length > 0 ? JSON.stringify(imgs) : "");
    const nextImgSig = imageSig(normalizedImages);
    // Handed-off files travel as references (sha256 + name); the same words
    // with different files are a different message.
    // Never cut a handoff's files: a list longer than a handoff carries (the
    // owner's eight plus a long text's own file) is refused whole.
    if (Array.isArray(files) && files.length > 9) return null;
    const normalizedFiles = Array.isArray(files) && files.length
      ? files.map((f) => ({ id: String(f?.id ?? ""), name: String(f?.name ?? "").slice(0, 160) }))
      : null;
    if (normalizedFiles && normalizedFiles.some((f) => !/^[0-9a-f]{64}$/.test(f.id))) return null;
    const fileSig = (list) => (Array.isArray(list) && list.length ? list.map((f) => `${f.id}:${f.name}`).join("|") : "");
    const nextFileSig = fileSig(normalizedFiles);
    const existing = this.state.queuedOwnerMessages.find(
      (item) => (cleanIdempotencyKey && (item.idempotencyKey === cleanIdempotencyKey || (Array.isArray(item.idempotencyKeys) && item.idempotencyKeys.includes(cleanIdempotencyKey))))
        || (item.threadKey === cleanKey && item.message === cleanMsg && imageSig(item.images) === nextImgSig && fileSig(item.files) === nextFileSig)
    );
    if (existing) {
      // Merged with a send pinned to this exact chat: the merged message is
      // pinned too, so it never follows a failover elsewhere.
      if (exactThread === true && existing.exactThread !== true) {
        existing.exactThread = true;
        this._save();
      }
      // The same words to the same chat from another card: one message, but
      // every card it answers stays linked, so each comes back if it fails.
      if (questionId) {
        const link = { questionId: String(questionId).slice(0, 80), questionAnswer: clampText(questionAnswer ?? cleanMsg, this.limits.bodyMax), ...(itemIds ? { itemIds } : {}) };
        const links = questionLinksOf(existing);
        if (!links.some((l) => l.questionId === link.questionId)) {
          existing.questionLinks = [...links, link].slice(-20);
          existing.questionId ??= link.questionId;
          existing.questionAnswer ??= link.questionAnswer;
          this._save();
        }
      }
      if (cleanIdempotencyKey) {
        const keys = [...new Set([existing.idempotencyKey, ...(Array.isArray(existing.idempotencyKeys) ? existing.idempotencyKeys : []), cleanIdempotencyKey].filter(Boolean))];
        if (!existing.idempotencyKey || !Array.isArray(existing.idempotencyKeys) || existing.idempotencyKeys.length !== keys.length) {
          existing.idempotencyKey ??= cleanIdempotencyKey;
          existing.idempotencyKeys = keys;
          this._save();
        }
      }
      return { ...existing, deduped: true };
    }
    const entry = {
      id: makeId("qmsg"),
      threadKey: cleanKey,
      message: cleanMsg,
      ...(normalizedImages ? { images: normalizedImages } : {}),
      ...(normalizedFiles?.length ? { files: normalizedFiles } : {}),
      ...(goalId ? { goalId: String(goalId).slice(0, 80) } : {}),
      // The owner's card this message answers: if it never reaches the agent,
      // the card is put back instead of staying closed as answered.
      ...(questionId ? (() => {
        const link = { questionId: String(questionId).slice(0, 80), questionAnswer: clampText(questionAnswer ?? cleanMsg, this.limits.bodyMax), ...(itemIds ? { itemIds } : {}) };
        return { questionId: link.questionId, questionAnswer: link.questionAnswer, questionLinks: [link] };
      })() : {}),
      ...(ownerChoice != null ? { ownerChoice: String(ownerChoice).slice(0, 200) } : {}),
      ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey, idempotencyKeys: [cleanIdempotencyKey] } : {}),
      ...(exactThread === true ? { exactThread: true } : {}),
      source: clampText(String(source || "owner-message"), 40),
      createdAt: nowIso,
      attempts: 0,
      lastAttemptAt: null,
      lastDetail: null
    };
    const prevQueue = this.state.queuedOwnerMessages;
    // Reject overflow cleanly instead of silently evicting an already-accepted
    // undelivered directive for another session.
    if (prevQueue.length >= 100) return null;
    this.state.queuedOwnerMessages = [...prevQueue, entry];
    this._saveNow();
    if (this.lastWriteError) {
      this.state.queuedOwnerMessages = prevQueue;
      return null;
    }
    return { ...entry, deduped: false };
  }

  queuedOwnerMessages(threadKey = null) {
    const nowMs = this.now();
    const list = Array.isArray(this.state.queuedOwnerMessages) ? this.state.queuedOwnerMessages : [];
    const active = list.filter((item) => {
      if (!item?.id || !item?.threadKey || !item?.message) return false;
      const createdMs = toMs(item.createdAt, 0);
      if (createdMs > 0 && nowMs - createdMs >= QUESTION_TTL_MS) {
        this._noteUndeliveredReply(item, "expired");
        return false;
      }
      return true;
    });
    if (active.length !== list.length) {
      this.state.queuedOwnerMessages = active;
      this._save();
    }
    const filterKey = threadKey ? String(threadKey).trim() : null;
    return (filterKey ? active.filter((item) => item.threadKey === filterKey) : active).map((item) => ({ ...item }));
  }

  flagQueuedProjectMismatch(id) {
    const item = this.state.queuedOwnerMessages.find(q => q.id === id);
    if (!item || item.projectReviewRequired) return;
    item.projectReviewRequired = true;
    item.lastDetail = "Queued project instructions do not match this destination. Nothing sent.";
    this._save();
  }

  removeQueuedOwnerMessage(id) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return false;
    const list = Array.isArray(this.state.queuedOwnerMessages) ? this.state.queuedOwnerMessages : [];
    const next = list.filter((item) => item?.id !== cleanId);
    if (next.length === list.length) return false;
    this.state.queuedOwnerMessages = next;
    this._save();
    return true;
  }

  noteQueuedOwnerMessageAttempt(id, detail = null, { maxAttempts = 20 } = {}) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return null;
    const list = Array.isArray(this.state.queuedOwnerMessages) ? this.state.queuedOwnerMessages : [];
    const idx = list.findIndex((item) => item?.id === cleanId);
    if (idx < 0) return null;
    const item = list[idx];
    item.attempts = (Number(item.attempts) || 0) + 1;
    item.lastAttemptAt = iso(this.now());
    item.lastDetail = detail ? clampText(redactSecrets(String(detail)), 200) : item.lastDetail;
    let dropped = false;
    if (item.attempts >= maxAttempts) {
      list.splice(idx, 1);
      dropped = true;
    }
    this.state.queuedOwnerMessages = list;
    this._save();
    return { ...item, dropped };
  }

  recordSupervisorChatNotice(dedupeKey, summary = "") {
    const key = String(dedupeKey ?? "").trim().slice(0, 120);
    if (!key) return null;
    this.state.supervisorChatNotices ??= {};
    const entry = {
      at: iso(this.now()),
      summary: clampText(redactSecrets(String(summary ?? "")), 220)
    };
    this.state.supervisorChatNotices[key] = entry;
    const keys = Object.keys(this.state.supervisorChatNotices);
    if (keys.length > 100) {
      delete this.state.supervisorChatNotices[keys[0]];
    }
    this._save();
    return { ...entry };
  }

  surfacedDecisions() {
    const nowMs = this.now();
    this.state.surfacedDecisions = normalizeSurfacedDecisions(this.state.surfacedDecisions, nowMs);
    return structuredClone(this.state.surfacedDecisions);
  }

  // Computes only genuinely new or materially changed actionable decisions relative to
  // the persistent surfacedDecisions ledger, refreshing lastSeenAt on unchanged open
  // items while keeping all open items untouched in Needs You.
  diffSurfacedDecisions(openQuestions = [], { now = this.now() } = {}) {
    const nowMs = toMs(now, this.now());
    const nowIso = iso(nowMs);
    this.state.surfacedDecisions = normalizeSurfacedDecisions(this.state.surfacedDecisions, nowMs);
    const ledger = this.state.surfacedDecisions;

    const deltas = [];
    const seenKeys = new Set();
    let unchangedCount = 0;
    let touchedSeen = false;

    for (const q of Array.isArray(openQuestions) ? openQuestions : []) {
      if (!q || q.status !== "open" || q.kind === "completed") continue;
      const decisionKey = actionableDecisionKey(q);
      const materialHash = actionableDecisionMaterialHash(q);
      if (!decisionKey || !materialHash || seenKeys.has(decisionKey)) continue;
      seenKeys.add(decisionKey);

      const existing = ledger[decisionKey] ?? null;
      if (existing && existing.materialHash === materialHash) {
        unchangedCount += 1;
        if (existing.lastSeenAt !== nowIso || existing.questionId !== q.id) {
          existing.lastSeenAt = nowIso;
          existing.questionId = q.id;
          touchedSeen = true;
        }
        continue;
      }
      deltas.push({
        question: q,
        decisionKey,
        materialHash,
        change: existing ? "updated" : "new",
        previousHash: existing?.materialHash ?? null
      });
    }

    if (touchedSeen) this._save();
    return { deltas, unchangedCount };
  }

  commitSurfacedDecisions(deltas = [], { now = this.now() } = {}) {
    if (!Array.isArray(deltas) || deltas.length === 0) return 0;
    const nowMs = toMs(now, this.now());
    const nowIso = iso(nowMs);
    this.state.surfacedDecisions = normalizeSurfacedDecisions(this.state.surfacedDecisions, nowMs);
    let committed = 0;
    for (const entry of deltas) {
      const decisionKey = entry?.decisionKey ?? actionableDecisionKey(entry?.question ?? entry);
      const materialHash = entry?.materialHash ?? actionableDecisionMaterialHash(entry?.question ?? entry);
      const questionId = entry?.question?.id ?? entry?.questionId ?? null;
      if (!decisionKey || !materialHash) continue;
      this.state.surfacedDecisions[decisionKey] = {
        materialHash,
        surfacedAt: nowIso,
        lastSeenAt: nowIso,
        questionId
      };
      committed += 1;
    }
    const keys = Object.keys(this.state.surfacedDecisions);
    if (keys.length > SURFACED_DECISIONS_MAX) {
      for (const k of keys.slice(0, keys.length - SURFACED_DECISIONS_MAX)) {
        delete this.state.surfacedDecisions[k];
      }
    }
    if (committed > 0) this._save();
    return committed;
  }

  // The check-in's skip record for one decision: verdict, reason, material
  // hash, when. null when there is none. Reading refreshes nothing.
  checkinVerdict(decisionKey) {
    const entry = this.state.checkinVerdicts?.[decisionKey];
    return isObject(entry) ? { ...entry } : null;
  }

  // Records decisions the check-in looked at and did not post. A skip is
  // only a note for the next run: it never changes a question's status, so
  // the Needs You card stays open.
  recordCheckinVerdicts(records = [], { now = this.now() } = {}) {
    const nowMs = toMs(now, this.now());
    const nowIso = iso(nowMs);
    this.state.checkinVerdicts = normalizeCheckinVerdicts(this.state.checkinVerdicts, nowMs);
    let recorded = 0;
    for (const record of Array.isArray(records) ? records : []) {
      if (!record?.decisionKey || typeof record.materialHash !== "string" || !CHECKIN_SKIP_VERDICTS.has(record.verdict)) continue;
      this.state.checkinVerdicts[record.decisionKey] = {
        verdict: record.verdict,
        reason: clampText(redactSecrets(String(record.reason ?? "")), 400),
        materialHash: record.materialHash,
        decidedAt: nowIso,
        lastSeenAt: nowIso,
        by: record.by === "gate" ? "gate" : "agent",
        questionId: typeof record.questionId === "string" ? record.questionId : null
      };
      recorded += 1;
    }
    if (recorded > 0) this._save();
    return recorded;
  }

  // A skipped decision that is still open is still remembered: without this
  // its record would lapse after a day unseen and be judged again as new.
  touchCheckinVerdicts(decisionKeys = [], { now = this.now() } = {}) {
    const nowIso = iso(toMs(now, this.now()));
    let touched = false;
    for (const key of decisionKeys) {
      const entry = this.state.checkinVerdicts?.[key];
      if (!isObject(entry) || entry.lastSeenAt === nowIso) continue;
      entry.lastSeenAt = nowIso;
      touched = true;
    }
    if (touched) this._save();
  }

  clearCheckinVerdicts(decisionKeys = []) {
    let cleared = false;
    for (const key of decisionKeys) {
      if (this.state.checkinVerdicts?.[key]) { delete this.state.checkinVerdicts[key]; cleared = true; }
    }
    if (cleared) this._save();
  }

  // The failed reviews in a row for one decision: how many, for which
  // material hash, when the last one was and why. null when there are none.
  checkinFailure(decisionKey) {
    const entry = this.state.checkinFailures?.[decisionKey];
    return isObject(entry) ? { ...entry } : null;
  }

  // One more failed review of this decision at this material hash; a
  // changed decision starts its count again. Returns the count.
  noteCheckinFailure(decisionKey, materialHash, { now = this.now(), reason = null } = {}) {
    if (!decisionKey || typeof materialHash !== "string") return 0;
    const nowMs = toMs(now, this.now());
    this.state.checkinFailures = normalizeCheckinFailures(this.state.checkinFailures, nowMs);
    const prior = this.state.checkinFailures[decisionKey];
    const count = prior?.materialHash === materialHash ? prior.count + 1 : 1;
    this.state.checkinFailures[decisionKey] = { count, materialHash, lastAt: iso(nowMs), ...(reason ? { reason: clampText(redactSecrets(String(reason)), 240) } : {}) };
    this._save();
    return count;
  }

  clearCheckinFailures(decisionKeys = []) {
    let cleared = false;
    for (const key of decisionKeys) {
      if (this.state.checkinFailures?.[key]) { delete this.state.checkinFailures[key]; cleared = true; }
    }
    if (cleared) this._save();
  }

  // ─── stalled-session reviews (stall-review.js) ─────────────────────────

  // Every stored reading by session key. The live table: read it, do not
  // change it; saveStallReviews replaces it.
  stallReviews() {
    return this.state.stallReviews ?? {};
  }

  // Replaces the table with `reviews` (bounded and checked on the way in)
  // and, with `runs`, the day's turn count and what the last run found.
  saveStallReviews(reviews, runs = null) {
    this.state.stallReviews = normalizeStallReviews(reviews, this.now());
    if (runs) this.state.stallReviewRuns = normalizeStallReviewRuns(runs);
    this._save();
  }

  stallReviewRuns() {
    return { ...normalizeStallReviewRuns(this.state.stallReviewRuns) };
  }

  // The failed reviews in a row for one session: how many, for which
  // evidence hash, when the last one was and why. null when there are none.
  stallReviewFailure(sessionKey) {
    const entry = this.state.stallReviewFailures?.[sessionKey];
    return isObject(entry) ? { ...entry } : null;
  }

  // One more failed review of this session at this evidence hash; changed
  // evidence starts its count again. Returns the count.
  noteStallReviewFailure(sessionKey, materialHash, { now = this.now(), reason = null } = {}) {
    if (!sessionKey || typeof materialHash !== "string") return 0;
    const nowMs = toMs(now, this.now());
    this.state.stallReviewFailures = normalizeStallReviewFailures(this.state.stallReviewFailures, nowMs);
    const prior = this.state.stallReviewFailures[sessionKey];
    const count = prior?.materialHash === materialHash ? prior.count + 1 : 1;
    this.state.stallReviewFailures[sessionKey] = { count, materialHash, lastAt: iso(nowMs), ...(reason ? { reason: clampText(redactSecrets(String(reason)), 240) } : {}) };
    this._save();
    return count;
  }

  clearStallReviewFailures(sessionKeys = []) {
    let cleared = false;
    for (const key of sessionKeys) {
      if (this.state.stallReviewFailures?.[key]) { delete this.state.stallReviewFailures[key]; cleared = true; }
    }
    if (cleared) this._save();
  }

  // Which replacement session took over a failed one, for which failure. A
  // later scan seeing the same failure on the old session must not fail it
  // over again; a different failure (or a resumed session) may.
  recordProviderFailover(oldKey, {
    newKey,
    failureSig,
    fromProvider = null,
    fromModel = null,
    toProvider = null,
    toModel = null,
    errorKind = null
  } = {}) {
    const key = String(oldKey ?? "").trim();
    if (!key || !newKey) return null;
    this.state.providerFailovers ??= {};
    const normStr = (v) => {
      const s = String(v ?? "").trim().toLowerCase();
      return s || null;
    };
    const entry = {
      newKey: String(newKey),
      failureSig: String(failureSig ?? ""),
      at: iso(this.now()),
      ...(normStr(fromProvider) ? { fromProvider: normStr(fromProvider) } : {}),
      ...(normStr(fromModel) ? { fromModel: normStr(fromModel) } : {}),
      ...(normStr(toProvider) ? { toProvider: normStr(toProvider) } : {}),
      ...(normStr(toModel) ? { toModel: normStr(toModel) } : {}),
      ...(normStr(errorKind) ? { errorKind: normStr(errorKind) } : {})
    };
    this.state.providerFailovers[key] = entry;
    const keys = Object.keys(this.state.providerFailovers);
    if (keys.length > 300) delete this.state.providerFailovers[keys[0]];
    this._save();
    return { ...entry };
  }

  // A verified terminal PR outcome (see terminal-prs.js): persisted at once,
  // so a restart, a late poll or a mirrored state cannot undo it.
  recordTerminalPr(ref, outcome) {
    this.state.terminalPrs ??= {};
    const { changed, entry } = foldTerminalOutcome(this.state.terminalPrs, ref, outcome, { now: this.now() });
    if (changed) this._save();
    return entry ? { ...entry } : null;
  }

  terminalPr(ref) {
    const entry = terminalEntry(this.state.terminalPrs, ref);
    return entry ? { ...entry } : null;
  }

  terminalPrs() {
    return structuredClone(this.state.terminalPrs ?? {});
  }

  // Per-source freshness and the usage meter are written by the supervisor
  // (freshness.js, usage-meter.js); the store only keeps them.
  sourceHealthState() {
    this.state.sourceHealth ??= {};
    return this.state.sourceHealth;
  }

  usageState() {
    this.state.usage ??= {};
    return this.state.usage;
  }

  saveSoon() {
    this._save();
  }

  // The last read GitHub answered per PR, compact (only what review
  // fingerprints and the Decisions cache key read), so a restart during a
  // GitHub pause does not read as changed evidence. Saved with the next write.
  lastPrReadsState() {
    return { ...(this.state.lastPrReads ?? {}) };
  }

  setLastPrReads(reads) {
    this.state.lastPrReads = isObject(reads) ? reads : {};
  }

  // When a session was last asked for decision context. An agent that
  // restates its ask creates a new question id; this cap is per session.
  recordThreadContextRequest(threadKey, at = this.now()) {
    const key = String(threadKey ?? "").trim();
    if (!key) return null;
    this.state.contextRequestLog ??= {};
    this.state.contextRequestLog[key] = { at: iso(toMs(at, this.now())) };
    const keys = Object.keys(this.state.contextRequestLog);
    if (keys.length > 500) delete this.state.contextRequestLog[keys[0]];
    this._save();
    return { ...this.state.contextRequestLog[key] };
  }

  lastThreadContextRequest(threadKey) {
    const entry = this.state.contextRequestLog?.[String(threadKey ?? "")];
    return entry && isObject(entry) ? { ...entry } : null;
  }

  providerFailoverFor(oldKey) {
    const entry = this.state.providerFailovers?.[String(oldKey ?? "")];
    return entry && isObject(entry) ? { ...entry } : null;
  }

  // Every session whose work moved, directly or through a chain, to this
  // one. None of them may be adopted as its continuation: that would link
  // A -> B and B -> A with no working session left.
  failoverAncestors(key) {
    const target = String(key ?? "");
    const links = Object.entries(this.state.providerFailovers ?? {});
    const found = new Set();
    const queue = [target];
    while (queue.length) {
      const next = queue.shift();
      for (const [oldKey, entry] of links) {
        if (entry?.newKey === next && !found.has(oldKey) && oldKey !== target) {
          found.add(oldKey);
          queue.push(oldKey);
        }
      }
    }
    return found;
  }

  // Walks the ancestor failover chain leading into `key` so repeated failovers
  // remember every model/provider already tried and enforce a hop cap instead
  // of ping-ponging between two broken models on the same provider.
  failoverChainInfo(key, { windowMs = 6 * 3600_000 } = {}) {
    const target = String(key ?? "");
    const links = Object.entries(this.state.providerFailovers ?? {});
    const nowMs = this.now();
    const ancestors = new Set();
    const triedProviders = new Set();
    const triedModelsByProvider = {};
    const addModel = (prov, model) => {
      const p = String(prov ?? "").trim().toLowerCase();
      const m = String(model ?? "").trim().toLowerCase();
      if (!p || !m) return;
      triedModelsByProvider[p] ??= [];
      if (!triedModelsByProvider[p].includes(m)) triedModelsByProvider[p].push(m);
    };
    let recentHops = 0;
    let sameProviderHops = 0;
    const queue = [target];
    while (queue.length) {
      const next = queue.shift();
      for (const [oldKey, entry] of links) {
        if (entry?.newKey !== next || ancestors.has(oldKey) || oldKey === target) continue;
        ancestors.add(oldKey);
        queue.push(oldKey);
        const atMs = Date.parse(entry.at ?? "");
        const isRecent = !Number.isFinite(windowMs) || windowMs <= 0
          || !Number.isFinite(atMs)
          || (nowMs - atMs) <= windowMs;
        if (isRecent) {
          recentHops += 1;
          const fp = String(entry.fromProvider ?? "").trim().toLowerCase();
          const tp = String(entry.toProvider ?? "").trim().toLowerCase();
          if (fp) triedProviders.add(fp);
          if (tp) triedProviders.add(tp);
          if (fp && tp && fp === tp) sameProviderHops += 1;
          addModel(fp, entry.fromModel);
          addModel(tp, entry.toModel);
        }
      }
    }
    const selfEntry = this.state.providerFailovers?.[target];
    if (selfEntry?.newKey === target) {
      const atMs = Date.parse(selfEntry.at ?? "");
      const isRecent = !Number.isFinite(windowMs) || windowMs <= 0
        || !Number.isFinite(atMs)
        || (nowMs - atMs) <= windowMs;
      if (isRecent) {
        recentHops += 1;
        const fp = String(selfEntry.fromProvider ?? "").trim().toLowerCase();
        const tp = String(selfEntry.toProvider ?? "").trim().toLowerCase();
        if (fp) triedProviders.add(fp);
        if (tp) triedProviders.add(tp);
        if (fp && tp && fp === tp) sameProviderHops += 1;
        addModel(fp, selfEntry.fromModel);
        addModel(tp, selfEntry.toModel);
      }
    }
    return {
      ancestors,
      totalHops: ancestors.size,
      recentHops,
      sameProviderHops,
      triedProviders,
      triedModelsByProvider
    };
  }

  // Host-scoped cache of catalog models observed failing with permanent route
  // errors (e.g. `400 unknown provider for model claude-opus-5-5`). Skipping
  // them during failover prevents spawning new chats onto broken models.
  recordUnavailableModelRoute(serverId, provider, model, { ttlMs = 60 * 60_000, observedAt = null, reason = null } = {}) {
    const sid = String(serverId ?? "").trim();
    const prov = String(provider ?? "").trim().toLowerCase();
    const mod = String(model ?? "").trim().toLowerCase();
    if (!sid || !prov || !mod) return null;
    const nowMs = this.now();
    const effectiveTtl = Math.max(60_000, Number(ttlMs) || 60 * 60_000);
    const parsedObserved = typeof observedAt === "number" ? observedAt : Date.parse(observedAt ?? "");
    const anchorMs = Number.isFinite(parsedObserved) && parsedObserved > 0
      ? Math.min(parsedObserved, nowMs)
      : nowMs;
    const untilMs = anchorMs + effectiveTtl;
    // Never re-blacklist a route from an already-expired historical failure.
    if (untilMs <= nowMs) return null;
    this.state.unavailableModelRoutes ??= {};
    for (const [k, v] of Object.entries(this.state.unavailableModelRoutes)) {
      const existingUntilMs = Date.parse(v?.until ?? "");
      if (!Number.isFinite(existingUntilMs) || existingUntilMs <= nowMs) delete this.state.unavailableModelRoutes[k];
    }
    const routeKey = `${sid}:${prov}/${mod}`;
    const existing = this.state.unavailableModelRoutes[routeKey];
    const existingUntil = Date.parse(existing?.until ?? "");
    if (Number.isFinite(existingUntil) && existingUntil >= untilMs) {
      return { ...existing };
    }
    const entry = {
      serverId: sid,
      provider: prov,
      model: mod,
      at: iso(anchorMs),
      until: iso(untilMs),
      ...(reason ? { reason: clampText(String(reason), 160) } : {})
    };
    this.state.unavailableModelRoutes[routeKey] = entry;
    const keys = Object.keys(this.state.unavailableModelRoutes);
    if (keys.length > 64) delete this.state.unavailableModelRoutes[keys[0]];
    this._save();
    return { ...entry };
  }

  unavailableModelsByProvider(serverId, nowMs = this.now()) {
    const sid = String(serverId ?? "").trim();
    const out = {};
    if (!sid) return out;
    for (const entry of Object.values(this.state.unavailableModelRoutes ?? {})) {
      if (!isObject(entry) || entry.serverId !== sid) continue;
      const untilMs = Date.parse(entry.until ?? "");
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
      const prov = String(entry.provider ?? "").trim().toLowerCase();
      const mod = String(entry.model ?? "").trim().toLowerCase();
      if (!prov || !mod) continue;
      out[prov] ??= [];
      if (!out[prov].includes(mod)) out[prov].push(mod);
    }
    return out;
  }

  // A continuation create that was started for a failed session. Written
  // before Paseo is asked to create it and cleared once the answer is known,
  // so a create whose outcome never came back (a timeout, a crash, a
  // restart mid-call) is "pending" on the next attempt: unconfirmed, never
  // a reason to create another. "owner-approved" is the owner's go-ahead
  // to create one despite an ambiguous lookup.
  failoverIntent(oldKey) {
    const entry = this.state.failoverIntents?.[String(oldKey ?? "")];
    return entry && isObject(entry) ? { ...entry } : null;
  }

  setFailoverIntent(oldKey, { status = "pending", detail = null } = {}) {
    const key = String(oldKey ?? "").trim();
    if (!key || !["pending", "owner-approved"].includes(status)) return null;
    this.state.failoverIntents ??= {};
    const entry = { status, at: iso(this.now()), ...(detail ? { detail: clampText(detail, 200) } : {}) };
    this.state.failoverIntents[key] = entry;
    const keys = Object.keys(this.state.failoverIntents);
    if (keys.length > 300) delete this.state.failoverIntents[keys[0]];
    this._save();
    return { ...entry };
  }

  // Claim the right to provision one continuation across concurrent
  // Supervisor processes. The state file is atomically replaced, but two
  // processes can otherwise both read the same pre-claim state and create
  // two successors. A short per-source lock makes the read/claim/save step
  // one durable operation; a competing caller observes the existing pending
  // intent and must adopt the result instead of creating another session.
  claimFailoverIntent(oldKey, { detail = null, replaceArchived = false, archivedLinkKey = null } = {}) {
    const key = String(oldKey ?? "").trim();
    if (!key) return { claimed: false, status: "invalid" };
    const lockPath = path.join(this.dir, `.failover-${shortHash(key)}.lock`);
    let fd = null;
    try {
      ensureDir(this.dir);
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
      } catch (error) {
        if (error?.code === "EEXIST") {
          // A crashed process can leave only the lock behind. Reclaim locks
          // older than one bounded operation window; a live claimant is
          // observed as pending and remains authoritative.
          try {
            const age = this.now() - fs.statSync(lockPath).mtimeMs;
            if (age > 5 * 60_000) {
              fs.unlinkSync(lockPath);
              fd = fs.openSync(lockPath, "wx", 0o600);
            } else {
              return { claimed: false, status: "pending" };
            }
          } catch (reclaimError) {
            if (reclaimError?.code === "EEXIST") return { claimed: false, status: "pending" };
            throw reclaimError;
          }
        }
        if (fd === null && error?.code !== "EEXIST") throw error;
      }
      // Inside a batch (FleetStore.batch) or a hold (holdWrites) the state in
      // memory holds changes not yet written; the reload below would drop
      // them. Write them first, and if that fails keep them (the batch's or
      // the hold's own write retries) and claim nothing.
      if ((this._batchDepth > 0 || this._holdDepth > 0) && this._batchDirty) {
        this._write();
        if (this.lastWriteError) return { claimed: false, status: "write-failed" };
        this._batchDirty = false;
      }
      // Reload under the lock so this process sees a claim committed by a
      // different Supervisor instance after this store was constructed. Keep
      // the two live state maps in place: freshness/usage writers retain
      // references to them while a claim is being refreshed.
      const previous = this.state;
      const refreshed = this._load();
      const preserveMap = (name) => {
        const live = previous?.[name] && isObject(previous[name]) ? previous[name] : {};
        const next = refreshed?.[name] && isObject(refreshed[name]) ? refreshed[name] : {};
        const merge = (target, source) => {
          for (const [field, value] of Object.entries(source)) {
            if (!(field in target)) {
              target[field] = structuredClone(value);
            } else if (isObject(target[field]) && isObject(value)) {
              merge(target[field], value);
            } else if (typeof target[field] === "number" && typeof value === "number") {
              // Usage counters only move forward. Keep local unflushed calls
              // while also retaining a larger value committed by a peer.
              target[field] = Math.max(target[field], value);
            }
          }
        };
        merge(live, next);
        refreshed[name] = live;
        return live;
      };
      preserveMap("sourceHealth");
      preserveMap("usage");
      this.state = refreshed;
      if (this.providerFailoverFor(key)) {
        let terminalKey = key;
        const visited = new Set([key]);
        while (this.providerFailoverFor(terminalKey)?.newKey) {
          const next = String(this.providerFailoverFor(terminalKey).newKey);
          if (visited.has(next)) break;
          visited.add(next);
          terminalKey = next;
        }
        if (!replaceArchived || !archivedLinkKey || terminalKey !== String(archivedLinkKey)) {
          return { claimed: false, status: "linked" };
        }
        delete this.state.providerFailovers[key];
      }
      const existing = this.failoverIntent(key);
      if (existing && existing.status !== "owner-approved") return { claimed: false, status: existing.status };
      this.state.failoverIntents ??= {};
      this.state.failoverIntents[key] = {
        status: "pending",
        at: iso(this.now()),
        ...(detail ? { detail: clampText(detail, 200) } : {})
      };
      const keys = Object.keys(this.state.failoverIntents);
      if (keys.length > 300) delete this.state.failoverIntents[keys[0]];
      this._saveNow();
      if (this.lastWriteError) return { claimed: false, status: "write-failed" };
      return { claimed: true, status: "pending" };
    } catch (error) {
      this.lastWriteError = error?.message ?? String(error);
      return { claimed: false, status: "write-failed" };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* best effort */ }
        try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
      }
    }
  }

  clearFailoverIntent(oldKey) {
    const key = String(oldKey ?? "");
    if (!this.state.failoverIntents?.[key]) return false;
    delete this.state.failoverIntents[key];
    this._save();
    return true;
  }

  // Sweep stale pending failoverIntents older than maxAgeMs (default 15m) so
  // crashed/timed-out failover claims never permanently wedge a thread.
  sweepStaleFailoverIntents(now = this.now(), maxAgeMs = 15 * 60_000) {
    const intents = this.state.failoverIntents;
    if (!isObject(intents)) return [];
    const swept = [];
    for (const [key, entry] of Object.entries(intents)) {
      if (!entry || entry.status !== "pending") continue;
      const atMs = Date.parse(entry.at ?? "");
      if (!Number.isFinite(atMs) || now - atMs >= maxAgeMs) {
        delete intents[key];
        swept.push(key);
      }
    }
    if (swept.length) this._save();
    return swept;
  }

  // Which "provider failover held" question a source is on. It moves on
  // each time the owner answers one, so a later hold (an approved create
  // that also went unconfirmed, a hold after a mute) asks again instead of
  // being suppressed as the answered one.
  failoverHoldRound(oldKey) {
    return Number(this.state.failoverHoldRounds?.[String(oldKey ?? "")]) || 0;
  }

  // The owner dismissed a notice that waits on no one (a finished notice,
  // a send-failure report, a transient session error): later notices in the
  // same scope (noticeHoldScope) stay out of Needs You for NOTICE_HOLD_MS.
  // Only notices: the scan asks needsOwnerDecision first, so a decision in
  // that scope (an owner blocker, a sign-in) is never held.
  holdNotices(scope, at = this.now()) {
    const key = String(scope ?? "").trim().slice(0, 300);
    if (!key) return null;
    this.state.noticeHolds ??= {};
    delete this.state.noticeHolds[key];
    this.state.noticeHolds[key] = iso(toMs(at, this.now()));
    const keys = Object.keys(this.state.noticeHolds);
    if (keys.length > NOTICE_HOLDS_MAX) delete this.state.noticeHolds[keys[0]];
    this._save();
    return this.state.noticeHolds[key];
  }

  noticeHeld(scope, now = this.now()) {
    const stamp = this.state.noticeHolds?.[String(scope ?? "").trim()];
    const at = stamp ? toMs(stamp, 0) : 0;
    return at > 0 && now - at < NOTICE_HOLD_MS;
  }

  bumpFailoverHoldRound(oldKey) {
    const key = String(oldKey ?? "").trim();
    if (!key) return 0;
    this.state.failoverHoldRounds ??= {};
    const next = (Number(this.state.failoverHoldRounds[key]) || 0) + 1;
    delete this.state.failoverHoldRounds[key];
    this.state.failoverHoldRounds[key] = next;
    const keys = Object.keys(this.state.failoverHoldRounds);
    if (keys.length > 300) delete this.state.failoverHoldRounds[keys[0]];
    this._save();
    return next;
  }

  // How often one automatic message (a goal continuation, a precedent
  // directive: key = thread|playbook-or-goal|messageHash) was sent while the
  // evidence it is about stayed the same. Separate from the nudge ledger's
  // attemptsWithoutProgress, which any other playbook's send resets, and
  // from its 20-entry nudge ring. A new evidenceKey starts a new count.
  continuationBudget(key) {
    const entry = this.state.continuationBudgets?.[String(key ?? "")];
    return entry && isObject(entry) ? structuredClone(entry) : null;
  }

  noteContinuationSent(key, { evidenceKey, evidence = null, threadKey = null } = {}) {
    const cleanKey = String(key ?? "").trim();
    if (!cleanKey || !evidenceKey) return null;
    this.state.continuationBudgets ??= {};
    const prev = this.state.continuationBudgets[cleanKey];
    const same = isObject(prev) && prev.evidenceKey === evidenceKey;
    const nowIso = iso(this.now());
    const entry = {
      threadKey: threadKey ?? prev?.threadKey ?? null,
      evidenceKey: String(evidenceKey),
      ...(isObject(evidence) ? { evidence: structuredClone(evidence) } : (isObject(prev?.evidence) && same ? { evidence: prev.evidence } : {})),
      sends: (same ? Number(prev.sends) || 0 : 0) + 1,
      round: Number(prev?.round) || 0,
      firstAt: same ? prev.firstAt ?? nowIso : nowIso,
      lastAt: nowIso
    };
    // Re-inserted last, so the oldest budgets are the ones pruned.
    delete this.state.continuationBudgets[cleanKey];
    this.state.continuationBudgets[cleanKey] = entry;
    const keys = Object.keys(this.state.continuationBudgets);
    if (keys.length > 500) for (const old of keys.slice(0, keys.length - 500)) delete this.state.continuationBudgets[old];
    this._save();
    return structuredClone(entry);
  }

  // A counted send whose background delivery confirmed it never reached
  // the agent gives its count back (only while the evidence is the same).
  refundContinuationSend(key, evidenceKey) {
    const entry = this.state.continuationBudgets?.[String(key ?? "")];
    if (!isObject(entry) || entry.evidenceKey !== evidenceKey || !(Number(entry.sends) > 0)) return null;
    entry.sends = Number(entry.sends) - 1;
    this._save();
    return structuredClone(entry);
  }

  // The owner's "keep going": every budget of this thread starts again, in a
  // new round (so the next stop asks a new question, not the answered one).
  resetContinuationBudgets(threadKey) {
    const key = String(threadKey ?? "");
    let changed = 0;
    for (const entry of Object.values(this.state.continuationBudgets ?? {})) {
      if (!isObject(entry) || entry.threadKey !== key) continue;
      entry.sends = 0;
      entry.round = (Number(entry.round) || 0) + 1;
      changed += 1;
    }
    if (changed) this._save();
    return changed;
  }

  sessionTags() {
    if (!isObject(this.state.sessionTags)) this.state.sessionTags = {};
    return structuredClone(this.state.sessionTags);
  }

  sessionTagFor(threadKey) {
    const key = String(threadKey ?? "").trim();
    if (!key || !isObject(this.state.sessionTags)) return null;
    const entry = this.state.sessionTags[key];
    return isObject(entry) ? structuredClone(entry) : null;
  }

  setSessionTag(threadKey, tag, { note = null, updatedBy = "owner" } = {}) {
    const key = String(threadKey ?? "").trim();
    if (!key) return null;
    if (!isObject(this.state.sessionTags)) this.state.sessionTags = {};
    const cleanTag = tag === null || tag === undefined || String(tag).trim() === "" || String(tag).trim().toLowerCase() === "clear"
      ? null
      : String(tag).trim().toLowerCase();
    if (!cleanTag) {
      delete this.state.sessionTags[key];
      this._save();
      return { key, tag: null };
    }
    if (!["standing_project", "finite"].includes(cleanTag)) {
      throw new Error(`Invalid session lifecycle tag "${cleanTag}". Use 'standing_project', 'finite', or null to clear.`);
    }
    const entry = {
      key,
      tag: cleanTag,
      note: typeof note === "string" && note.trim() ? clampText(redactSecrets(note.trim()), 200) : null,
      updatedBy: String(updatedBy || "owner").slice(0, 40),
      updatedAt: new Date(this.now()).toISOString()
    };
    this.state.sessionTags[key] = entry;
    const keys = Object.keys(this.state.sessionTags);
    if (keys.length > 1000) {
      for (const old of keys.slice(0, keys.length - 1000)) delete this.state.sessionTags[old];
    }
    this._save();
    return structuredClone(entry);
  }

  _save() {
    this.mutationVersion += 1;
    // Inside batch(): every change stays in memory as usual and the file is
    // written once, when the batch ends.
    if (this._batchDepth > 0) {
      this._batchDirty = true;
      return;
    }
    // While writes are held (holdWrites): once, from the write the first
    // held change queued.
    if (this._holdDepth > 0) {
      this._batchDirty = true;
      this._queueHeldWrite();
      return;
    }
    this._write();
  }

  // For a caller that reads lastWriteError right after to learn whether its
  // change reached the disk (a mode change, a lock, a queued message, a
  // claim): written at once, also inside a batch. What the batch changed
  // before is written with it; if that write fails, the batch's own write
  // at its end tries again (the caller has undone only its own change).
  // claimFailoverIntent reloads state.json under its lock: inside a batch it
  // writes the batch's changes before that reload, so none is lost.
  // Outside a batch it is _save(). While writes are held it is written at
  // once too, with what the hold kept back; a failed write is tried again
  // when the held write runs.
  _saveNow() {
    this.mutationVersion += 1;
    if (!(this._batchDepth > 0) && !(this._holdDepth > 0)) {
      this._save();
      return;
    }
    this._write();
    this._batchDirty = Boolean(this.lastWriteError);
    if (this._batchDirty && !(this._batchDepth > 0)) this._queueHeldWrite();
  }

  // Hold state.json writes while a scan runs. A scan asks, notifies and
  // closes dozens of questions without waiting on anything in between, and
  // each change rewrote the whole 6 MB file. While held, a change updates the
  // state in memory as usual, and its write is queued once (process.nextTick).
  // That write runs when the code running now, and every promise
  // continuation already queued behind it, are done: before any timer, I/O
  // callback or request is handled, but not between awaits of settled
  // promises, so a change can stay in memory for the length of that run.
  // It is also written when the last hold is released, by flushHeldWrites()
  // (FleetSupervisor calls it before a send leaves the process), and at
  // process exit (held-writes.js). Unlike batch(), a hold may span awaits.
  // writeFirst: run before every write of state.json while this hold lasts
  // (FleetSupervisor writes the held outreach file first, the order the
  // per-change writes left them in). Returns release(); calling it again
  // does nothing.
  holdWrites({ writeFirst = null } = {}) {
    this._holdDepth = (this._holdDepth ?? 0) + 1;
    if (typeof writeFirst === "function") (this._holdWriteFirst ??= []).push(writeFirst);
    trackHeldWrites(this);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._holdDepth -= 1;
      if (!(this._holdDepth > 0)) {
        this._writeHeld();
        untrackHeldWrites(this);
      }
      const at = typeof writeFirst === "function" ? (this._holdWriteFirst ?? []).indexOf(writeFirst) : -1;
      if (at >= 0) this._holdWriteFirst.splice(at, 1);
    };
  }

  // Writes what a hold kept back, now (nothing when nothing is pending).
  // exiting (held-writes.js): not into a directory that no longer exists.
  flushHeldWrites({ exiting = false } = {}) {
    if (exiting && !fs.existsSync(this.dir)) return;
    this._writeHeld();
  }

  _queueHeldWrite() {
    if (this._heldWriteQueued) return;
    this._heldWriteQueued = true;
    process.nextTick(() => {
      this._heldWriteQueued = false;
      this._writeHeld();
    });
  }

  _writeHeld() {
    // A batch still open writes when it ends.
    if (this._batchDepth > 0 || !this._batchDirty) return;
    this._batchDirty = false;
    this._write();
  }

  _write() {
    // A hold's writeFirst (holdWrites) goes first; its failure is its own.
    if (this._holdWriteFirst?.length) {
      for (const first of [...this._holdWriteFirst]) {
        try { first(); } catch { /* reported by its store */ }
      }
    }
    // When the state was last written: the next start reads from it how long
    // the service was not running (_lastWrittenMs).
    this.state.savedAt = iso(this.now());
    try {
      writeJsonAtomic(this.statePath, this.state);
      this.lastWriteError = null;
    } catch (error) {
      this.lastWriteError = error?.message ?? String(error);
    }
  }

  // Run fn with state.json writes deferred: every change inside it updates
  // the state in memory, and appends to the actions journal, exactly as
  // usual, and the whole file is written once (the same atomic write) when
  // fn finishes, also when it throws. A scan's decisions pass records one
  // action per thread, and rewriting the whole 6 MB file for each one
  // blocked the process for seconds. Nested batches write once, at the end
  // of the outermost one. A failed write is kept in lastWriteError like any
  // other; fn's own error is the one thrown.
  // fn must be synchronous: an async fn would close the batch at its first
  // await (each later change then rewrites the whole file, as before), so
  // one is refused before it runs, and a plain fn that returns a promise is
  // logged once (store.batch.async_fn).
  // A crash inside fn loses that batch's changes to state.json; the actions
  // it recorded are still in the journal (actionHistory reads both).
  batch(fn) {
    if (fn?.constructor?.name === "AsyncFunction") {
      throw new TypeError("FleetStore.batch needs a synchronous function");
    }
    this._batchDepth = (this._batchDepth ?? 0) + 1;
    try {
      const result = fn();
      if (typeof result?.then === "function" && !this._batchAsyncLogged) {
        this._batchAsyncLogged = true;
        try { console.warn(JSON.stringify({ event: "store.batch.async_fn" })); } catch { /* logging only */ }
      }
      return result;
    } finally {
      this._batchDepth -= 1;
      if (this._batchDepth === 0 && this._batchDirty) {
        // Inside a hold the write joins the held one.
        if (this._holdDepth > 0) {
          this._queueHeldWrite();
        } else {
          this._batchDirty = false;
          this._write();
        }
      }
    }
  }

  _journal(entry) {
    try {
      appendJsonLine(this.journalPath, entry);
      this.rotateActions();
    } catch (error) {
      this.lastWriteError = error?.message ?? String(error);
    }
  }
}
