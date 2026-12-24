// Closed-loop handoff watching and strategic iteration enforcement for the
// OpenAGI Fleet Supervisor.
//
// Solves two core supervisor failure modes:
//   1. Dropped handoffs ("I pinged it, and never heard back"): registers a
//      persisted watch on every substantive owner directive, nudges silent
//      workers at 25m, escalates persistent stalls back to Spencer, and reports
//      substantive outcomes back to Supervisor chat to close the loop.
//   2. Passive flat-metric stops & non-owner blocker stalls:
//      - On `continuous_iteration` projects (SEO, Paid Ads, growth), detects
//        audit/flat-metric replies with no shipped iteration (PR/draft/variant/
//        commit/experiment) and pushes the next safe iteration with a 4-part
//        scorecard requirement.
//      - On `milestone_ship` projects, detects stalls on non-owner engineering,
//        build, test, tooling, or environment blockers and pushes the worker to
//        exhaust every safe workaround before escalating.

import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { SUPERVISOR_PREFIX, clampText, redactSecrets, shortHash } from "./contracts.js";
import { cleanSessionLabel, stripTableAndPlumbing, truncateAtSentence } from "./human-update.js";
import { checkHardRedLine } from "./precedent-memory.js";
import { isWorkerFailure } from "./errors.js";

export const HANDOFF_WATCHES_FILE = "handoff-watches.json";
export const MAX_WATCHES = 120;
export const WATCH_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const MAX_ACTIVE_WATCH_AGE_MS = 48 * 60 * 60_000;
export const STALL_NUDGE_MS = 25 * 60_000;
export const STALL_NUDGE_AFTER_MS = STALL_NUDGE_MS;
export const STALL_REPORT_MS = 45 * 60_000;
export const STALL_REPORT_MIN_AFTER_NUDGE_MS = 20 * 60_000;
export const MAX_STALL_NUDGES = 1;
export const CHARTER_HEADER_MAX_CHARS = 650;

const NEGATED_PREFIX_RE = /\b(?:no|not|none|zero|never|without|didn['’]?t|did\s+not|haven['’]?t|have\s+not|hasn['’]?t|has\s+not|won['’]?t|will\s+not|cannot|can['’]?t|couldn['’]?t|could\s+not|nothing)\s+(?:new\s+|any\s+)?(?:[a-z0-9_-]+\s+){0,3}$/i;

const CONTINUOUS_GOAL_HINT_RE = /\b(?:self[- ]?improv\w*|self[- ]?iterat\w*|rank(?:ing)?\s*#?1|improvement\s+loop|ad\s+variants?|promote\s*(?:\/|or|and)\s*demote|seo\s+improvement|iterate\s+on|experiment\s+loop)\b/i;

const OWNER_RED_LINE_ASK_RE = new RegExp([
  String.raw`\bshould\s+(?:i|we)\s+(?:publish|merge|deploy|increase|raise|spend|launch|enable|promote|submit|pause\s+spend|change\s+(?:the\s+)?(?:ad\s+)?budget)\b`,
  String.raw`\b(?:want|would\s+you\s+like)\s+me\s+to\s+(?:publish|merge|deploy|increase\s+(?:ad\s+)?(?:spend|budget)|spend|launch|submit)\b`,
  String.raw`\bready\s+(?:for\s+(?:your|owner|spencer['’]?s?)\s+(?:approval|review|sign-?off|merge)|to\s+(?:publish|merge|deploy|launch|submit))\b`,
  String.raw`\b(?:approve|approval|sign-?off|go[- ]?ahead)\s+(?:to\s+|for\s+)?(?:publish(?:ing)?|merg(?:e|ing)|deploy(?:ing|ment)?|spend(?:ing)?|increas(?:e|ing)\s+(?:ad\s+)?(?:spend|budget)|launch(?:ing)?|submi(?:t|ssion))\b`,
  String.raw`\b(?:needs?|awaiting|waiting\s+(?:on|for))\s+(?:your|owner|spencer['’]?s?)\s+(?:approval|decision|sign-?off|go[- ]?ahead|input)\b`,
  String.raw`\bblocked\s+on\s*:\s*(?:spencer|owner|your|approval|2fa|login|merge|spend|publish|budget|billing)\b`,
  String.raw`\b(?:publish|merge|deploy|spend|budget|ad\s+spend|billing|submit)\b[^.!?\n]{0,80}\?`
].join("|"), "i");

const ITERATION_ARTIFACT_PATTERNS = [
  /\b(?:opened|created|submitted|pushed|updated|filed|put\s+up|raised)\s+(?:a\s+|an\s+|the\s+|new\s+)?(?:draft\s+)?(?:pr\b|pull\s+request)\b/i,
  /\b(?:pr|pull\s+request)\s*#\d+\b/i,
  /\/pull\/\d+\b/i,
  /\b(?:committed|pushed\s+(?:a\s+|the\s+|my\s+|new\s+)?(?:branch|commit|changes?|fix|update)|commit\s+[0-9a-f]{7,40}\b)/i,
  /\b(?:created|wrote|drafted|built|implemented|shipped|prepared|launched|started|queued|generated|added|updated|published|deployed|produced)\s+(?:(?:a|an|the|\d+|several|multiple)\s+)?(?:(?:new|next|fresh|updated|additional|draft)\s+)?(?:(?:seo|blog|comparison|landing\s+page|content|ad|creative|copy|title|thumbnail|a\/b|meta|schema|pricing|campaign|email|video|script)\s+){0,2}(?:drafts?|variants?|experiments?|a\/b\s+tests?|pages?|articles?|posts?|changes?|optimizations?|patches?|schema|metadata|meta\s+tags?|rewrites?|iterations?|creatives?)\b/i,
  /\bshipped\s*:\s*(?!none\b|nothing\b|n\/a\b|no\b|0\b|-\s*$|—\s*$)[a-z0-9#/`]/i
];

const PASSIVE_METRIC_REPORT_RE = new RegExp([
  String.raw`\bnot\s+ranking\s+(?:any\s+)?(?:better|higher)\b`,
  String.raw`\brankings?\s+(?:are|is|remain|remained|look|stay(?:ed)?|still)?\s*(?:unchanged|flat|stagnant|the\s+same|not\s+improving|haven['’]?t\s+(?:improved|moved|changed))\b`,
  String.raw`\bno\s+(?:meaningful\s+|significant\s+|real\s+|measurable\s+|noticeable\s+)?(?:improvement|lift|gain|movement|change|progress|uptick)\b`,
  String.raw`\b(?:flat|unchanged|stagnant|static)\s+(?:performance|metrics?|rankings?|traffic|ctr|roas|conversions?|results?)\b`,
  String.raw`\b(?:performance|metrics?|traffic|ctr|roas|conversions?|results?)\s+(?:are|is|remain|remained|look)\s+(?:flat|unchanged|stagnant|static|the\s+same)\b`,
  String.raw`\b(?:audit|baseline(?:\s+(?:check|audit|report))?|metrics?\s+(?:check|review|pull|report|audit)|ranking\s+(?:check|report|audit)|performance\s+(?:check|audit|report)|seo\s+audit)\s+(?:is\s+)?(?:complete|completed|done|finished)\b`,
  String.raw`\bstill\s+(?:not\s+ranking|stuck\s+at|ranking\s+at\s+#?\d+|on\s+page\s+[2-9]|outside\s+(?:the\s+)?top\s+\d+)\b`,
  String.raw`\b(?:checked|reviewed|pulled|audited)\s+(?:the\s+)?(?:rankings?|metrics?|analytics|gsc|search\s+console|serps?|ad\s+performance|campaigns?)[^.\n]{0,100}\b(?:unchanged|flat|no\s+change|no\s+improvement|same\s+as|not\s+ranking|stagnant)\b`,
  String.raw`\bnothing\s+(?:has\s+)?(?:changed|improved|moved)\b`
].join("|"), "i");

const OWNER_GATE_EXCLUSION_RE = new RegExp([
  String.raw`\b(?:2fa|two[- ]factor|mfa\s+code|otp\s+code|captcha|turnstile|recaptcha|hcaptcha|verify\s+you\s+are\s+human)\b`,
  String.raw`\b(?:sso\s+login|oauth\s+(?:login|consent)|apple\s+(?:id|2fa|sign[- ]?in|login)|app\s+store\s+connect\s+(?:login|auth|2fa|sign[- ]?in)|external\s+portal\s+(?:auth|login)|manual\s+login|browser\s+login|interactive\s+login|sign\s+in\s+(?:manually|required))\b`,
  String.raw`\b(?:prod(?:uction)?\s+(?:merge|deploy(?:ment)?|release)\s+(?:gate|approval|sign-?off)|merge\s+(?:gate|approval|sign-?off)|app\s+store\s+(?:submission|review)\s+(?:approval|gate|sign-?off)|play\s+store\s+(?:submission|review)\s+(?:approval|gate|sign-?off))\b`,
  String.raw`\b(?:billing\s+(?:issue|limit|required|approval)|credit\s+card|payment\s+method|ad\s+(?:spend|budget)\s+(?:approval|increase)|spend\s+approval|upgrade\s+(?:the\s+|our\s+)?(?:plan|billing|tier)|out\s+of\s+credits)\b`,
  String.raw`\b(?:customer\s+data\s+(?:mutation|delete|deletion|migration|change)|production\s+(?:db|database)\s+(?:mutation|delete|migration|wipe))\b`,
  String.raw`\b(?:missing\s+(?:api\s+key|secret|credentials?|token|certificate|provisioning\s+profile|\.p12|\.p8)|need(?:s)?\s+(?:your|owner|spencer['’]?s?)\s+(?:api\s+key|secret|credentials?|token|password|2fa|login|approval|sign-?off|decision)|keychain\s+password|sudo\s+password|credentials?\s+(?:required|needed|missing|expired))\b`,
  String.raw`\b(?:needs?|awaiting|waiting\s+(?:on|for))\s+(?:your|owner|spencer['’]?s?)\s+(?:approval|decision|sign-?off|go[- ]?ahead|2fa|login)\b`
].join("|"), "i");

const NON_OWNER_BLOCKER_PATTERNS = [
  /\b(?:there\s+(?:was|is)\s+(?:a\s+|an\s+)?(?:[a-z0-9/_-]+\s+){0,3}blocker|hit\s+(?:a\s+|an\s+)?(?:[a-z0-9/_-]+\s+){0,3}blocker|encountered\s+(?:a\s+|an\s+)?(?:[a-z0-9/_-]+\s+){0,3}blocker|stopped\s+(?:because\s+of|due\s+to|on)\s+(?:a\s+|an\s+)?(?:[a-z0-9/_-]+\s+){0,3}(?:blocker|error|failure|issue|snag))\b/i,
  /\b(?:build|compilation|xcodebuild|swift\s+build|archive|bundle|gradle|webpack|vite|tsc)\s+(?:failed|is\s+failing|still\s+failing|errored|broke|broken)\b/i,
  /\b(?:tests?|test\s+suite|unit\s+tests?|e2e\s+tests?|ci|checks?|lint(?:er)?|typecheck)\s+(?:failed|are\s+failing|is\s+failing|still\s+failing|errored|broken)\b/i,
  /\b(?:couldn['’]?t|could\s+not|unable\s+to|failed\s+to)\s+(?:discover|find|connect\s+to|boot|launch|detect|reach|run)\s+(?:the\s+|a\s+|any\s+)?(?:device|simulator|emulator|iphone|ipad|xcode|build|tests?|script|server|tool)\b/i,
  /\b(?:tool(?:ing)?\s+(?:snag|issue|error|failure|broken)|environment\s+(?:issue|error|problem|failure)|env\s+(?:issue|error|problem)|script\s+(?:failed|error|broken)|cli\s+(?:error|snag|failure)|flaky\s+(?:test|ci|build))\b/i,
  /\bblocked\s+(?:on|by)\s+(?:a\s+|an\s+|the\s+)?(?:ci|build|script|tests?|tooling|tool|env(?:ironment)?|device|simulator|xcode|signing\s+script|dependency|flaky|timeout|network|local\s+setup)\b/i
];

const RESOLVED_CLEANLY_RE = /\b(?:fixed\s+(?:it|the\s+(?:build|test|blocker|issue|failure))|resolved\s+(?:the\s+)?(?:blocker|build|test|issue|failure)|blocker\s+(?:is\s+)?(?:resolved|cleared|fixed)|all\s+(?:\d+\s+)?tests?\s+pass(?:ed|ing)?|build\s+(?:succeeded|passed|is\s+green))\b/i;
const STILL_STUCK_RE = /\b(?:still\s+(?:failing|blocked|broken|failing\s+to)|stopping\s+here|could\s+not\s+proceed|cannot\s+proceed|unable\s+to\s+proceed|remains?\s+blocked)\b/i;

function normalizeWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function formatCharterField(value) {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeWhitespace(item)).filter(Boolean).join("; ");
  }
  if (typeof value === "string") {
    return normalizeWhitespace(value);
  }
  return "";
}

function hasAffirmativePattern(text, patterns) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    for (const re of patterns) {
      const m = re.exec(sentence);
      if (!m) continue;
      const prefix = sentence.slice(0, m.index);
      if (NEGATED_PREFIX_RE.test(prefix)) continue;
      return true;
    }
  }
  return false;
}

function isHardOwnerGateText(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (OWNER_GATE_EXCLUSION_RE.test(raw)) return true;
  if (checkHardRedLine({ title: "", body: raw, command: raw }).blocked) return true;
  return false;
}

/**
 * Detects when an agent on a `continuous_iteration` project/goal replies with
 * a passive audit or flat-metrics report without shipping any iteration
 * artifact (PR/draft/variant/commit/experiment) and without asking Spencer a
 * concrete Hard Red Line decision.
 */
export function detectPassiveMetricReport(text, charter = null) {
  if (charter && typeof charter === "object" && charter.mode && charter.mode !== "continuous_iteration") {
    return { matched: false, reason: null };
  }
  const raw = String(text ?? "").trim();
  if (raw.length < 10) return { matched: false, reason: null };

  // Never trigger if the agent is asking Spencer a concrete Red Line decision.
  if (OWNER_RED_LINE_ASK_RE.test(raw) || checkHardRedLine({ title: "", body: raw, command: raw }).blocked) {
    return { matched: false, reason: null };
  }

  // Never trigger if the agent actually created/shipped an iteration artifact.
  if (hasAffirmativePattern(raw, ITERATION_ARTIFACT_PATTERNS)) {
    return { matched: false, reason: null };
  }

  if (PASSIVE_METRIC_REPORT_RE.test(raw)) {
    return {
      matched: true,
      reason: "Passive flat-metrics / audit-only report with no shipped iteration (PR/draft/variant/commit/experiment)"
    };
  }
  return { matched: false, reason: null };
}

/**
 * Detects when an agent on a `milestone_ship` project/goal stops on a
 * non-owner engineering, tooling, build, test, or environment blocker instead
 * of exhausting safe workarounds before escalating.
 */
export function detectNonOwnerBlockerStall(text, charter = null) {
  if (charter && typeof charter === "object" && charter.mode && charter.mode !== "milestone_ship") {
    return { matched: false, reason: null };
  }
  const raw = String(text ?? "").trim();
  if (raw.length < 10) return { matched: false, reason: null };

  // Never trigger when blocked on a Hard Red Line or owner-only gate.
  if (isHardOwnerGateText(raw)) {
    return { matched: false, reason: null };
  }

  if (!hasAffirmativePattern(raw, NON_OWNER_BLOCKER_PATTERNS)) {
    return { matched: false, reason: null };
  }

  // If the agent already resolved the snag and reports green/passing without
  // remaining stuck, do not misclassify it as a blocker stall.
  if (RESOLVED_CLEANLY_RE.test(raw) && !STILL_STUCK_RE.test(raw)) {
    return { matched: false, reason: null };
  }

  return {
    matched: true,
    reason: "Stopped on a non-owner engineering/tooling/build/test/env blocker without exhausting safe workarounds"
  };
}

/**
 * Formats a compact [Project Charter: <Name> (<mode>)] header (<= 650 chars)
 * to prepend to substantive owner directives sent to worker agents.
 * Returns "" when the project has neither charter content nor a goal.
 */
export function formatCharterHeaderForWorker(project) {
  if (!project || typeof project !== "object") return "";
  const charter = project.charter && typeof project.charter === "object" ? project.charter : null;
  const objective = formatCharterField(charter?.objective || charter?.goal || project.goal);
  const strategy = formatCharterField(charter?.strategy);
  const metrics = formatCharterField(charter?.metrics || charter?.kpis);
  const safeAutonomy = formatCharterField(charter?.safeAutonomy || charter?.safe_autonomy || charter?.autonomy);
  const approvalGates = formatCharterField(charter?.approvalGates || charter?.approval_gates || charter?.gates);

  if (!objective && !strategy && !metrics && !safeAutonomy && !approvalGates) {
    return "";
  }

  const name = clampText(normalizeWhitespace(project.name || project.id || "Project"), 60);
  const mode = formatCharterField(charter?.mode);
  const titleLine = `[Project Charter: ${name}${mode ? ` (${mode})` : ""}]`;

  const lines = [titleLine];
  if (objective) lines.push(`Goal: ${clampText(objective, 140)}`);
  if (strategy) lines.push(`Strategy: ${clampText(strategy, 130)}`);
  if (metrics) lines.push(`Metrics: ${clampText(metrics, 110)}`);
  if (safeAutonomy) lines.push(`Safe autonomy: ${clampText(safeAutonomy, 110)}`);
  if (approvalGates) lines.push(`Approval gates: ${clampText(approvalGates, 110)}`);

  let out = lines.join("\n");
  if (out.length > CHARTER_HEADER_MAX_CHARS) {
    // Tighten per-line budgets proportionally before hard-clamping.
    const compact = [titleLine];
    if (objective) compact.push(`Goal: ${clampText(objective, 110)}`);
    if (strategy) compact.push(`Strategy: ${clampText(strategy, 100)}`);
    if (metrics) compact.push(`Metrics: ${clampText(metrics, 85)}`);
    if (safeAutonomy) compact.push(`Safe autonomy: ${clampText(safeAutonomy, 85)}`);
    if (approvalGates) compact.push(`Approval gates: ${clampText(approvalGates, 85)}`);
    out = clampText(compact.join("\n"), CHARTER_HEADER_MAX_CHARS);
  }
  return out;
}

function normalizeOwnerLabel(ownerName) {
  const clean = normalizeWhitespace(ownerName);
  return clean ? clampText(clean, 60) : "the owner";
}

function ownerPossessiveLabel(ownerLabel) {
  if (/s$/i.test(ownerLabel)) return `${ownerLabel}'`;
  return `${ownerLabel}'s`;
}

/**
 * Builds a charter-grounded [OpenAGI supervisor] follow-up directive to push
 * either a continuous iteration or engineering workaround exhaustion.
 */
export function buildStrategicIterationPrompt({
  projectName = null,
  charter = null,
  ownerGoal = "",
  threadTitle = "",
  reason = "",
  kind = "continuous_iteration",
  ownerName = "the owner"
} = {}) {
  const label = clampText(normalizeWhitespace(projectName || threadTitle || "this project"), 80);
  const ownerLabel = normalizeOwnerLabel(ownerName);
  const ownerPossessive = ownerPossessiveLabel(ownerLabel);
  const objective = formatCharterField(charter?.objective || charter?.goal || ownerGoal);
  const strategy = formatCharterField(charter?.strategy);
  const metrics = formatCharterField(charter?.metrics || charter?.kpis);
  const safeAutonomy = formatCharterField(charter?.safeAutonomy || charter?.safe_autonomy || charter?.autonomy);
  const approvalGates = formatCharterField(charter?.approvalGates || charter?.approval_gates || charter?.gates);

  const charterBits = [];
  if (objective) charterBits.push(`Objective: ${clampText(objective, 160)}`);
  if (strategy) charterBits.push(`Strategy: ${clampText(strategy, 140)}`);
  if (metrics) charterBits.push(`Metrics: ${clampText(metrics, 120)}`);
  if (safeAutonomy) charterBits.push(`Safe autonomy: ${clampText(safeAutonomy, 140)}`);
  if (approvalGates) charterBits.push(`Approval gates (never cross without ${ownerLabel}): ${clampText(approvalGates, 140)}`);
  const charterContext = charterBits.length ? `\n${charterBits.join("\n")}` : "";

  if (kind === "exhaust_workarounds") {
    return [
      `${SUPERVISOR_PREFIX} Blocker push for ${label}: This blocker is NOT an owner-only Red Line${reason ? ` (${clampText(reason, 140)})` : ""}.`,
      charterContext ? charterContext.trim() : null,
      `Do NOT stop on a non-owner engineering, build, test, tooling, or environment snag. Diagnose the root cause and exhaust every safe engineering workaround (alternate build/signing/test path, retry, fix failing check/logs, or isolate the broken step) before stopping.`,
      `Only escalate to ${ownerLabel} if you hit a hard owner gate (2FA/login/captcha, prod merge/deploy approval, spend/billing, external portal auth, credentials, or customer data mutation), and if so return a concrete 5-part decision brief: (1) What is blocked, (2) Workarounds already tried, (3) Exact minimal owner action needed, (4) Recommended option, (5) Impact/urgency.`
    ].filter(Boolean).join("\n");
  }

  return [
    `${SUPERVISOR_PREFIX} Continuous-iteration push for ${label}: Reporting flat or unchanged metrics is NOT completion${reason ? ` (${clampText(reason, 140)})` : ""}.`,
    charterContext ? charterContext.trim() : null,
    `Execute the next highest-leverage safe iteration now (a concrete draft, PR, ad variant, or experiment) within safe autonomy without crossing any approval gates (never publish externally, spend/increase budget, or merge to prod without ${ownerPossessive} explicit sign-off).`,
    `Return a concrete scorecard when done: (1) Tested, (2) Shipped, (3) Metric delta (up/down), (4) Next iteration or exact decision for ${ownerLabel}.`
  ].filter(Boolean).join("\n");
}

function toIso(ts) {
  const ms = typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now();
  return new Date(ms).toISOString();
}

export class HandoffWatchStore {
  constructor({ dir = null, dataDir = null, now = () => Date.now() } = {}) {
    const baseDir = dir ?? (dataDir ? path.join(dataDir, "fleet") : null);
    if (!baseDir) {
      throw new Error("HandoffWatchStore requires a dir or dataDir.");
    }
    this.dir = baseDir;
    this.file = path.join(baseDir, HANDOFF_WATCHES_FILE);
    this.now = typeof now === "function" ? now : () => Date.now();
    const saved = readJsonFile(this.file, null);
    this.watches = Array.isArray(saved?.watches) ? saved.watches : [];
    if (this._expireStaleActive(this.now())) this._save();
  }

  get(id) {
    if (!id) return null;
    return this.watches.find((w) => w?.id === id) ?? null;
  }

  getByThread(threadKey) {
    const key = String(threadKey ?? "").trim();
    if (!key) return null;
    return this.watches.find(
      (w) => w?.threadKey === key && (w.status === "awaiting_reply" || w.status === "iterating")
    ) ?? null;
  }

  list() {
    return this.watches.map((w) => ({ ...w }));
  }

  listActive() {
    if (this._expireStaleActive()) this._save();
    return this.watches
      .filter((w) => w && (w.status === "awaiting_reply" || w.status === "iterating"))
      .map((w) => ({ ...w }));
  }

  _expireStaleActive(nowMs = this.now()) {
    const activeCutoff = nowMs - MAX_ACTIVE_WATCH_AGE_MS;
    const nowIso = toIso(nowMs);
    let changed = false;
    for (const w of this.watches) {
      if (!w || (w.status !== "awaiting_reply" && w.status !== "iterating")) continue;
      const stamp = Date.parse(w.sentAt || w.createdAt || w.updatedAt || "");
      if (Number.isFinite(stamp) && stamp < activeCutoff) {
        w.status = "expired";
        w.closedReason = w.closedReason || "expired after 48h without reply";
        w.closedAt = w.closedAt || nowIso;
        w.updatedAt = nowIso;
        changed = true;
      }
    }
    return changed;
  }

  register({
    threadKey,
    projectName = null,
    charterMode = null,
    ownerGoal = "",
    baselineLastAgentAt = null,
    baselineMsgHash = null,
    maxIterationPushes = 2,
    originMessageId = null,
    threadRootId = null,
    originTextSnippet = null,
    now = null
  } = {}) {
    const cleanKey = String(threadKey ?? "").trim();
    if (!cleanKey) return null;
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : this.now();
    const nowIso = toIso(nowMs);
    const cleanGoal = clampText(redactSecrets(normalizeWhitespace(ownerGoal)), 400);
    const cleanProject = projectName ? clampText(normalizeWhitespace(projectName), 80) : null;
    const cleanMode = charterMode ? normalizeWhitespace(charterMode) : null;
    const maxPushes = Math.max(0, Math.min(5, Number.isFinite(Number(maxIterationPushes)) ? Number(maxIterationPushes) : 2));
    const cleanOriginMessageId = typeof originMessageId === "string" && originMessageId.trim()
      ? originMessageId.trim().slice(0, 200)
      : null;
    const cleanThreadRootId = typeof threadRootId === "string" && threadRootId.trim()
      ? threadRootId.trim().slice(0, 200)
      : cleanOriginMessageId;
    const cleanOriginSnippet = typeof originTextSnippet === "string" && originTextSnippet.trim()
      ? clampText(redactSecrets(normalizeWhitespace(originTextSnippet)), 160)
      : null;

    const existing = this.watches.find(
      (w) => w?.threadKey === cleanKey && (w.status === "awaiting_reply" || w.status === "iterating")
    );
    if (existing) {
      existing.projectName = cleanProject ?? existing.projectName ?? null;
      existing.charterMode = cleanMode ?? existing.charterMode ?? null;
      existing.ownerGoal = cleanGoal || existing.ownerGoal || "";
      existing.baselineLastAgentAt = baselineLastAgentAt ?? existing.baselineLastAgentAt ?? null;
      existing.baselineMsgHash = baselineMsgHash ?? existing.baselineMsgHash ?? null;
      existing.maxIterationPushes = maxPushes;
      if (cleanOriginMessageId) existing.originMessageId = cleanOriginMessageId;
      if (cleanThreadRootId) existing.threadRootId = cleanThreadRootId;
      if (cleanOriginSnippet) existing.originTextSnippet = cleanOriginSnippet;
      existing.lastReportedCardSig = null;
      existing.lastCardReportedAt = null;
      existing.status = "awaiting_reply";
      existing.iterationPushes = 0;
      existing.stallNudges = 0;
      existing.lastNudgeAt = null;
      existing.lastPushAt = null;
      existing.sentAt = nowIso;
      existing.updatedAt = nowIso;
      this._prune(nowMs);
      this._save();
      return { ...existing };
    }

    const id = `hw_${shortHash(`${cleanKey}:${nowMs}:${cleanGoal}`)}`;
    const watch = {
      id,
      threadKey: cleanKey,
      projectName: cleanProject,
      charterMode: cleanMode,
      ownerGoal: cleanGoal,
      baselineLastAgentAt: baselineLastAgentAt ?? null,
      baselineMsgHash: baselineMsgHash ?? null,
      originMessageId: cleanOriginMessageId,
      threadRootId: cleanThreadRootId,
      originTextSnippet: cleanOriginSnippet,
      lastReportedCardSig: null,
      lastCardReportedAt: null,
      maxIterationPushes: maxPushes,
      iterationPushes: 0,
      stallNudges: 0,
      lastNudgeAt: null,
      lastPushAt: null,
      status: "awaiting_reply",
      reportedSummary: null,
      reportedAt: null,
      closedReason: null,
      closedAt: null,
      sentAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    this.watches.push(watch);
    this._prune(nowMs);
    this._save();
    return { ...watch };
  }

  update(id, patch = {}, now = null) {
    const watch = this.get(id);
    if (!watch) return null;
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : this.now();
    Object.assign(watch, patch, { updatedAt: toIso(nowMs) });
    this._prune(nowMs);
    this._save();
    return { ...watch };
  }

  markReported(id, summary = "", now = null) {
    const watch = this.get(id);
    if (!watch) return null;
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : this.now();
    const nowIso = toIso(nowMs);
    watch.status = "reported";
    watch.reportedSummary = clampText(redactSecrets(normalizeWhitespace(summary)), 400);
    watch.reportedAt = nowIso;
    watch.updatedAt = nowIso;
    this._prune(nowMs);
    this._save();
    return { ...watch };
  }

  markClosed(id, reason = "", now = null) {
    const watch = this.get(id);
    if (!watch) return null;
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : this.now();
    const nowIso = toIso(nowMs);
    watch.status = "closed";
    watch.closedReason = clampText(redactSecrets(normalizeWhitespace(reason)), 240);
    watch.closedAt = nowIso;
    watch.updatedAt = nowIso;
    this._prune(nowMs);
    this._save();
    return { ...watch };
  }

  _prune(nowMs = this.now()) {
    this._expireStaleActive(nowMs);
    const cutoff = nowMs - WATCH_RETENTION_MS;
    this.watches = this.watches.filter((w) => {
      if (!w) return false;
      const active = w.status === "awaiting_reply" || w.status === "iterating";
      if (active) return true;
      const stamp = Date.parse(w.updatedAt || w.createdAt || "");
      return !Number.isFinite(stamp) || stamp >= cutoff;
    });
    if (this.watches.length > MAX_WATCHES) {
      const active = this.watches.filter((w) => w.status === "awaiting_reply" || w.status === "iterating");
      const inactive = this.watches
        .filter((w) => w.status !== "awaiting_reply" && w.status !== "iterating")
        .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
      const inactiveBudget = Math.max(0, MAX_WATCHES - active.length);
      this.watches = [...active.slice(-MAX_WATCHES), ...inactive.slice(0, inactiveBudget)];
    }
  }

  _save() {
    ensureDir(path.dirname(this.file));
    writeJsonAtomic(this.file, { version: 1, watches: this.watches }, 0o600);
  }
}

/**
 * Pure closed-loop decision function for an active handoff watch.
 * Returns one of:
 *   - { action: "wait" }
 *   - { action: "stall_nudge", prompt }
 *   - { action: "report_stalled", message }
 *   - { action: "push_iteration", kind, prompt, reason }
 *   - { action: "report_outcome", message, summary }
 */
export function evaluateHandoffWatch({ watch, thread = null, project = null, ownerName = "the owner", now = Date.now() } = {}) {
  if (!watch || (watch.status !== "awaiting_reply" && watch.status !== "iterating")) {
    return { action: "wait" };
  }

  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : (Date.parse(now) || Date.now());
  if (thread?.archived === true) {
    return { action: "close_archived", reason: "watched thread archived" };
  }

  const label = cleanSessionLabel(
    project?.name || watch.projectName || thread?.title || thread?.workspace || "Workstream",
    "Workstream",
    72
  );

  // Surface live interactive question cards or permission prompts immediately —
  // even while the underlying agent is still "running" or before a new prose
  // reply arrives — and never fire stall nudges while waiting on the owner.
  const pendingCard = thread?.meta?.pendingCard;
  const pendingCardItems = Array.isArray(pendingCard?.items) ? pendingCard.items.filter(Boolean) : [];
  if (pendingCardItems.length > 0) {
    const itemSigs = pendingCardItems.map((it) => `${it?.itemId ?? ""}|${it?.question ?? ""}|${(Array.isArray(it?.options) ? it.options : []).join(",")}`);
    const cardSig = `card:${shortHash(`${pendingCard.cardId ?? ""}:${pendingCard.requestId ?? ""}:${itemSigs.join("||")}`)}`;
    if (watch.lastReportedCardSig === cardSig) {
      return { action: "wait" };
    }
    const lines = [
      `**${label} — needs your input**`
    ];
    for (let i = 0; i < pendingCardItems.length; i += 1) {
      const item = pendingCardItems[i];
      const qText = clampText(redactSecrets(normalizeWhitespace(item?.question || item?.header || "Owner decision")), 260);
      lines.push(pendingCardItems.length > 1 ? `${i + 1}. ${qText}` : qText);
      const opts = Array.isArray(item?.options)
        ? item.options.map((o) => clampText(redactSecrets(normalizeWhitespace(o)), 80)).filter(Boolean)
        : [];
      if (opts.length > 0) {
        lines.push(`   Options: ${opts.map((o, idx) => `${idx + 1}. ${o}`).join(" | ")}`);
      }
    }
    lines.push("", "**How to answer:** Reply here with your choice (or tap it in **Needs You**).");
    const summary = clampText(
      `${label} asked: ${pendingCardItems.map((it) => normalizeWhitespace(it?.question || it?.header || "")).filter(Boolean).join(" / ")}`,
      240
    );
    return { action: "report_question_card", cardSig, message: lines.join("\n"), summary };
  }

  const pendingPermission = thread?.meta?.pendingPermission;
  if (pendingPermission && typeof pendingPermission === "object") {
    const cardSig = `perm:${shortHash(`${pendingPermission.id ?? ""}:${pendingPermission.name ?? ""}:${pendingPermission.title ?? ""}:${pendingPermission.command ?? pendingPermission.description ?? ""}`)}`;
    if (watch.lastReportedCardSig === cardSig) {
      return { action: "wait" };
    }
    const permTitle = clampText(redactSecrets(normalizeWhitespace(pendingPermission.title || pendingPermission.name || "Permission requested")), 180);
    const permDetail = clampText(redactSecrets(normalizeWhitespace(pendingPermission.command || pendingPermission.description || "")), 240);
    const actions = Array.isArray(pendingPermission.actions)
      ? pendingPermission.actions.map((a) => clampText(redactSecrets(normalizeWhitespace(a?.label ?? "")), 60)).filter(Boolean)
      : [];
    const lines = [
      `**${label} — needs your approval**`,
      `${permTitle}${permDetail ? ` — \`${permDetail}\`` : ""}`,
      ...(actions.length > 0 ? [`**How to answer:** Reply with your choice (${actions.join(" / ")}) or tap it in **Needs You**.`] : ["**How to answer:** Reply here or approve it in **Needs You**."])
    ];
    const summary = clampText(`${label} needs approval: ${permTitle}`, 240);
    return { action: "report_question_card", cardSig, message: lines.join("\n"), summary };
  }

  const agentStatus = String(thread?.agentStatus ?? "").toLowerCase();
  const refSentMs = Date.parse(watch.lastPushAt || watch.sentAt || watch.createdAt || "") || nowMs;
  const elapsedSinceSendMs = Math.max(0, nowMs - refSentMs);
  const lastNudgeMs = Date.parse(watch.lastNudgeAt || "") || 0;
  const stallNudges = Number(watch.stallNudges ?? 0);

  const replyText = String(thread?.lastAgentFull || thread?.lastAgentTail || thread?.lastAgentText || "").trim();
  const currentAgentAtMs = Date.parse(thread?.lastAgentAt ?? "") || 0;
  const lastActivityAtMs = Date.parse(thread?.lastActivityAt ?? "") || 0;
  const baselineAgentAtMs = Date.parse(watch.baselineLastAgentAt ?? "") || 0;
  const replyHash = replyText ? shortHash(replyText) : null;

  if (agentStatus === "running") {
    const latestProgressMs = Math.max(
      currentAgentAtMs > refSentMs ? currentAgentAtMs : 0,
      lastActivityAtMs > refSentMs ? lastActivityAtMs : 0
    );
    const silentRunningMs = latestProgressMs > 0 ? Math.max(0, nowMs - latestProgressMs) : elapsedSinceSendMs;
    if (silentRunningMs < STALL_REPORT_MS) {
      return { action: "wait" };
    }
  }

  const hasNewReply = Boolean(replyText) && (
    (currentAgentAtMs > 0 && baselineAgentAtMs > 0 && currentAgentAtMs > baselineAgentAtMs)
    || (currentAgentAtMs > 0 && baselineAgentAtMs === 0 && currentAgentAtMs > refSentMs)
    || (Boolean(watch.baselineMsgHash) && Boolean(replyHash) && replyHash !== watch.baselineMsgHash && (currentAgentAtMs === 0 || currentAgentAtMs >= baselineAgentAtMs))
  );

  const goalSnippet = clampText(redactSecrets(watch.ownerGoal || thread?.title || "the assigned directive"), 160);

  // The fleet recovery policy owns provider retries, backoff and failover.
  // A diagnostic must neither close the watch nor trigger a second send.
  if (thread?.error || agentStatus === "error" || isWorkerFailure(replyText)) {
    return { action: "wait" };
  }

  // Streaming introductions and checks promised in the future are not
  // delivery receipts. Leave the existing bounded stall timer in charge.
  const progressOnly = /^(?:I['’]ll|I will|I['’]m going to|Let me)\s+(?:first\s+)?(?:check|look|inspect|review|verify|investigate|trace|compare|run|try|start|test|find|pull|read|audit|pick up)\b/i.test(replyText)
    && replyText.length <= 480 && !/[.!?]\s+\S/.test(replyText)
    && !isHardOwnerGateText(replyText) && !OWNER_RED_LINE_ASK_RE.test(replyText);
  if (!hasNewReply || progressOnly) {
    if (agentStatus === "waiting" || thread?.meta?.blockedOnOwner) return { action: "wait" };
    const maxStallNudges = Math.max(1, Number.isFinite(Number(watch.maxStallNudges)) ? Number(watch.maxStallNudges) : MAX_STALL_NUDGES);
    if (
      stallNudges < maxStallNudges
      && elapsedSinceSendMs >= STALL_NUDGE_MS
      && (lastNudgeMs === 0 || (nowMs - lastNudgeMs) >= STALL_NUDGE_MS)
    ) {
      const prompt = `${SUPERVISOR_PREFIX} Status check on ${label}: ${progressOnly ? "Only a planned check was received" : "No reply received"} for "${goalSnippet}" after ${Math.round(elapsedSinceSendMs / 60_000)}m. Check what already completed, continue unfinished authorized steps using safe alternatives, and report evidence or an exact blocker. Respect the original scope and approvals; do not repeat external actions.`;
      return { action: "stall_nudge", prompt };
    }
    const elapsedAfterNudgeMs = lastNudgeMs > 0 ? Math.max(0, nowMs - lastNudgeMs) : elapsedSinceSendMs;
    if (
      stallNudges >= maxStallNudges
      && elapsedSinceSendMs >= STALL_REPORT_MS
      && (lastNudgeMs === 0 || elapsedAfterNudgeMs >= STALL_REPORT_MIN_AFTER_NUDGE_MS)
    ) {
      const minutesSilent = Math.round(elapsedSinceSendMs / 60_000);
      const nudgeStatusNote = watch.lastNudgeStatus && !["sent", "queued", "delivered"].includes(String(watch.lastNudgeStatus).toLowerCase())
        ? ` (nudge delivery ${watch.lastNudgeStatus})`
        : "";
      const message = [
        `**${label} — stalled (${minutesSilent}m)**`,
        "",
        `Asked: ${goalSnippet}. It ${progressOnly ? "only promised a check" : "hasn't replied"} after ${stallNudges === 1 ? "1 nudge" : `${stallNudges} nudges`}${nudgeStatusNote}.`,
        "",
        "**How to answer:** Reply **\"retry\"** to push it again, or tell me to reassign it."
      ].join("\n");
      return { action: "report_stalled", message };
    }
    return { action: "wait" };
  }

  // Worker has replied — evaluate whether to push an iteration / workaround or report outcome.
  const charter = project?.charter ?? (watch.charterMode ? { mode: watch.charterMode } : null);
  const effectiveMode = charter?.mode || watch.charterMode || null;
  const maxPushes = Number.isFinite(Number(watch.maxIterationPushes)) ? Number(watch.maxIterationPushes) : 2;
  const iterationPushes = Number(watch.iterationPushes ?? 0);

  if (iterationPushes < maxPushes) {
    const allowContinuous = effectiveMode === "continuous_iteration"
      || (!effectiveMode && CONTINUOUS_GOAL_HINT_RE.test(watch.ownerGoal || ""));
    if (allowContinuous) {
      const passive = detectPassiveMetricReport(replyText, charter?.mode ? charter : { ...(charter ?? {}), mode: "continuous_iteration" });
      if (passive.matched) {
        const prompt = buildStrategicIterationPrompt({
          projectName: project?.name || watch.projectName,
          charter,
          ownerGoal: watch.ownerGoal,
          threadTitle: thread?.title || watch.threadKey,
          reason: passive.reason,
          kind: "continuous_iteration",
          ownerName
        });
        return {
          action: "push_iteration",
          kind: "continuous_iteration",
          prompt,
          reason: passive.reason
        };
      }
    }

    const allowMilestone = effectiveMode === "milestone_ship" || !effectiveMode;
    if (allowMilestone) {
      const blocker = detectNonOwnerBlockerStall(replyText, charter?.mode ? charter : { ...(charter ?? {}), mode: "milestone_ship" });
      if (blocker.matched) {
        const prompt = buildStrategicIterationPrompt({
          projectName: project?.name || watch.projectName,
          charter,
          ownerGoal: watch.ownerGoal,
          threadTitle: thread?.title || watch.threadKey,
          reason: blocker.reason,
          kind: "exhaust_workarounds",
          ownerName
        });
        return {
          action: "push_iteration",
          kind: "exhaust_workarounds",
          prompt,
          reason: blocker.reason
        };
      }
    }
  }

  const replyExcerpt = truncateAtSentence(stripTableAndPlumbing(replyText), 320);
  const ownerGate = isHardOwnerGateText(replyText) || OWNER_RED_LINE_ASK_RE.test(replyText);
  const headline = ownerGate
    ? `**${label} — needs your decision**`
    : `**${label} — update**`;
  const summary = clampText(
    `${label}: ${ownerGate ? "needs owner decision — " : ""}${replyExcerpt}`,
    280
  );
  const lines = [
    headline,
    "",
    replyExcerpt || "Finished its latest turn."
  ];
  if (ownerGate) {
    lines.push("", "**How to answer:** Reply here with your call.");
  }
  return {
    action: "report_outcome",
    message: lines.join("\n"),
    summary
  };
}
