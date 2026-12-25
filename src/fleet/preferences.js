// Progressive preference learning and safe zero-setup defaults for the fleet
// supervisor. Out of the box, zero setup is required and auto-merging is OFF
// (mergePolicy: "manual_confirm"). As clear behavioral streaks emerge (3+
// consecutive routine deferrals, or 5+ consecutive approvals of a low-risk
// slice with 0 vetoes), lightweight inline preference cards offer to update
// the default—never silently enabling destructive actions.

import { randomUUID } from "node:crypto";
import { clampText, clampTextLines, redactSecrets } from "./contracts.js";
import {
  DEFAULT_PASEO_FAILOVER_OWNER,
  DEFAULT_SWITCH_BACK_DWELL_MINUTES,
  MAX_SWITCH_BACK_DWELL_MINUTES,
  PASEO_FAILOVER_OWNERS,
  defaultPriorityModels,
  defaultProviderPriority,
  migrateClaudeDefault,
  normalizeProviderPriority,
  promoteProvider
} from "./provider-priority.js";

export const MERGE_POLICIES = Object.freeze(["manual_confirm", "queue_when_green", "admin_when_owner_approves", "auto_admin_when_green"]);
export const DEFAULT_NUDGE_MODES = Object.freeze(["none", "propose_only", "resume_owner"]);
export const CADENCE_MODES = Object.freeze(["off", "quiet_until_ready", "balanced", "detailed"]);
export const AGENT_LOCATIONS = Object.freeze(["openagi", "paseo"]);
export const PASEO_PROVIDERS = Object.freeze(["claude", "codex", "antigravity", "auto"]);
export const PASEO_PERMISSION_MODES = Object.freeze(["bypass", "auto", "ask"]);
export const PASEO_EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
// Derived from the default `providerPriority` so there is one place that names
// the default model per provider (see provider-priority.js).
export const DEFAULT_PASEO_MODELS = Object.freeze(defaultPriorityModels());
export const ROUTINE_PASEO_MODELS = Object.freeze({
  claude: DEFAULT_PASEO_MODELS.claude,
  codex: "gpt-6.3-astra",
  antigravity: "gemini-4-neon"
});
const DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY = 6;
const MAX_NUDGES_PER_THREAD_PER_DAY_UPPER = 50;

export const DEFAULT_CLOSEOUT_CHECKS = Object.freeze([
  "All code changes and PRs for this chat are merged (or intentionally closed/discarded) with no unpushed local commits.",
  "All requested tasks, follow-ups, and verification steps in this chat are complete, with nothing remaining.",
  "No active workstreams or downstream sessions still depend on this chat.",
  "Confirm explicitly whether this chat is ready to be archived."
]);
const CLOSEOUT_CHECK_MAX_ITEMS = 10;
const CLOSEOUT_CHECK_MAX_CHARS = 240;
export const CLOSEOUT_COMBINED_MAX_ITEMS = DEFAULT_CLOSEOUT_CHECKS.length + CLOSEOUT_CHECK_MAX_ITEMS * 2;

function normalizeCloseoutCheckList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = clampText(redactSecrets(item.replace(/\s+/g, " ").trim()), CLOSEOUT_CHECK_MAX_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= CLOSEOUT_CHECK_MAX_ITEMS) break;
  }
  return out;
}

export function normalizeSessionCleanup(raw) {
  const base = {
    suggestCleanup: true,
    closeoutChecks: [],
    replaceDefaultChecks: false
  };
  if (!isObject(raw)) return base;
  return {
    suggestCleanup: typeof raw.suggestCleanup === "boolean" ? raw.suggestCleanup : base.suggestCleanup,
    closeoutChecks: normalizeCloseoutCheckList(raw.closeoutChecks),
    replaceDefaultChecks: raw.replaceDefaultChecks === true
  };
}

export function resolveCloseoutChecklist(rawPrefs = null, extraChecks = []) {
  const prefs = normalizePreferences(rawPrefs);
  const cleanup = prefs.sessionCleanup ?? normalizeSessionCleanup(null);
  const custom = normalizeCloseoutCheckList(cleanup.closeoutChecks);
  const extra = normalizeCloseoutCheckList(extraChecks);
  const base = cleanup.replaceDefaultChecks && custom.length > 0
    ? custom
    : [...DEFAULT_CLOSEOUT_CHECKS, ...custom];
  const combined = [];
  const seen = new Set();
  for (const item of [...base, ...extra]) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(item);
    if (combined.length >= CLOSEOUT_COMBINED_MAX_ITEMS) break;
  }
  return combined;
}

export const AUTO_APPROVE_CATEGORY_MODES = Object.freeze(["default", "auto", "ask"]);

// Bounded non-red-line action categories that the owner can configure with
// standing "don't ask me again for X" ("auto") or "always ask before X" ("ask")
// preferences. Hard Red Lines (merge, deploy, external customer sends, spend,
// deleting data, credentials, app restarts, self-fixes, computer use,
// skill/standing-rule edits, and changing preferences or categories themselves)
// are strictly excluded and never auto-approvable, even if named.
export const AUTO_APPROVE_CATEGORIES = Object.freeze({
  session_messaging: {
    id: "session_messaging",
    label: "Routing directives, messaging coding sessions, answering routine agent questions (never permission clicks/prompts), and provider failover",
    tools: Object.freeze([
      "fleet_dispatch_goal",
      "fleet_send_message",
      "fleet_answer_question",
      "fleet_update_session_settings",
      "fleet_switch_provider",
      "fleet_request_closeout",
      "reply_to_coding_agent"
    ])
  },
  session_launch: {
    id: "session_launch",
    label: "Starting new coding sessions in configured project workspaces",
    tools: Object.freeze([
      "fleet_start_session",
      "start_coding_agent"
    ])
  },
  active_work: {
    id: "active_work",
    label: "Tracking and updating non-destructive Active Work goals, project organization, and theme sync",
    tools: Object.freeze([
      "fleet_track_work",
      "fleet_act_active_work",
      "fleet_organize_project",
      "fleet_sync_themes"
    ])
  },
  card_triage: {
    id: "card_triage",
    label: "Non-merge, non-deploy decision card triage (defer, dismiss, fix CI)",
    tools: Object.freeze([
      "fleet_act_card",
      "fleet_batch_cards"
    ])
  }
});

const SAFE_CARD_TRIAGE_OPS = new Set(["defer", "dismiss", "fix_ci"]);
const HARD_RED_LINE_CARD_OPS = new Set(["merge", "merge_and_deploy", "ship", "merge_green", "preference", "veto"]);
const SAFE_ANSWER_QUESTION_KINDS = new Set(["agent-ask", "agent-card"]);
const HARD_RED_LINE_QUESTION_ANSWERS = new Set(["restart", "delete", "clean safe now", "archive", "fix it", "merge", "deploy", "ship"]);
const HARD_RED_LINE_ACTIVE_WORK_OPS = new Set(["propose_archive", "confirm_done", "delete"]);
// Red-line topics judged against the RESOLVED question/card/option text, not
// just the owner's bare answer word ("yes" to "merge #1201?" MUST still gate).
export const RED_LINE_CARD_CONTEXT_RE = /\b(?:merg(?:e|es|ed|ing)|admin\s+merge|deploy(?:s|ed|ing|ment)?|releas(?:e|es|ed|ing)|publish(?:es|ed|ing)?|ship\s+(?:it|this|to\s+prod)|prod(?:uction)?\s+(?:push|cut|release|deploy)|spend(?:ing)?|paid|billing|credits?|purchas(?:e|es|ed|ing)|charge|invoice|subscription|pricing|top[- ]?up|grant\s+(?:mcp\s+|repo\s+|admin\s+)?access|permission(?:s)?|secret|credential|api\s*key|token|delet(?:e|es|ed|ing|ion)|destroy|wipe|drop\s+table|force[- ]push|send\s+(?:an?\s+)?(?:email|imessage|sms|text|message\s+to)|reply\s+to\s+(?:the\s+)?customer|external\s+send|post\s+publicly|submit\s+to\s+(?:the\s+)?(?:app\s+store|marketplace|slack))\b|--admin\b/i;

// Owner-typed answer to a non-red-line agent-ask / agent-card with verified
// resolved card context from prepareApprovalArgs. Fails closed (returns false)
// whenever resolved context is missing, value was defaulted rather than typed,
// or any part of the question/option/answer touches a red-line topic.
export function isSafeResolvedCardAnswer(args) {
  if (!args || typeof args !== "object") return false;
  if (String(args.cardId ?? "").trim().toLowerCase().startsWith("pref:")) return false;
  if (String(args.op ?? "").trim().toLowerCase() !== "answer") return false;
  const resolved = args.__resolvedCard;
  if (!resolved || typeof resolved !== "object") return false;
  if (resolved.hasExplicitValue !== true) return false;
  const answer = typeof args.value === "string" ? args.value.trim() : "";
  if (!answer) return false;
  const kind = typeof resolved.kind === "string" ? resolved.kind.trim().toLowerCase() : "";
  if (!kind || !SAFE_ANSWER_QUESTION_KINDS.has(kind)) return false;
  if (String(resolved.cardKind ?? "").trim().toLowerCase() === "merge_ready") return false;
  if (resolved.mergeAsk === true || resolved.risky === true) return false;
  if (HARD_RED_LINE_QUESTION_ANSWERS.has(answer.toLowerCase())) return false;
  if (RED_LINE_CARD_CONTEXT_RE.test(answer)) return false;
  const contextText = String(resolved.resolvedText ?? "").trim();
  if (!contextText || RED_LINE_CARD_CONTEXT_RE.test(contextText)) return false;
  return true;
}

const HARD_RED_LINE_TOOLS = new Set([
  "fleet_admin_merge",
  "fleet_preferences",
  "fleet_app",
  "fleet_deliver_secret",
  "self_fix_start",
  "self_fix_revise",
  "start_computer_use_session",
  "update_budget",
  "update_skill",
  "create_skill",
  "remember",
  "register_mcp_server",
  "send_email",
  "send_imessage",
  "send_message"
]);

export function isHardRedLineAction(toolName, args = null) {
  if (typeof toolName !== "string" || !toolName) return true;
  if (HARD_RED_LINE_TOOLS.has(toolName)) return true;
  if (toolName === "fleet_answer_question" && args && typeof args === "object") {
    if (args.mergeAsk === true || args.risky === true) return true;
    const answer = String(args.answer ?? "").trim().toLowerCase();
    if (HARD_RED_LINE_QUESTION_ANSWERS.has(answer)) return true;
    const resolvedQText = String(args.__resolvedQuestion?.resolvedText ?? args.questionText ?? args.title ?? "").trim();
    if (resolvedQText && RED_LINE_CARD_CONTEXT_RE.test(resolvedQText) && AFFIRMATIVE_ANSWERS.has(answer)) return true;
    if (Object.hasOwn(args, "questionKind")) {
      const kind = typeof args.questionKind === "string" ? args.questionKind.trim().toLowerCase() : "";
      if (!kind || !SAFE_ANSWER_QUESTION_KINDS.has(kind)) return true;
    }
    return false;
  }
  if (toolName === "fleet_organize_project") {
    return String(args?.action ?? "").trim().toLowerCase() === "delete_project";
  }
  if (toolName === "fleet_archive_session") {
    const action = String(args?.action ?? "archive").trim().toLowerCase();
    if (action === "unarchive") return false;
    return args?.force === true || args?.requireCloseout === false;
  }
  if (toolName === "fleet_update_session_settings") {
    return Boolean(args?.permissions);
  }
  if (toolName === "fleet_act_active_work") {
    return HARD_RED_LINE_ACTIVE_WORK_OPS.has(String(args?.op ?? "").trim().toLowerCase());
  }
  if (toolName === "fleet_act_card" || toolName === "fleet_batch_cards") {
    const isPrefCard = (item) => String(item?.cardId ?? "").trim().toLowerCase().startsWith("pref:");
    if (isPrefCard(args)) return true;
    if (toolName === "fleet_act_card" && isSafeResolvedCardAnswer(args)) return false;
    const op = String(args?.op ?? "").trim().toLowerCase();
    if (!op || HARD_RED_LINE_CARD_OPS.has(op) || !SAFE_CARD_TRIAGE_OPS.has(op)) return true;
    if (Array.isArray(args?.pinnedTargets)) {
      return args.pinnedTargets.some((t) => {
        if (isPrefCard(t)) return true;
        const targetOp = String(t?.op ?? "").trim().toLowerCase();
        return !targetOp || HARD_RED_LINE_CARD_OPS.has(targetOp) || !SAFE_CARD_TRIAGE_OPS.has(targetOp);
      });
    }
    return false;
  }
  return false;
}

const TOOL_TO_AUTO_APPROVE_CATEGORY = Object.freeze(
  Object.fromEntries(
    Object.values(AUTO_APPROVE_CATEGORIES).flatMap((spec) => spec.tools.map((toolName) => [toolName, spec.id]))
  )
);

export function autoApproveCategoryForTool(toolName, args = null) {
  if (typeof toolName !== "string" || !toolName) return null;
  if (isHardRedLineAction(toolName, args)) return null;
  if (toolName === "fleet_act_card" && isSafeResolvedCardAnswer(args)) {
    return "session_messaging";
  }
  if (toolName === "fleet_dispatch_goal") {
    const pinnedAction = String(args?.pinnedAction ?? "").trim().toLowerCase();
    const mode = String(args?.mode ?? "").trim().toLowerCase();
    if (pinnedAction === "start_new" || (!pinnedAction && mode === "force_new")) {
      return "session_launch";
    }
    return "session_messaging";
  }
  return Object.hasOwn(TOOL_TO_AUTO_APPROVE_CATEGORY, toolName)
    ? TOOL_TO_AUTO_APPROVE_CATEGORY[toolName]
    : null;
}

function normalizeCategoryMode(value) {
  if (value === true) return "auto";
  if (value === false) return "ask";
  if (value === null) return "default";
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (AUTO_APPROVE_CATEGORY_MODES.includes(clean)) return clean;
  }
  return null;
}

export const SAFE_SLICES = Object.freeze({
  in_scope_test_fix: {
    id: "in_scope_test_fix",
    label: "In-scope test & lint fixes",
    pattern: /\b(?:unit tests?|failing tests?|test suite|lint(?:ing)?|typecheck|tsc|vitest|jest|eslint|npm test|swift test|ci fail(?:ure|ing|ed)?|checks? fail(?:ing|ed)?|build fail(?:ure|ing|ed)?|fix (?:the )?(?:failing )?(?:ci|checks?|tests?|build)|re-?run (?:the )?(?:failing )?(?:ci|checks?|tests?))\b/i
  },
  pr_review_followup: {
    id: "pr_review_followup",
    label: "PR review comment follow-ups",
    pattern: /\b(?:review comments?|review threads?|unresolved threads?|pr feedback|codex (?:findings?|comments?|review)|address (?:the )?(?:nit|feedback|review)|resolve (?:the )?threads?|reviewer asked)\b/i
  },
  lockfile_rebase: {
    id: "lockfile_rebase",
    label: "Branch rebases & lockfile sync",
    pattern: /\b(?:rebase (?:on|onto) (?:main|master)|branch behind (?:base|main)|out of date with (?:base|main)|sync (?:branch )?with (?:origin\/)?(?:main|master)|package-lock|pnpm-lock|Cargo\.lock|regenerate lockfile)\b/i
  }
});

const RISKY_SLICE_EXCLUSION = /\b(?:prod(?:uction)?|releas(?:e|es|ed|ing)|deploy(?:s|ed|ing|ment)?|delet(?:e|es|ed|ing|ion)|destroy|wipe|drop table|migration|schema|merg(?:e|es|ed|ing)|force[- ]push|rewrite (?:git )?history|billing|secret|credential|auth(?:entication|orization)? token)\b|--admin\b/i;

// Spend and access asks are never a routine slice. On 2026-12-16 "should I
// run the typecheck and tests through the hosted test service? This needs
// access for this branch from you" matched the test slice, because no word
// above names a cost or an access grant.
const SPEND_OR_ACCESS_EXCLUSION = /\b(?:paid|pay(?:ing|ment)?|spend(?:ing)?|costs?|credits?|purchas(?:e|es|ed|ing)|subscription|pricing|budget|invoice|top[- ]?up|upgrade (?:the |your )?plan|metered|quota)\b|\$\s?\d|\b(?:grant|give|request|get|needs?|requires?|without|lack(?:s|ing)?)\b[^.?!\n]{0,40}\baccess\b|\baccess\b[^.?!\n]{0,40}\bfrom you\b|\b(?:hosted|cloud|remote|external|third[- ]party|docker-capable)\s+(?:ci\s+)?(?:runners?|test (?:service|box)|machines?)\b|\brunner access\b/i;

export const AFFIRMATIVE_ANSWERS = new Set([
  "yes", "approve", "approved", "allow", "allow once", "continue", "keep going", "proceed", "retry", "run", "ok", "okay"
]);

export const DEFERRAL_ANSWERS = new Set([
  "dismiss", "later", "skip", "wait", "not now", "hold", "defer"
]);

const PROMPT_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const DISMISSAL_PROMPT_STREAK = 3;
const SLICE_GRADUATION_STREAK = 3;
const ADMIN_MERGE_REMEMBER_STREAK = 2;
const ADMIN_MERGE_AUTO_STREAK = 3;
const AUTONOMOUS_LOG_MAX = 50;
const ADMIN_MERGE_SEEN_MAX = 64;
const AUTO_ADMIN_MERGE_SLICE = "auto_admin_when_green";
const isAutonomousSliceKey = (value) => Object.hasOwn(SAFE_SLICES, value) || value === AUTO_ADMIN_MERGE_SLICE;

const ADMIN_MERGE_ANSWER_RE = /\b(?:admin[- ]?merge|waive\s+(?:the\s+)?(?:required\s+)?review|approve\s+admin\s+merge|merge\s+with\s+admin)\b/i;
const ADMIN_MERGE_VETO_RE = /\b(?:hold\s+merge|wait\s+for\s+(?:human\s+)?review|keep\s+(?:human\s+)?review|(?:do\s+not|don['’]?t|never|no|stop|avoid|skip|refuse\s+to|cannot|can['’]?t)\s+(?:auto[- ]?)?(?:admin[- ]?merge|waive\s+(?:the\s+)?(?:required\s+)?review|approve\s+admin\s+merge|merge\s+with\s+admin|bypass\s+(?:the\s+)?(?:required\s+)?review))\b/i;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function iso(ms) {
  return new Date(typeof ms === "number" ? ms : Date.now()).toISOString();
}

export function parseAutoSlicesEnv(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim().toLowerCase();
  if (!text) return null;
  const keys = Object.keys(SAFE_SLICES);
  if (["all", "auto", "true", "1", "yes", "on"].includes(text)) {
    return Object.fromEntries(keys.map((key) => [key, "auto"]));
  }
  if (["none", "ask", "false", "0", "no", "off"].includes(text)) {
    return Object.fromEntries(keys.map((key) => [key, "ask"]));
  }
  const tokens = text.split(/[,\s]+/).map((token) => token.trim()).filter(Boolean);
  const matched = tokens.filter((token) => Object.hasOwn(SAFE_SLICES, token));
  if (matched.length === 0) return null;
  const enabled = new Set(matched);
  return Object.fromEntries(keys.map((key) => [key, enabled.has(key) ? "auto" : "ask"]));
}

// Who words a Supervisor check-in: "agent" (a read-only Supervisor turn
// reads the evidence and writes each item) or "template" (code fills the
// four-part form, as before).
export const CHECKIN_COMPOSERS = Object.freeze(["agent", "template"]);

// The composer in force. OPENAGI_SUPERVISOR_CHECKIN_COMPOSER, when set to a
// valid value, holds whatever is stored: it is the operator's switch, and
// the stored preference (which the first save fills with the default) must
// not be able to mask it. Read here, never saved, so removing the variable
// returns to the owner's own choice.
export function effectiveCheckinComposer(preferences, env = process.env) {
  return checkinComposerInForce(preferences, { env }).composer;
}

// The composer in force and what decided it:
//   "environment"      the operator's variable holds it;
//   "worker-only-node" this computer is paired worker-only, so its check-ins
//                      stay in its own Supervisor chat and never reach the
//                      owner's chat on the main: it uses the fixed form and
//                      runs no review turn for a check-in nobody is shown.
//                      Only the variable set to "agent" changes that;
//   "owner-setting"    the stored preference.
export const CHECKIN_COMPOSER_REASONS = Object.freeze({
  "owner-setting": "The owner's saved setting.",
  environment: "OPENAGI_SUPERVISOR_CHECKIN_COMPOSER is set on the computer that runs check-ins and holds until it is removed.",
  "worker-only-node": "The computer that runs check-ins is paired worker-only: its check-ins stay in its own Supervisor chat and never reach the owner's chat on the main, so it uses the fixed form and runs no review turn. Only OPENAGI_SUPERVISOR_CHECKIN_COMPOSER=agent on that computer changes this."
});

export function checkinComposerInForce(preferences, { env = process.env, workerOnlyNode = false } = {}) {
  const forced = String(env?.OPENAGI_SUPERVISOR_CHECKIN_COMPOSER ?? "").trim().toLowerCase();
  if (CHECKIN_COMPOSERS.includes(forced)) return { composer: forced, reason: "environment" };
  if (workerOnlyNode) return { composer: "template", reason: "worker-only-node" };
  return { composer: preferences?.checkinComposer === "template" ? "template" : "agent", reason: "owner-setting" };
}

// Whether a model reads the evidence of sessions that have stopped moving
// (stall-review.js): "agent" (a read-only Supervisor turn, on the
// "Supervisor stalled-session review" schedule) or "off".
export const STALL_REVIEW_MODES = Object.freeze(["agent", "off"]);

// The mode in force and what decided it. OPENAGI_SUPERVISOR_STALL_REVIEW set
// to an off value is the operator's switch: read here, never saved, so
// removing the variable returns to the owner's own choice. The variable
// cannot turn the review on over the owner's "off".
export function stallReviewInForce(preferences, { env = process.env } = {}) {
  const forced = String(env?.OPENAGI_SUPERVISOR_STALL_REVIEW ?? "").trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(forced)) return { mode: "off", reason: "environment" };
  return { mode: preferences?.stallReview === "off" ? "off" : "agent", reason: "owner-setting" };
}

export function defaultPreferences(env = process.env) {
  const rawAuto = String(env?.OPENAGI_SUPERVISOR_AUTO_APPROVE ?? "").trim().toLowerCase();
  const autoApprove = !["0", "false", "no", "off", "ask"].includes(rawAuto);
  const rawCadence = String(env?.OPENAGI_SUPERVISOR_CADENCE ?? "").trim().toLowerCase();
  const cadence = CADENCE_MODES.includes(rawCadence) ? rawCadence : "balanced";
  const rawNudges = String(env?.OPENAGI_SUPERVISOR_NUDGES ?? "").trim().toLowerCase();
  const defaultPermittedNudges = DEFAULT_NUDGE_MODES.includes(rawNudges) ? rawNudges : "resume_owner";
  const autoSlices = parseAutoSlicesEnv(env?.OPENAGI_SUPERVISOR_AUTO_SLICES)
    ?? Object.fromEntries(Object.keys(SAFE_SLICES).map((key) => [key, "auto"]));
  const rawAgentLocation = String(env?.OPENAGI_DEFAULT_AGENT_LOCATION ?? "").trim().toLowerCase();
  const defaultAgentLocation = AGENT_LOCATIONS.includes(rawAgentLocation) ? rawAgentLocation : "openagi";
  const rawSmartRouting = String(env?.OPENAGI_SMART_MODEL_ROUTING ?? "").trim().toLowerCase();
  const smartModelRouting = !["0", "false", "no", "off"].includes(rawSmartRouting);
  const rawWordOfModel = String(env?.OPENAGI_WORD_OF_MODEL ?? "").trim().toLowerCase();
  const wordOfModelEnabled = !["0", "false", "no", "off"].includes(rawWordOfModel);
  const rawMaxNudges = env?.OPENAGI_MAX_NUDGES_PER_THREAD_PER_DAY;
  const parsedMaxNudges = rawMaxNudges !== undefined && rawMaxNudges !== null && String(rawMaxNudges).trim() !== ""
    ? Number(rawMaxNudges)
    : NaN;
  const maxNudgesPerThreadPerDay = Number.isFinite(parsedMaxNudges) && parsedMaxNudges >= 1
    ? Math.max(1, Math.min(MAX_NUDGES_PER_THREAD_PER_DAY_UPPER, Math.round(parsedMaxNudges)))
    : DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY;
  return {
    autoApprove,
    autoApproveCategories: Object.fromEntries(Object.keys(AUTO_APPROVE_CATEGORIES).map((key) => [key, "default"])),
    mergePolicy: "manual_confirm",
    allowAdminMergeOnOwnerApproval: false,
    defaultPermittedNudges,
    followupReminderHours: null,
    cadence,
    checkinCooldownMinutes: null,
    checkinFormat: null,
    checkinComposer: "agent",
    stallReview: "agent",
    defaultAgentLocation,
    defaultAgentHost: null,
    defaultProvider: "claude",
    defaultPermissionMode: "bypass",
    defaultEffort: "high",
    defaultModels: { ...DEFAULT_PASEO_MODELS },
    providerPriority: defaultProviderPriority(),
    paseoFailoverOwner: DEFAULT_PASEO_FAILOVER_OWNER,
    providerSwitchBackDwellMinutes: DEFAULT_SWITCH_BACK_DWELL_MINUTES,
    smartModelRouting,
    wordOfModelEnabled,
    maxNudgesPerThreadPerDay,
    sessionCleanup: normalizeSessionCleanup(null),
    autoSlices,
    streaks: {
      dismissals: 0,
      slices: Object.fromEntries(Object.keys(SAFE_SLICES).map((key) => [key, { approvals: 0, vetoes: 0 }])),
      adminMergeReviewWaiver: { approvals: 0, vetoes: 0, seenKeys: [] }
    },
    dismissedPrompts: {},
    ciMergeWatchPrompt: null,
    autonomousActions: []
  };
}

export function normalizePreferences(raw) {
  const base = defaultPreferences();
  if (!isObject(raw)) return base;
  const autoApprove = typeof raw.autoApprove === "boolean" ? raw.autoApprove : base.autoApprove;
  const autoApproveCategories = { ...base.autoApproveCategories };
  if (isObject(raw.autoApproveCategories)) {
    for (const key of Object.keys(AUTO_APPROVE_CATEGORIES)) {
      const normalizedMode = normalizeCategoryMode(raw.autoApproveCategories[key]);
      if (normalizedMode) autoApproveCategories[key] = normalizedMode;
    }
  }
  const mergePolicy = MERGE_POLICIES.includes(raw.mergePolicy) ? raw.mergePolicy : base.mergePolicy;
  const allowAdminMergeOnOwnerApproval = typeof raw.allowAdminMergeOnOwnerApproval === "boolean"
    ? raw.allowAdminMergeOnOwnerApproval
    : (mergePolicy === "admin_when_owner_approves" || mergePolicy === "auto_admin_when_green");
  const defaultPermittedNudges = DEFAULT_NUDGE_MODES.includes(raw.defaultPermittedNudges)
    ? raw.defaultPermittedNudges
    : base.defaultPermittedNudges;
  const rawReminder = raw.followupReminderHours;
  const followupReminderHours = rawReminder !== null && rawReminder !== undefined && Number.isFinite(Number(rawReminder)) && Number(rawReminder) >= 1
    ? Math.max(1, Math.min(23, Math.round(Number(rawReminder))))
    : null;
  const cadence = CADENCE_MODES.includes(raw.cadence) ? raw.cadence : base.cadence;
  const rawCooldown = raw.checkinCooldownMinutes;
  const checkinCooldownMinutes = rawCooldown !== null && rawCooldown !== undefined && Number.isFinite(Number(rawCooldown))
    ? Math.max(0, Math.min(1440, Math.round(Number(rawCooldown))))
    : null;
  const checkinFormat = typeof raw.checkinFormat === "string" && raw.checkinFormat.trim()
    ? clampTextLines(redactSecrets(raw.checkinFormat.trim()), 600)
    : null;
  const checkinComposer = CHECKIN_COMPOSERS.includes(raw.checkinComposer) ? raw.checkinComposer : base.checkinComposer;
  const stallReview = STALL_REVIEW_MODES.includes(raw.stallReview) ? raw.stallReview : base.stallReview;
  const rawAgentLocation = typeof raw.defaultAgentLocation === "string" ? raw.defaultAgentLocation.trim().toLowerCase() : "";
  const defaultAgentLocation = AGENT_LOCATIONS.includes(rawAgentLocation) ? rawAgentLocation : base.defaultAgentLocation;
  const defaultAgentHost = typeof raw.defaultAgentHost === "string" && raw.defaultAgentHost.trim()
    ? clampText(redactSecrets(raw.defaultAgentHost.trim()), 120)
    : null;
  const defaultProvider = PASEO_PROVIDERS.includes(raw.defaultProvider) ? raw.defaultProvider : base.defaultProvider;
  const defaultPermissionMode = PASEO_PERMISSION_MODES.includes(raw.defaultPermissionMode)
    ? raw.defaultPermissionMode
    : base.defaultPermissionMode;
  const rawEffort = typeof raw.defaultEffort === "string" ? raw.defaultEffort.trim().toLowerCase() : "";
  const defaultEffort = PASEO_EFFORT_LEVELS.includes(rawEffort)
    ? rawEffort
    : base.defaultEffort;
  const defaultModels = { ...base.defaultModels };
  if (isObject(raw.defaultModels)) {
    for (const key of Object.keys(DEFAULT_PASEO_MODELS)) {
      const val = typeof raw.defaultModels[key] === "string" ? raw.defaultModels[key].trim() : "";
      // Never retain deprecated 4.7 as a saved Claude default when 5.6 is the standard.
      if (val && !(key === "claude" && /4[-.]7/.test(val))) {
        defaultModels[key] = clampText(key === "claude" ? migrateClaudeDefault(val) : val, 120);
      }
    }
  }
  // providerPriority is the single source of truth for provider order and model.
  // Without a saved list it is built from defaultModels (so a legacy
  // defaultModels.codex still applies); with one, defaultModels mirrors it.
  const savedPriority = normalizeProviderPriority(raw.providerPriority, defaultModels);
  const providerPriority = savedPriority ?? defaultProviderPriority(defaultModels);
  if (savedPriority) {
    for (const entry of savedPriority) defaultModels[entry.provider] = entry.model;
  }
  const paseoFailoverOwner = PASEO_FAILOVER_OWNERS.includes(raw.paseoFailoverOwner)
    ? raw.paseoFailoverOwner
    : base.paseoFailoverOwner;
  const rawDwell = raw.providerSwitchBackDwellMinutes;
  const providerSwitchBackDwellMinutes = rawDwell !== null && rawDwell !== undefined && rawDwell !== "" && Number.isFinite(Number(rawDwell)) && Number(rawDwell) >= 0
    ? Math.min(MAX_SWITCH_BACK_DWELL_MINUTES, Math.round(Number(rawDwell)))
    : base.providerSwitchBackDwellMinutes;
  const smartModelRouting = typeof raw.smartModelRouting === "boolean"
    ? raw.smartModelRouting
    : base.smartModelRouting;
  const wordOfModelEnabled = typeof raw.wordOfModelEnabled === "boolean"
    ? raw.wordOfModelEnabled
    : base.wordOfModelEnabled;
  const rawMaxNudges = raw.maxNudgesPerThreadPerDay;
  const parsedMaxNudges = rawMaxNudges !== null && rawMaxNudges !== undefined && rawMaxNudges !== ""
    ? Number(rawMaxNudges)
    : NaN;
  const maxNudgesPerThreadPerDay = Number.isFinite(parsedMaxNudges) && parsedMaxNudges >= 1
    ? Math.max(1, Math.min(MAX_NUDGES_PER_THREAD_PER_DAY_UPPER, Math.round(parsedMaxNudges)))
    : base.maxNudgesPerThreadPerDay;
  const sessionCleanup = normalizeSessionCleanup(raw.sessionCleanup);
  const autoSlices = { ...base.autoSlices };
  if (isObject(raw.autoSlices)) {
    for (const key of Object.keys(SAFE_SLICES)) {
      if (raw.autoSlices[key] === "auto" || raw.autoSlices[key] === "ask") {
        autoSlices[key] = raw.autoSlices[key];
      }
    }
  }
  const rawAdminWaiver = isObject(raw.streaks?.adminMergeReviewWaiver) ? raw.streaks.adminMergeReviewWaiver : null;
  const seenKeys = Array.isArray(rawAdminWaiver?.seenKeys)
    ? [...new Set(rawAdminWaiver.seenKeys.map((k) => clampText(String(k ?? "").trim().toLowerCase(), 140)).filter(Boolean))].slice(-ADMIN_MERGE_SEEN_MAX)
    : [];
  const streaks = {
    dismissals: Number.isInteger(raw.streaks?.dismissals) && raw.streaks.dismissals >= 0 ? raw.streaks.dismissals : 0,
    slices: { ...base.streaks.slices },
    adminMergeReviewWaiver: {
      approvals: Number.isInteger(rawAdminWaiver?.approvals) && rawAdminWaiver.approvals >= 0 ? rawAdminWaiver.approvals : 0,
      vetoes: Number.isInteger(rawAdminWaiver?.vetoes) && rawAdminWaiver.vetoes >= 0 ? rawAdminWaiver.vetoes : 0,
      seenKeys
    }
  };
  if (isObject(raw.streaks?.slices)) {
    for (const key of Object.keys(SAFE_SLICES)) {
      const entry = raw.streaks.slices[key];
      if (isObject(entry)) {
        streaks.slices[key] = {
          approvals: Number.isInteger(entry.approvals) && entry.approvals >= 0 ? entry.approvals : 0,
          vetoes: Number.isInteger(entry.vetoes) && entry.vetoes >= 0 ? entry.vetoes : 0
        };
      }
    }
  }
  const dismissedPrompts = {};
  if (isObject(raw.dismissedPrompts)) {
    for (const [id, at] of Object.entries(raw.dismissedPrompts).slice(0, 32)) {
      if (typeof at === "string" && Number.isFinite(Date.parse(at))) dismissedPrompts[id] = at;
    }
  }
  const ciMergeWatchPrompt = isObject(raw.ciMergeWatchPrompt) && typeof raw.ciMergeWatchPrompt.prRef === "string"
    ? { prRef: raw.ciMergeWatchPrompt.prRef.slice(0, 120), at: clampText(raw.ciMergeWatchPrompt.at, 40) }
    : null;
  const autonomousActions = Array.isArray(raw.autonomousActions)
    ? raw.autonomousActions.filter(isObject).slice(-AUTONOMOUS_LOG_MAX).map((item) => ({
        id: clampText(item.id, 60) || `auto_${randomUUID().slice(0, 8)}`,
        at: clampText(item.at, 40) || iso(Date.now()),
        slice: isAutonomousSliceKey(item.slice) ? item.slice : null,
        threadKey: typeof item.threadKey === "string" ? item.threadKey.slice(0, 160) : null,
        summary: clampText(redactSecrets(item.summary), 200),
        reverted: item.reverted === true
      }))
    : [];
  return {
    autoApprove,
    autoApproveCategories,
    mergePolicy,
    allowAdminMergeOnOwnerApproval,
    defaultPermittedNudges,
    followupReminderHours,
    cadence,
    checkinCooldownMinutes,
    checkinFormat,
    checkinComposer,
    stallReview,
    defaultAgentLocation,
    defaultAgentHost,
    defaultProvider,
    defaultPermissionMode,
    defaultEffort,
    defaultModels,
    providerPriority,
    paseoFailoverOwner,
    providerSwitchBackDwellMinutes,
    smartModelRouting,
    wordOfModelEnabled,
    maxNudgesPerThreadPerDay,
    sessionCleanup,
    autoSlices,
    streaks,
    dismissedPrompts,
    ciMergeWatchPrompt,
    autonomousActions
  };
}

// Identifies whether a question belongs to a safe routine slice. Risky,
// merge, storage, and infra questions NEVER qualify for automatic slices.
export function classifyQuestionSlice(question) {
  if (!isObject(question)) return null;
  if (question.mergeAsk || question.risky) return null;
  if (["ready", "storage", "self-fix", "suggestion"].includes(question.kind)) return null;
  const text = [question.title, question.body, question.askContext, question.card].filter(Boolean).join("\n");
  if (!text || RISKY_SLICE_EXCLUSION.test(text) || SPEND_OR_ACCESS_EXCLUSION.test(text)) return null;
  for (const [key, spec] of Object.entries(SAFE_SLICES)) {
    if (spec.pattern.test(text)) return key;
  }
  return null;
}

// The options the agent itself put on its ask. A question card carries its
// own labels; a structured ask is marked by the policy. Every other button
// was written by code ("yes"/"no" under a prose ask, "continue" under a
// "Needs your decision" card), so the agent never offered it.
function agentOfferedOptions(question) {
  const options = (Array.isArray(question?.options) ? question.options : []).filter((option) => typeof option === "string");
  if (question?.kind === "agent-card") {
    const labels = new Set((Array.isArray(question.meta?.labels) ? question.meta.labels : []).map((label) => String(label).trim().toLowerCase()));
    return options.filter((option) => labels.has(option.trim().toLowerCase()));
  }
  if (question?.kind === "agent-ask" && question.meta?.agentOptions === "true") return options;
  return [];
}

// Whether the automatic rule for a routine slice may answer this question,
// and with what. It only repeats a choice the agent offered. It never
// answers a card raised because a model voted that the owner is needed
// (askedBy "judge"): on 2026-12-16 it pressed "continue" on four of those
// within 90 seconds of the vote, and agents read that as the owner clearing
// a host and approving a merge.
export function autoSliceAnswer(question, rawPrefs) {
  const slice = classifyQuestionSlice(question);
  if (!slice) return { slice: null, choice: null, reason: "not a routine slice" };
  if (normalizePreferences(rawPrefs).autoSlices?.[slice] !== "auto") return { slice, choice: null, reason: "slice is not automatic" };
  if (question.askedBy === "judge") return { slice, choice: null, reason: "raised by a model vote that the owner is needed" };
  const choice = pickAffirmativeOption(agentOfferedOptions(question));
  if (!choice) return { slice, choice: null, reason: "no affirmative option offered by the agent" };
  return { slice, choice, reason: null };
}

// Reconciles consistent trailing owner-approval streaks learned from historical
// precedents / memory observations into preference streaks without ever
// enabling a Hard Red Line or overriding a vetoed slice. All sources are merged
// chronologically so a newer negative decision terminates older approval streaks
// from any store, and overlapping memory/precedent records never double-count.
export function syncSliceStreaksFromDecisions(rawPrefs, decisions = []) {
  const prefs = normalizePreferences(rawPrefs);
  if (!Array.isArray(decisions) || decisions.length === 0) return { prefs, updatedSlices: [] };
  const bySlice = new Map();
  const seenKeys = new Set();
  for (const entry of decisions) {
    if (!isObject(entry) || entry.mergeAsk || entry.risky) continue;
    const slice = typeof entry.slice === "string" && Object.hasOwn(SAFE_SLICES, entry.slice)
      ? entry.slice
      : classifyQuestionSlice(entry.question ?? entry);
    if (!slice) continue;
    const answer = String(entry.answer ?? "").trim().toLowerCase();
    const affirmative = typeof entry.affirmative === "boolean"
      ? entry.affirmative
      : AFFIRMATIVE_ANSWERS.has(answer);
    const negative = typeof entry.affirmative === "boolean"
      ? !entry.affirmative
      : (Boolean(answer) && !AFFIRMATIVE_ANSWERS.has(answer) && !DEFERRAL_ANSWERS.has(answer));
    if (!affirmative && !negative) continue;
    const ts = Date.parse(String(entry.at ?? entry.createdAt ?? ""));
    const source = entry.source === "precedent" ? "precedent" : "memory";
    const dedupeKey = typeof entry.dedupeKey === "string" && entry.dedupeKey.trim()
      ? `${slice}:${entry.dedupeKey.trim()}`
      : null;
    if (dedupeKey) {
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
    }
    if (!bySlice.has(slice)) bySlice.set(slice, []);
    bySlice.get(slice).push({
      affirmative,
      ts: Number.isFinite(ts) ? ts : 0,
      source,
      weight: 1
    });
  }
  const updatedSlices = [];
  for (const [slice, rows] of bySlice.entries()) {
    const existing = prefs.streaks.slices[slice] ?? { approvals: 0, vetoes: 0 };
    if ((existing.vetoes ?? 0) > 0) continue;
    // Sort chronologically; on timestamp ties, put negative decisions AFTER
    // affirmative ones so a same-timestamp rejection always terminates a streak.
    rows.sort((a, b) => (a.ts - b.ts) || (Number(b.affirmative) - Number(a.affirmative)));
    let memTrailing = 0;
    let precTrailing = 0;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (!rows[i].affirmative) break;
      if (rows[i].source === "precedent") precTrailing += rows[i].weight;
      else memTrailing += rows[i].weight;
    }
    const trailing = Math.max(memTrailing, precTrailing);
    if (trailing > (existing.approvals ?? 0)) {
      prefs.streaks.slices[slice] = { ...existing, approvals: trailing };
      updatedSlices.push({ slice, approvals: trailing });
    }
  }
  return { prefs, updatedSlices };
}

// Shared policy for "quiet_until_ready" cadence: suppresses routine idle
// check-ins and low-urgency suggestions across the deck, notifications, and
// outreach feeds while letting PR-ready, risky, blocker, and real agent-ask
// decision items through.
export function isSuppressedByQuietCadence(question, rawPrefs) {
  const cadence = typeof rawPrefs?.cadence === "string" ? rawPrefs.cadence : "balanced";
  if (cadence !== "quiet_until_ready" || !isObject(question)) return false;
  const critical = question.kind === "ready"
    || Boolean(question.mergeAsk)
    || Boolean(question.risky)
    || ["prompt", "infra", "limit", "deliver", "paused", "storage", "self-fix", "agent-ask", "agent-card", "session-error"].includes(question.kind);
  if (critical) return false;
  return question.kind === "suggestion" || question.kind === "idle-report" || question.playbook === "idle-report";
}

// Proactive Supervisor chat cadence filter (stricter than the Needs You deck:
// items stay visible in Needs You, while proactive chat interruptions honor
// "off" completely and restrict "quiet_until_ready" to genuine merge-ready PRs,
// explicit tool permissions, hard infra/storage blockers, and pinned/high-priority
// project escalations).
export function isSuppressedFromProactiveChat(question, rawPrefs) {
  const cadence = typeof rawPrefs?.cadence === "string" ? rawPrefs.cadence : "balanced";
  if (cadence === "off") return true;
  if (isSuppressedByQuietCadence(question, rawPrefs)) return true;
  if (cadence !== "quiet_until_ready" || !isObject(question)) return false;
  const pinnedOrUrgent = Boolean(
    question.pinnedProject
    || question.meta?.pinnedProject
    || ["asap", "high"].includes(String(question.priority ?? question.meta?.priority ?? "").toLowerCase())
  );
  const readyOrCritical = question.kind === "ready"
    || Boolean(question.mergeAsk)
    || Boolean(question.risky)
    || ["prompt", "infra", "storage", "self-fix"].includes(question.kind)
    || (pinnedOrUrgent && ["agent-ask", "agent-card", "stuck", "session-error", "pinned-status"].includes(question.kind));
  return !readyOrCritical;
}

export function effectiveCheckinCooldownMs(rawPrefs) {
  const cadence = typeof rawPrefs?.cadence === "string" ? rawPrefs.cadence : "balanced";
  if (cadence === "off") return Infinity;
  const explicit = rawPrefs?.checkinCooldownMinutes;
  if (explicit !== null && explicit !== undefined && Number.isFinite(Number(explicit))) {
    return Math.max(0, Math.min(1440, Math.round(Number(explicit)))) * 60_000;
  }
  if (cadence === "quiet_until_ready") return 60 * 60_000;
  if (cadence === "detailed") return 5 * 60_000;
  return 20 * 60_000;
}

export function pickAffirmativeOption(options = []) {
  for (const option of Array.isArray(options) ? options : []) {
    if (typeof option === "string" && AFFIRMATIVE_ANSWERS.has(option.trim().toLowerCase())) {
      return option;
    }
  }
  return null;
}

export function recordPreferenceSignal(rawPrefs, { type, question = null, answer = null, prRef = null, now = Date.now() } = {}) {
  const prefs = normalizePreferences(rawPrefs);
  const normalizedAnswer = String(answer ?? "").trim().toLowerCase();
  const isRisky = Boolean(question?.mergeAsk || question?.risky || question?.kind === "ready" || question?.kind === "storage");

  if (type === "ci_merge_attempt" && prRef && prefs.mergePolicy === "manual_confirm") {
    const promptId = "pref:merge:queue_when_green";
    const snoozedAt = Date.parse(prefs.dismissedPrompts[promptId] ?? "");
    if (!Number.isFinite(snoozedAt) || now - snoozedAt >= PROMPT_SNOOZE_MS) {
      prefs.ciMergeWatchPrompt = { prRef: String(prRef).slice(0, 120), at: iso(now) };
    }
    return prefs;
  }

  if (type === "dismiss" || DEFERRAL_ANSWERS.has(normalizedAnswer)) {
    if (!isRisky) prefs.streaks.dismissals += 1;
    return prefs;
  }

  if (type === "admin_merge") {
    const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
    const dedupeKey = clampText(String(prRef ?? question?.prRef ?? question?.id ?? "").trim().toLowerCase(), 140);
    if (!dedupeKey || !waiver.seenKeys.includes(dedupeKey)) {
      waiver.approvals += 1;
      if (dedupeKey) {
        waiver.seenKeys = [...waiver.seenKeys, dedupeKey].slice(-ADMIN_MERGE_SEEN_MAX);
      }
    }
    prefs.streaks.adminMergeReviewWaiver = waiver;
    return prefs;
  }

  if (type === "admin_merge_veto") {
    const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
    waiver.approvals = 0;
    waiver.vetoes += 1;
    prefs.streaks.adminMergeReviewWaiver = waiver;
    if (prefs.mergePolicy === "auto_admin_when_green") {
      prefs.mergePolicy = "admin_when_owner_approves";
    }
    return prefs;
  }

  if (type === "answer") {
    prefs.streaks.dismissals = 0;
    const contextText = [question?.title, question?.body, question?.prRef].filter(Boolean).join(" ");
    // Check explicit vetoes BEFORE affirmative admin-merge phrases because
    // "Do not admin merge" / "Don't admin merge" contains "admin merge".
    if (ADMIN_MERGE_VETO_RE.test(normalizedAnswer) && (question?.prRef || /\b(?:merge|review|approve|admin[- ]?merge)\b/i.test(`${contextText} ${normalizedAnswer}`))) {
      const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
      waiver.approvals = 0;
      waiver.vetoes += 1;
      prefs.streaks.adminMergeReviewWaiver = waiver;
      if (prefs.mergePolicy === "auto_admin_when_green") {
        prefs.mergePolicy = "admin_when_owner_approves";
      }
    } else if (ADMIN_MERGE_ANSWER_RE.test(normalizedAnswer)) {
      const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
      const dedupeKey = clampText(String(prRef ?? question?.prRef ?? question?.id ?? "").trim().toLowerCase(), 140);
      if (!dedupeKey || !waiver.seenKeys.includes(dedupeKey)) {
        waiver.approvals += 1;
        if (dedupeKey) waiver.seenKeys = [...waiver.seenKeys, dedupeKey].slice(-ADMIN_MERGE_SEEN_MAX);
      }
      prefs.streaks.adminMergeReviewWaiver = waiver;
    }
    const slice = classifyQuestionSlice(question);
    if (slice && AFFIRMATIVE_ANSWERS.has(normalizedAnswer)) {
      const entry = prefs.streaks.slices[slice] ?? { approvals: 0, vetoes: 0 };
      entry.approvals += 1;
      prefs.streaks.slices[slice] = entry;
    } else if (slice && normalizedAnswer && !AFFIRMATIVE_ANSWERS.has(normalizedAnswer)) {
      // A negative answer ("no", "deny", "stop") resets the approval streak.
      const entry = prefs.streaks.slices[slice] ?? { approvals: 0, vetoes: 0 };
      entry.approvals = 0;
      prefs.streaks.slices[slice] = entry;
    }
  }
  return prefs;
}

export function recordAutonomousSliceAction(rawPrefs, { slice, threadKey = null, summary = "", now = Date.now() } = {}) {
  const prefs = normalizePreferences(rawPrefs);
  const record = {
    id: `auto_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    at: iso(now),
    slice: isAutonomousSliceKey(slice) ? slice : null,
    threadKey: threadKey ? String(threadKey).slice(0, 160) : null,
    summary: clampText(redactSecrets(summary), 200) || (slice === AUTO_ADMIN_MERGE_SLICE ? "Auto Admin-merge" : (SAFE_SLICES[slice]?.label ?? "Routine decision")),
    reverted: false
  };
  prefs.autonomousActions.push(record);
  if (prefs.autonomousActions.length > AUTONOMOUS_LOG_MAX) {
    prefs.autonomousActions.splice(0, prefs.autonomousActions.length - AUTONOMOUS_LOG_MAX);
  }
  return { prefs, record };
}

// Applies a progressive preference card decision or direct settings patch.
export function applyPreferencePatch(rawPrefs, patch = {}, { now = Date.now() } = {}) {
  const prefs = normalizePreferences(rawPrefs);
  if (!isObject(patch)) return prefs;

  // Choice shorthand from progressive preference cards:
  //   "cadence:quiet_until_ready" | "slice:in_scope_test_fix:auto" |
  //   "mergePolicy:queue_when_green" | "keep:<promptId>"
  if (typeof patch.choice === "string") {
    const choice = patch.choice.trim();
    if (choice.startsWith("keep:")) {
      const promptId = choice.slice("keep:".length);
      if (promptId) prefs.dismissedPrompts[promptId] = iso(now);
      if (promptId === "pref:cadence:quiet_until_ready") prefs.streaks.dismissals = 0;
      if (promptId === "pref:merge:queue_when_green") prefs.ciMergeWatchPrompt = null;
      if (promptId.startsWith("pref:slice:")) {
        const slice = promptId.slice("pref:slice:".length);
        if (prefs.streaks.slices[slice]) prefs.streaks.slices[slice].approvals = 0;
      }
      return prefs;
    }
    if (choice.startsWith("cadence:")) {
      const next = choice.slice("cadence:".length);
      if (CADENCE_MODES.includes(next)) {
        prefs.cadence = next;
        prefs.streaks.dismissals = 0;
      }
      return prefs;
    }
    if (choice.startsWith("slice:")) {
      const [, slice, mode] = choice.split(":");
      if (Object.hasOwn(SAFE_SLICES, slice) && (mode === "auto" || mode === "ask")) {
        prefs.autoSlices[slice] = mode;
      }
      return prefs;
    }
    if (choice.startsWith("category:")) {
      const [, category, mode] = choice.split(":");
      const normalizedMode = normalizeCategoryMode(mode);
      if (Object.hasOwn(AUTO_APPROVE_CATEGORIES, category) && normalizedMode) {
        prefs.autoApproveCategories[category] = normalizedMode;
      }
      return prefs;
    }
    if (choice.startsWith("mergePolicy:")) {
      const next = choice.slice("mergePolicy:".length);
      if (MERGE_POLICIES.includes(next)) {
        prefs.mergePolicy = next;
        prefs.ciMergeWatchPrompt = null;
        prefs.allowAdminMergeOnOwnerApproval = next === "admin_when_owner_approves" || next === "auto_admin_when_green";
      }
      return prefs;
    }
    if (choice.startsWith("agentLocation:")) {
      const next = choice.slice("agentLocation:".length).trim().toLowerCase();
      if (AGENT_LOCATIONS.includes(next)) {
        prefs.defaultAgentLocation = next;
      }
      return prefs;
    }
    if (choice === "veto:auto_admin_when_green") {
      // Only downgrade if auto_admin_when_green is currently active; never
      // promote manual_confirm into admin_when_owner_approves via a veto.
      if (prefs.mergePolicy === "auto_admin_when_green") {
        prefs.mergePolicy = "admin_when_owner_approves";
      }
      const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
      waiver.approvals = 0;
      waiver.vetoes += 1;
      prefs.streaks.adminMergeReviewWaiver = waiver;
      return prefs;
    }
  }

  if (typeof patch.autoApprove === "boolean") {
    prefs.autoApprove = patch.autoApprove;
  }
  if (isObject(patch.autoApproveCategories)) {
    for (const [category, mode] of Object.entries(patch.autoApproveCategories)) {
      const normalizedMode = normalizeCategoryMode(mode);
      if (Object.hasOwn(AUTO_APPROVE_CATEGORIES, category) && normalizedMode) {
        prefs.autoApproveCategories[category] = normalizedMode;
      }
    }
  }
  if (patch.choice === "auto_approve_on") {
    prefs.autoApprove = true;
  } else if (patch.choice === "auto_approve_off") {
    prefs.autoApprove = false;
  }
  if (MERGE_POLICIES.includes(patch.mergePolicy)) {
    prefs.mergePolicy = patch.mergePolicy;
    prefs.ciMergeWatchPrompt = null;
    if (typeof patch.allowAdminMergeOnOwnerApproval !== "boolean") {
      prefs.allowAdminMergeOnOwnerApproval = patch.mergePolicy === "admin_when_owner_approves" || patch.mergePolicy === "auto_admin_when_green";
    }
  }
  if (typeof patch.allowAdminMergeOnOwnerApproval === "boolean") {
    prefs.allowAdminMergeOnOwnerApproval = patch.allowAdminMergeOnOwnerApproval;
    if (!patch.allowAdminMergeOnOwnerApproval && (prefs.mergePolicy === "admin_when_owner_approves" || prefs.mergePolicy === "auto_admin_when_green")) {
      prefs.mergePolicy = "manual_confirm";
    }
  }
  if (DEFAULT_NUDGE_MODES.includes(patch.defaultPermittedNudges)) {
    prefs.defaultPermittedNudges = patch.defaultPermittedNudges;
  }
  if (patch.followupReminderHours === null || patch.followupReminderHours === 0) {
    prefs.followupReminderHours = null;
  } else if (patch.followupReminderHours !== undefined && Number.isFinite(Number(patch.followupReminderHours)) && Number(patch.followupReminderHours) >= 1) {
    prefs.followupReminderHours = Math.max(1, Math.min(23, Math.round(Number(patch.followupReminderHours))));
  }
  if (CADENCE_MODES.includes(patch.cadence)) {
    prefs.cadence = patch.cadence;
    prefs.streaks.dismissals = 0;
  }
  if (patch.checkinCooldownMinutes === null) {
    prefs.checkinCooldownMinutes = null;
  } else if (patch.checkinCooldownMinutes !== undefined && Number.isFinite(Number(patch.checkinCooldownMinutes))) {
    prefs.checkinCooldownMinutes = Math.max(0, Math.min(1440, Math.round(Number(patch.checkinCooldownMinutes))));
  }
  if (patch.checkinFormat === null || patch.checkinFormat === "") {
    prefs.checkinFormat = null;
  } else if (typeof patch.checkinFormat === "string" && patch.checkinFormat.trim()) {
    prefs.checkinFormat = clampTextLines(redactSecrets(patch.checkinFormat.trim()), 600);
  }
  if (CHECKIN_COMPOSERS.includes(patch.checkinComposer)) prefs.checkinComposer = patch.checkinComposer;
  if (STALL_REVIEW_MODES.includes(patch.stallReview)) prefs.stallReview = patch.stallReview;
  if (typeof patch.defaultAgentLocation === "string") {
    const cleanLocation = patch.defaultAgentLocation.trim().toLowerCase();
    if (AGENT_LOCATIONS.includes(cleanLocation)) {
      prefs.defaultAgentLocation = cleanLocation;
    }
  }
  if (patch.defaultAgentHost === null || patch.defaultAgentHost === "") {
    prefs.defaultAgentHost = null;
  } else if (typeof patch.defaultAgentHost === "string" && patch.defaultAgentHost.trim()) {
    prefs.defaultAgentHost = clampText(redactSecrets(patch.defaultAgentHost.trim()), 120);
  }
  if (PASEO_PROVIDERS.includes(patch.defaultProvider)) {
    prefs.defaultProvider = patch.defaultProvider;
    // The first provider in providerPriority is what new chats use.
    if (patch.defaultProvider !== "auto") prefs.providerPriority = promoteProvider(prefs.providerPriority, patch.defaultProvider);
  }
  if (PASEO_PERMISSION_MODES.includes(patch.defaultPermissionMode)) {
    prefs.defaultPermissionMode = patch.defaultPermissionMode;
  }
  if (typeof patch.defaultEffort === "string") {
    const cleanEffort = patch.defaultEffort.trim().toLowerCase();
    if (PASEO_EFFORT_LEVELS.includes(cleanEffort)) {
      prefs.defaultEffort = cleanEffort;
    }
  }
  if (typeof patch.defaultModel === "string" && patch.defaultModel.trim()) {
    const m = clampText(patch.defaultModel.trim(), 120);
    if (/claude|opus|sonnet|haiku/i.test(m)) prefs.defaultModels.claude = m;
    else if (/gemini|carbon|argon/i.test(m)) prefs.defaultModels.antigravity = m;
    else prefs.defaultModels.codex = m;
  }
  if (isObject(patch.defaultModels)) {
    for (const key of Object.keys(DEFAULT_PASEO_MODELS)) {
      if (typeof patch.defaultModels[key] === "string" && patch.defaultModels[key].trim()) {
        prefs.defaultModels[key] = clampText(patch.defaultModels[key].trim(), 120);
      }
    }
  }
  if (typeof patch.defaultModel === "string" || isObject(patch.defaultModels)) {
    // Keep the priority entries in step with a direct default-model patch.
    for (const entry of prefs.providerPriority) {
      if (prefs.defaultModels[entry.provider]) entry.model = prefs.defaultModels[entry.provider];
    }
  }
  if (patch.providerPriority === null) {
    prefs.providerPriority = defaultProviderPriority(prefs.defaultModels);
  } else if (Array.isArray(patch.providerPriority)) {
    const next = normalizeProviderPriority(patch.providerPriority, prefs.defaultModels);
    if (next) {
      prefs.providerPriority = next;
      for (const entry of next) prefs.defaultModels[entry.provider] = entry.model;
    }
  }
  if (PASEO_FAILOVER_OWNERS.includes(patch.paseoFailoverOwner)) {
    prefs.paseoFailoverOwner = patch.paseoFailoverOwner;
  }
  if (patch.providerSwitchBackDwellMinutes === null) {
    prefs.providerSwitchBackDwellMinutes = DEFAULT_SWITCH_BACK_DWELL_MINUTES;
  } else if (
    patch.providerSwitchBackDwellMinutes !== undefined
    && patch.providerSwitchBackDwellMinutes !== ""
    && Number.isFinite(Number(patch.providerSwitchBackDwellMinutes))
    && Number(patch.providerSwitchBackDwellMinutes) >= 0
  ) {
    prefs.providerSwitchBackDwellMinutes = Math.min(MAX_SWITCH_BACK_DWELL_MINUTES, Math.round(Number(patch.providerSwitchBackDwellMinutes)));
  }
  if (typeof patch.smartModelRouting === "boolean") {
    prefs.smartModelRouting = patch.smartModelRouting;
  }
  if (typeof patch.wordOfModelEnabled === "boolean") {
    prefs.wordOfModelEnabled = patch.wordOfModelEnabled;
  }
  if (patch.maxNudgesPerThreadPerDay === null) {
    prefs.maxNudgesPerThreadPerDay = DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY;
  } else if (
    patch.maxNudgesPerThreadPerDay !== undefined
    && patch.maxNudgesPerThreadPerDay !== ""
    && Number.isFinite(Number(patch.maxNudgesPerThreadPerDay))
    && Number(patch.maxNudgesPerThreadPerDay) >= 1
  ) {
    prefs.maxNudgesPerThreadPerDay = Math.max(
      1,
      Math.min(MAX_NUDGES_PER_THREAD_PER_DAY_UPPER, Math.round(Number(patch.maxNudgesPerThreadPerDay)))
    );
  }
  if (isObject(patch.sessionCleanup)) {
    const sc = patch.sessionCleanup;
    const current = normalizeSessionCleanup(prefs.sessionCleanup);
    let checks = Array.isArray(sc.closeoutChecks)
      ? normalizeCloseoutCheckList(sc.closeoutChecks)
      : [...current.closeoutChecks];
    if (Array.isArray(sc.addCloseoutChecks) && sc.addCloseoutChecks.length > 0) {
      checks = normalizeCloseoutCheckList([...checks, ...sc.addCloseoutChecks]);
    }
    if (Array.isArray(sc.removeCloseoutChecks) && sc.removeCloseoutChecks.length > 0) {
      const needles = sc.removeCloseoutChecks
        .filter((s) => typeof s === "string" && s.trim())
        .map((s) => s.trim().toLowerCase());
      if (needles.length > 0) {
        checks = checks.filter((item) => !needles.some((needle) => item.toLowerCase() === needle || item.toLowerCase().includes(needle)));
      }
    }
    prefs.sessionCleanup = normalizeSessionCleanup({
      suggestCleanup: typeof sc.suggestCleanup === "boolean" ? sc.suggestCleanup : current.suggestCleanup,
      closeoutChecks: checks,
      replaceDefaultChecks: typeof sc.replaceDefaultChecks === "boolean" ? sc.replaceDefaultChecks : current.replaceDefaultChecks
    });
  }
  if (isObject(patch.autoSlices)) {
    for (const [slice, mode] of Object.entries(patch.autoSlices)) {
      if (Object.hasOwn(SAFE_SLICES, slice) && (mode === "auto" || mode === "ask")) {
        prefs.autoSlices[slice] = mode;
      }
    }
  }
  if (typeof patch.vetoActionId === "string" || typeof patch.vetoSlice === "string") {
    return vetoAutonomousAction(prefs, { actionId: patch.vetoActionId, slice: patch.vetoSlice, now });
  }
  return prefs;
}

// One-tap "Don't do that" veto: reverts the slice back to "ask", increments
// its veto counter so it is not re-suggested automatically, and marks the
// action reverted.
export function vetoAutonomousAction(rawPrefs, { actionId = null, slice = null, now = Date.now() } = {}) {
  const prefs = normalizePreferences(rawPrefs);
  let targetSlice = slice && isAutonomousSliceKey(slice) ? slice : null;
  if (actionId) {
    const match = prefs.autonomousActions.find((item) => item.id === actionId);
    if (match) {
      match.reverted = true;
      targetSlice ??= match.slice;
    }
  } else if (!targetSlice) {
    const latest = [...prefs.autonomousActions].reverse().find((item) => !item.reverted && item.slice);
    if (latest) {
      latest.reverted = true;
      targetSlice = latest.slice;
    }
  }
  if (targetSlice === AUTO_ADMIN_MERGE_SLICE) {
    if (prefs.mergePolicy === "auto_admin_when_green") {
      prefs.mergePolicy = "admin_when_owner_approves";
    }
    const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
    waiver.approvals = 0;
    waiver.vetoes += 1;
    prefs.streaks.adminMergeReviewWaiver = waiver;
    prefs.dismissedPrompts["pref:merge:auto_admin_when_green"] = iso(now);
    return prefs;
  }
  if (targetSlice && Object.hasOwn(SAFE_SLICES, targetSlice)) {
    prefs.autoSlices[targetSlice] = "ask";
    prefs.streaks.slices[targetSlice] = {
      approvals: 0,
      vetoes: (prefs.streaks.slices[targetSlice]?.vetoes ?? 0) + 1
    };
    prefs.dismissedPrompts[`pref:slice:${targetSlice}`] = iso(now);
  }
  return prefs;
}

function isSnoozed(prefs, promptId, now) {
  const at = Date.parse(prefs.dismissedPrompts?.[promptId] ?? "");
  return Number.isFinite(at) && now - at < PROMPT_SNOOZE_MS;
}

export function buildProgressivePreferenceCards(rawPrefs, { now = Date.now() } = {}) {
  const prefs = normalizePreferences(rawPrefs);
  const cards = [];

  const cadenceId = "pref:cadence:quiet_until_ready";
  if (prefs.cadence === "balanced" && prefs.streaks.dismissals >= DISMISSAL_PROMPT_STREAK && !isSnoozed(prefs, cadenceId, now)) {
    cards.push({
      id: cadenceId,
      questionId: null,
      kind: "preference",
      kindLabel: "Preference",
      headline: "Ping less often?",
      summary: `You deferred ${prefs.streaks.dismissals} routine updates in a row. Switch default cadence to Quiet until PR ready so Supervisor only interrupts on blockers and merge-ready PRs?`,
      recommendation: "Zero-setup default is Balanced. You can change this back anytime.",
      brief: {
        context: `${prefs.streaks.dismissals} routine updates deferred in a row`,
        whatChanged: "Switch default cadence to Quiet until PR ready so Supervisor only interrupts on blockers and merge-ready PRs.",
        decision: "Choose whether to switch cadence to Quiet until ready or keep Balanced."
      },
      suggestedReplies: [],
      canReply: false,
      threadKey: null,
      threadKeys: [],
      repo: null,
      branch: null,
      workspace: null,
      prRef: null,
      prUrl: null,
      prNumber: null,
      headSha: null,
      ciState: null,
      mergeState: null,
      noticedAt: iso(now),
      answerIn: "here",
      risky: false,
      options: ["Quiet until ready", "Keep current"],
      primaryAction: { op: "preference", label: "Quiet until ready", value: "cadence:quiet_until_ready", destructive: false },
      secondaryAction: { op: "preference", label: "Keep current", value: `keep:${cadenceId}`, destructive: false },
      timeline: [
        { at: iso(now), label: "Pattern noticed", detail: `${prefs.streaks.dismissals} consecutive routine asks deferred` }
      ],
      resources: [],
      openChat: null
    });
  }

  for (const [slice, spec] of Object.entries(SAFE_SLICES)) {
    const promptId = `pref:slice:${slice}`;
    const streak = prefs.streaks.slices[slice] ?? { approvals: 0, vetoes: 0 };
    if (prefs.autoSlices[slice] === "ask"
        && streak.approvals >= SLICE_GRADUATION_STREAK
        && (streak.vetoes ?? 0) === 0
        && !isSnoozed(prefs, promptId, now)) {
      cards.push({
        id: promptId,
        questionId: null,
        kind: "preference",
        kindLabel: "Preference",
        headline: `Make "${spec.label}" automatic?`,
        summary: `You approved ${streak.approvals} in a row with 0 overrides. Want Supervisor to handle ${spec.label.toLowerCase()} automatically? PR merging remains manual-confirm.`,
        recommendation: "Safe routine slice only. Auto-merge stays off.",
        brief: {
          context: `${streak.approvals} consecutive approvals with 0 overrides`,
          whatChanged: `Supervisor can handle ${spec.label.toLowerCase()} automatically while keeping PR merges manual-confirm.`,
          decision: `Make "${spec.label}" automatic or keep asking each time?`
        },
        suggestedReplies: [],
        canReply: false,
        threadKey: null,
        threadKeys: [],
        repo: null,
        branch: null,
        workspace: null,
        prRef: null,
        prUrl: null,
        prNumber: null,
        headSha: null,
        ciState: null,
        mergeState: null,
        noticedAt: iso(now),
        answerIn: "here",
        risky: false,
        options: ["Make default", "Keep asking"],
        primaryAction: { op: "preference", label: "Make default", value: `slice:${slice}:auto`, destructive: false },
        secondaryAction: { op: "preference", label: "Keep asking", value: `keep:${promptId}`, destructive: false },
        timeline: [
          { at: iso(now), label: "Consistent approvals", detail: `${streak.approvals} consecutive approvals · 0 overrides` }
        ],
        resources: [],
        openChat: null
      });
    }
  }

  const mergePromptId = "pref:merge:queue_when_green";
  if (prefs.mergePolicy === "manual_confirm" && prefs.ciMergeWatchPrompt?.prRef && !isSnoozed(prefs, mergePromptId, now)) {
    cards.push({
      id: mergePromptId,
      questionId: null,
      kind: "preference",
      kindLabel: "Preference",
      headline: "Keep manual merge after CI finishes?",
      summary: `CI was still running on ${prefs.ciMergeWatchPrompt.prRef} when you tapped Merge. By default, Supervisor never auto-merges—it watches CI and pings you when green.`,
      recommendation: "Recommended: Keep manual confirm so new commits or flaky checks never merge unattended.",
      brief: {
        context: `Merge requested while CI was running on ${prefs.ciMergeWatchPrompt.prRef}`,
        whatChanged: "By default, Supervisor watches CI and pings you when green instead of merging unattended.",
        decision: "Keep manual merge confirmation or queue merge automatically after your tap?"
      },
      suggestedReplies: [],
      canReply: false,
      threadKey: null,
      threadKeys: [],
      repo: null,
      branch: null,
      workspace: null,
      prRef: prefs.ciMergeWatchPrompt.prRef,
      prUrl: null,
      prNumber: null,
      headSha: null,
      ciState: "PENDING",
      mergeState: null,
      noticedAt: prefs.ciMergeWatchPrompt.at || iso(now),
      answerIn: "here",
      risky: false,
      options: ["Keep manual confirm", "Queue merge after my tap"],
      primaryAction: { op: "preference", label: "Keep manual confirm", value: `keep:${mergePromptId}`, destructive: false },
      secondaryAction: { op: "preference", label: "Queue after my tap", value: "mergePolicy:queue_when_green", destructive: false },
      timeline: [
        { at: prefs.ciMergeWatchPrompt.at || iso(now), label: "Merge requested during CI", detail: `${prefs.ciMergeWatchPrompt.prRef} checks still running` }
      ],
      resources: [],
      openChat: null
    });
  }

  const adminWaiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
  const adminRememberId = "pref:merge:admin_when_owner_approves";
  if (!prefs.allowAdminMergeOnOwnerApproval
      && adminWaiver.approvals >= ADMIN_MERGE_REMEMBER_STREAK
      && (adminWaiver.vetoes ?? 0) === 0
      && !isSnoozed(prefs, adminRememberId, now)) {
    cards.push({
      id: adminRememberId,
      questionId: null,
      kind: "preference",
      kindLabel: "Preference",
      headline: "Remember Admin merge on your PR approvals?",
      summary: `You used Admin merge ${adminWaiver.approvals} times with 0 overrides when only a required human review remained. Want Supervisor to waive REVIEW_REQUIRED automatically whenever you approve a merge?`,
      recommendation: "Learned from your recent merge history. Runs full live CI/conflict/head preflight every time.",
      brief: {
        context: `${adminWaiver.approvals} Admin merge approvals with 0 overrides`,
        whatChanged: "When you approve a green PR blocked only by REVIEW_REQUIRED, Supervisor will run safe Admin merge automatically instead of halting.",
        decision: "Remember Admin merge for your approvals or keep asking each time?"
      },
      suggestedReplies: [],
      canReply: false,
      threadKey: null,
      threadKeys: [],
      repo: null,
      branch: null,
      workspace: null,
      prRef: null,
      prUrl: null,
      prNumber: null,
      headSha: null,
      ciState: null,
      mergeState: null,
      noticedAt: iso(now),
      answerIn: "here",
      risky: false,
      options: ["Remember this", "Keep asking"],
      primaryAction: { op: "preference", label: "Remember this", value: "mergePolicy:admin_when_owner_approves", destructive: false },
      secondaryAction: { op: "preference", label: "Keep asking", value: `keep:${adminRememberId}`, destructive: false },
      timeline: [
        { at: iso(now), label: "Learned habit", detail: `${adminWaiver.approvals} Admin merge approvals · 0 overrides` }
      ],
      resources: [],
      openChat: null
    });
  }

  const autoAdminId = "pref:merge:auto_admin_when_green";
  if (prefs.allowAdminMergeOnOwnerApproval
      && prefs.mergePolicy !== "auto_admin_when_green"
      && adminWaiver.approvals >= ADMIN_MERGE_AUTO_STREAK
      && (adminWaiver.vetoes ?? 0) === 0
      && !isSnoozed(prefs, autoAdminId, now)) {
    cards.push({
      id: autoAdminId,
      questionId: null,
      kind: "preference",
      kindLabel: "Preference",
      headline: "Auto Admin-merge green, review-only PRs?",
      summary: `You consistently Admin-merge (${adminWaiver.approvals}× with 0 overrides) when CI & checks are green and only REVIEW_REQUIRED remains. Want Supervisor to auto Admin-merge those PRs without interrupting you?`,
      recommendation: "Learned from your history. Only waives REVIEW_REQUIRED after live preflight confirms green checks, mergeable, non-draft, and 0 unresolved threads; revert anytime.",
      brief: {
        context: `${adminWaiver.approvals} consistent Admin merge decisions · 0 overrides`,
        whatChanged: "Supervisor can automatically Admin-merge green, mergeable, non-draft PRs whose only remaining GitHub gate is REVIEW_REQUIRED instead of asking you on every PR.",
        decision: "Enable auto Admin-merge for green review-only PRs or keep confirming each PR?"
      },
      suggestedReplies: [],
      canReply: false,
      threadKey: null,
      threadKeys: [],
      repo: null,
      branch: null,
      workspace: null,
      prRef: null,
      prUrl: null,
      prNumber: null,
      headSha: null,
      ciState: null,
      mergeState: null,
      noticedAt: iso(now),
      answerIn: "here",
      risky: false,
      options: ["Auto Admin-merge", "Keep confirming"],
      primaryAction: { op: "preference", label: "Auto Admin-merge", value: "mergePolicy:auto_admin_when_green", destructive: false },
      secondaryAction: { op: "preference", label: "Keep confirming", value: `keep:${autoAdminId}`, destructive: false },
      timeline: [
        { at: iso(now), label: "Learned habit", detail: `${adminWaiver.approvals} Admin merge approvals · 0 overrides` }
      ],
      resources: [],
      openChat: null
    });
  }

  return cards;
}

// Seeds the dynamic admin-merge streak from mined historical habits without
// double-counting or overriding an owner veto.
export function syncLearnedMergeHabitsToPreferences(rawPrefs, { minedHabits = [], precedents = [] } = {}) {
  const prefs = normalizePreferences(rawPrefs);
  const waiver = prefs.streaks.adminMergeReviewWaiver ?? { approvals: 0, vetoes: 0, seenKeys: [] };
  if ((waiver.vetoes ?? 0) > 0) return { prefs, updated: false };
  const fromHabits = (Array.isArray(minedHabits) ? minedHabits : []).find((h) => h?.id === "mined_owner_is_reviewer_and_admin_merge");
  const fromPrecs = (Array.isArray(precedents) ? precedents : []).find((p) => p?.id === "mined_owner_is_reviewer_and_admin_merge");
  if ((fromPrecs?.vetoCount ?? 0) > 0) return { prefs, updated: false };
  const observed = Math.max(
    Number(fromHabits?.sessionCount) || 0,
    Number(fromPrecs?.approvalCount) || 0
  );
  if (observed > waiver.approvals) {
    waiver.approvals = observed;
    prefs.streaks.adminMergeReviewWaiver = waiver;
    return { prefs, updated: true };
  }
  return { prefs, updated: false };
}
