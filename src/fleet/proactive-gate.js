// Context-aware, agent-judged gate for proactive Supervisor chat updates.
// Prevents mechanical check-in spam, cross-node duplicate blasts, contradictory
// closed-goal alerts, and tone-deaf follow-ups by running deterministic
// deduplication + cooldown + cadence checks first, then letting the Supervisor
// agent evaluate recent conversation history to decide whether an update is
// genuinely useful right now and how to phrase it.

import { clampText, clampTextLines, redactSecrets, shortHash } from "./contracts.js";
import { effectiveCheckinCooldownMs } from "./preferences.js";
import { isQuietHour } from "./notify.js";
export { isClosedOrContradictoryDecision } from "./decision-context.js";

const LEGACY_PROACTIVE_PREFIX_RE = /^\s*\*\*(?:Supervisor check-in|Post-send verification)\b/i;
const FOLLOW_THROUGH_PREFIX_RE = /^\s*\*\*Post-send verification\b/i;
export const REWRITE_ONLY_KINDS = new Set([
  "follow_through_verification",
  "handoff-watch-result",
  "handoff-watch-question-card",
  "agent_question_card"
]);
const CRITICAL_DECISION_KINDS = new Set(["ready", "merge", "risky", "prompt", "infra", "storage", "self-fix", "urgent-project"]);
const HUB_DEDUPE_TTL_MS = 4 * 60 * 60_000;
const REVIEW_ERROR_BACKOFF_MS = 5 * 60_000;
const MAX_TRACKED_KEYS = 400;

export function isProactiveSupervisorText(text) {
  return LEGACY_PROACTIVE_PREFIX_RE.test(String(text ?? ""));
}

export function isProactiveSupervisorMessage(message) {
  if (!message || typeof message !== "object") return false;
  if (message.metadata?.proactive === true || message.proactive === true) return true;
  if (message.role !== "assistant") return false;
  return isProactiveSupervisorText(message.content ?? message.text ?? "");
}

// The owner's newest Supervisor-chat message still has no real answer
// (nothing yet, or only a failed turn) and was sent within holdMs. A
// proactive notice posted now reads as the reply to that command (on
// 2026-12-03 a Sales follow-through notice landed 54 s after an owner's
// #10523 command failed, in place of its result), so it is deferred and the
// fleet posts it later.
export const OWNER_COMMAND_HOLD_MS = 10 * 60_000;

export function ownerCommandAwaitingAnswer(messages = [], { nowMs = Date.now(), holdMs = OWNER_COMMAND_HOLD_MS } = {}) {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      const ts = Date.parse(String(m.createdAt ?? m.at ?? m.timestamp ?? ""));
      return Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts < holdMs;
    }
    if (m.role !== "assistant" || isProactiveSupervisorMessage(m)) continue;
    // A failed turn is not an answer; any other reply is.
    if ((m.metadata?.status ?? m.status) !== "failed") return false;
  }
  return false;
}

export function isProactiveCheckinMessage(message) {
  if (!isProactiveSupervisorMessage(message)) return false;
  const kind = message.metadata?.proactiveMeta?.kind ?? message.proactiveMeta?.kind ?? null;
  if (kind === "follow_through_verification") return false;
  if (FOLLOW_THROUGH_PREFIX_RE.test(String(message.content ?? message.text ?? ""))) return false;
  return true;
}

// A decision check-in specifically ("Supervisor check-in: N decisions need
// you"), by its stored kind or, for a copy that lost its metadata, by the
// header code always writes.
export function isDecisionCheckinMessage(message) {
  if (!isProactiveSupervisorMessage(message)) return false;
  const kind = message.metadata?.proactiveMeta?.kind ?? message.proactiveMeta?.kind ?? null;
  return kind === "proactive_supervisor_delta" || /^\s*\*\*Supervisor check-in\b/i.test(String(message.content ?? message.text ?? ""));
}

export function latestProactiveMessageAtMs(messages = [], { nowMs = Date.now() } = {}) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  let latest = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!isProactiveCheckinMessage(m)) continue;
    const ts = Date.parse(String(m.createdAt ?? m.at ?? m.timestamp ?? ""));
    if (Number.isFinite(ts) && ts <= nowMs + 60_000 && ts > latest) {
      latest = ts;
    }
  }
  return latest;
}

export function countUnansweredProactiveMessages(messages = [], { lastOwnerAckAtMs = 0, resolvedDecisionKeys = null } = {}) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  const ackMs = Number.isFinite(Number(lastOwnerAckAtMs)) && Number(lastOwnerAckAtMs) > 0 ? Number(lastOwnerAckAtMs) : 0;
  const resolvedSet = resolvedDecisionKeys instanceof Set ? resolvedDecisionKeys : null;
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") break;
    if (ackMs > 0) {
      const ts = Date.parse(String(m.createdAt ?? m.at ?? m.timestamp ?? ""));
      if (Number.isFinite(ts) && ts <= ackMs) break;
    }
    if (isProactiveCheckinMessage(m)) {
      const dKeys = m.metadata?.proactiveMeta?.decisionKeys ?? m.proactiveMeta?.decisionKeys;
      if (resolvedSet && Array.isArray(dKeys) && dKeys.length > 0 && dKeys.every((k) => resolvedSet.has(k))) {
        continue;
      }
      count += 1;
    }
  }
  return count;
}

function normalizeIdentityText(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Collapses duplicate open decisions within a single digest (e.g. two failed-over
// or cloned sessions with the exact same project title or PR ref) so the owner
// never receives back-to-back copies of the same item in one message.
export function dedupeDecisionDeltas(deltas = [], contextFor = () => null) {
  if (!Array.isArray(deltas) || deltas.length <= 1) return Array.isArray(deltas) ? [...deltas] : [];
  const seenPr = new Set();
  const seenTitleDecision = new Set();
  const kept = [];
  for (const delta of deltas) {
    const q = delta?.question;
    if (!q) continue;
    const ctx = contextFor(q) ?? null;
    const prRef = String(q.prRef ?? "").trim().toLowerCase();
    const normTitle = normalizeIdentityText(ctx?.itemName || q.title || "");
    const normDecision = normalizeIdentityText(ctx?.decision || q.askedAs?.title || q.title || "");
    const prKey = prRef ? `pr:${prRef}:${q.kind === "prompt" ? "prompt" : "decision"}` : null;
    const titleKey = normTitle ? `title:${normTitle}:${normDecision.slice(0, 80)}` : null;
    const titleOnlyKey = normTitle && prRef ? `titlepr:${normTitle}:${prRef}` : null;
    if ((prKey && seenPr.has(prKey)) || (titleKey && seenTitleDecision.has(titleKey)) || (titleOnlyKey && seenPr.has(titleOnlyKey))) {
      continue;
    }
    if (prKey) seenPr.add(prKey);
    if (titleKey) seenTitleDecision.add(titleKey);
    if (titleOnlyKey) seenPr.add(titleOnlyKey);
    kept.push(delta);
  }
  return kept;
}

function extractJsonObject(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRealConfiguredProvider(provider) {
  if (!provider || typeof provider.generate !== "function") return false;
  if (typeof provider.isConfigured === "function" && !provider.isConfigured()) return false;
  const ctorName = String(provider.constructor?.name ?? "");
  if (ctorName === "DeterministicModelProvider" || ctorName === "NoneProvider") return false;
  if (provider.name === "deterministic" || provider.name === "none") return false;
  return true;
}

function formatRecentConversationForReview(messages = [], maxMessages = 10, maxChars = 4800, { ownerName = "Owner", assistantName = "Supervisor" } = {}) {
  const visible = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && ["user", "assistant"].includes(m.role) && typeof (m.content ?? m.text) === "string")
    .slice(-maxMessages);
  if (!visible.length) return "(no prior messages in this chat)";
  const lines = visible.map((m) => {
    const tag = m.role === "user"
      ? ownerName
      : (isProactiveSupervisorMessage(m) ? `${assistantName} (prior proactive update)` : assistantName);
    const stamp = typeof (m.createdAt ?? m.at) === "string" ? ` [${String(m.createdAt ?? m.at).slice(11, 16)}Z]` : "";
    return `${tag}${stamp}: ${clampText(redactSecrets(String(m.content ?? m.text)), 520)}`;
  });
  return lines.join("\n").slice(-maxChars);
}

// Runs a lightweight, zero-tool judgment pass through the Supervisor assistant
// so proactive follow-ups are actually thought through against recent
// conversation context instead of blindly blasting mechanical templates.
export async function reviewProactiveUpdateWithAgent({
  candidateText,
  sourceText = null,
  kind = "proactive_supervisor_delta",
  decisionKeys = [],
  recentMessages = [],
  preferences = {},
  modelProvider = null,
  judgeFn = null,
  failClosed = false,
  rewriteOnly = false,
  ownerName = null,
  assistantName = null
} = {}) {
  const cleanCandidate = String(candidateText ?? "").trim();
  if (!cleanCandidate) return { send: false, reason: "empty", agentReviewed: false };
  const isFollowThrough = kind === "follow_through_verification";
  const forceRewriteOnly = Boolean(rewriteOnly) || REWRITE_ONLY_KINDS.has(kind);
  const preserveDecision = kind === "proactive_supervisor_delta" && decisionKeys.length > 0;
  const strictFailClosed = Boolean(failClosed) && !isFollowThrough && !forceRewriteOnly;

  if (typeof judgeFn === "function") {
    let verdict;
    try {
      verdict = await judgeFn({
        candidateText: cleanCandidate,
        kind,
        decisionKeys,
        recentMessages: preserveDecision ? recentMessages.filter((m) => !isProactiveSupervisorMessage(m)) : recentMessages,
        preferences
      });
    } catch {
      return isFollowThrough
        ? { send: true, text: cleanCandidate, reason: "judge_error_fallback", agentReviewed: false }
        : { send: false, deferred: true, reason: "agent_review_error", agentReviewed: false };
    }
    if (!verdict || typeof verdict !== "object") {
      return strictFailClosed
        ? { send: false, deferred: true, reason: "unparseable_agent_verdict", agentReviewed: false }
        : { send: true, text: cleanCandidate, reason: "judge_default", agentReviewed: true };
    }
    if (verdict.send === false) {
      return {
        send: false,
        ...(verdict.deferred === true ? { deferred: true } : {}),
        reason: clampText(String(verdict.reason ?? "suppressed_by_agent"), 180),
        agentReviewed: true
      };
    }
    const composed = !preserveDecision && typeof verdict.message === "string" && verdict.message.trim()
      ? clampTextLines(redactSecrets(verdict.message.trim()), 6000)
      : cleanCandidate;
    return {
      send: true,
      text: composed,
      reason: clampText(String(verdict.reason ?? "approved_by_agent"), 180),
      agentReviewed: true
    };
  }

  if (!isRealConfiguredProvider(modelProvider)) {
    if (strictFailClosed) {
      return { send: false, deferred: true, reason: "no_live_model_provider", agentReviewed: false };
    }
    return { send: true, text: cleanCandidate, reason: "no_live_model_provider", agentReviewed: false };
  }

  const cadence = preferences?.cadence ?? "balanced";
  const formatPref = typeof preferences?.checkinFormat === "string" && preferences.checkinFormat.trim()
    ? preferences.checkinFormat.trim()
    : null;
  const owner = String(ownerName ?? "").trim() || "the owner";
  const ownerPossessive = owner === "the owner" ? "the owner's" : `${owner}'s`;
  const assistant = String(assistantName ?? "").trim() || "OpenAGI Supervisor";
  const recentHistory = formatRecentConversationForReview(preserveDecision ? recentMessages.filter((m) => !isProactiveSupervisorMessage(m)) : recentMessages, 10, 4800, {
    ownerName: owner === "the owner" ? "Owner" : owner,
    assistantName: assistant
  });

  const instructions = forceRewriteOnly
    ? [
        `You are ${assistant}, ${ownerPossessive} sharp human chief of staff texting a busy founder.`,
        "You have ZERO tools on this turn. Your job is to ALWAYS deliver this update (never suppress it) rewritten as crisp, plain-English human copy.",
        "Hard formatting rules:",
        "- NEVER use robotic labels like 'Post-send verification', 'Handoff update', 'Session:', 'Action card:', 'What happened:', 'Directive:', or 'Limits I set:'.",
        "- NEVER paste raw internal IDs (no `paseo:srv_...`, `coding:...`, `fq_...`, `act_...`, `chat_...`, or UUIDs).",
        "- NEVER paste or flatten Markdown tables (`| col | col |`); distill the real takeaway or verdicts into 1-3 crisp plain-English lines.",
        "- NEVER cut off mid-sentence.",
        `- You are messaging ${owner} DIRECTLY in second person ('you'/'your'). NEVER refer to ${owner} in the third person and NEVER say 'loop ${owner} in' or 'it's ${owner}'s call, you may want to...'.`,
        "- ALWAYS put a blank line (\\n\\n) after the bold headline, before **Decision:**, and before **How to answer:**. Keep body text crisp (2-4 short sentences or bullets max — never one giant unbroken paragraph).",
        "Structure (keep it tight — ideally 2-6 short lines total):",
        "1. Bold headline naming the workstream + plain outcome (e.g. '**Defense Chronicles (#45) — ready to merge**' or '**Ads checkup — done**').",
        "2. 1-3 plain lines with what actually happened, changed, or is blocked (only facts and PR/CI verdict that matter).",
        `3. If ${owner} needs to decide or do anything, end with a crisp '**How to answer:**' (or '**Next:**') line telling them plainly what to do and the exact short words to reply with. If nothing is needed, say nothing is needed or omit.`,
        "Respond with ONLY valid JSON: {\"send\": true, \"reason\": \"humanized\", \"message\": \"final concise markdown message with real \\n newlines\"}."
      ].join("\n")
    : [
        `You are ${assistant}, ${ownerPossessive} OpenAGI Supervisor agent, deciding whether to proactively interrupt ${owner} in Supervisor chat with a candidate update.`,
        "You have ZERO tools on this turn. Think carefully about usefulness and context awareness before sending anything.",
        "Suppress the update (`\"send\": false`) if ANY of these are true:",
        `1. You already sent ${owner} essentially the same update, decision, or project/PR blocker recently in the conversation history.`,
        `2. ${owner === "the owner" ? "The owner" : owner} recently told you to stop, mute, pause, or ignore updates on this project/topic or in general.`,
        "3. The candidate contradicts itself (e.g. says the goal is already closed/done/merged while asking for a decision, or reports a normal finished turn as an owner blocker).",
        `4. It adds no actionable new information that warrants interrupting ${owner} right now.`,
        `Approve (\`"send": true\`) ONLY if there is a genuinely new, concrete, actionable decision or real failure ${owner} needs to know about right now.`,
        cadence === "quiet_until_ready"
          ? "Cadence is quiet_until_ready: include ONLY merge-ready PRs, tool permission prompts, or hard infra/storage blockers — drop routine check-ins, and suppress if nothing critical remains."
          : null,
        preserveDecision
          ? "Judge only whether to send this exact decision record. The application will preserve its wording, evidence, options and recommendation."
          : formatPref
          ? `When sending, strictly follow ${ownerPossessive} saved update format preference (use real Markdown line breaks and blank lines between headings, sections, and numbered items — never collapse items into a single line): ${formatPref}`
          : `When sending, write a crisp, human, context-aware Markdown update using real line breaks and blank lines (always put \\n\\n after the bold headline, before **Decision:**, and before **How to answer:**; never one giant unbroken paragraph). Message ${owner} directly in second person — NEVER refer to ${owner} in the third person or say 'loop ${owner} in'. Never dump raw internal IDs (\`paseo:srv_...\`, \`fq_...\`, UUIDs) or pipe-flattened Markdown tables, and always end with a clear plain-English 'How to answer' line when the owner needs to decide.`,
        "Respond with ONLY valid JSON: {\"send\": true|false, \"reason\": \"short explanation\", \"message\": \"final markdown message with real \\n newlines when send is true\"}."
      ].filter(Boolean).join("\n");

  const rewriteSource = forceRewriteOnly && typeof sourceText === "string" && sourceText.trim()
    ? sourceText.trim()
    : cleanCandidate;
  const input = forceRewriteOnly
    ? [
        `Update kind: ${kind}`,
        "",
        "Recent Supervisor conversation (for tone and context):",
        recentHistory,
        "",
        "Raw update/source to rewrite into plain English for the owner:",
        clampTextLines(rewriteSource, 3200)
      ].join("\n")
    : [
        `Current cadence preference: ${cadence}`,
        `Update kind: ${kind}`,
        "",
        "Recent Supervisor conversation (oldest to newest):",
        recentHistory,
        "",
        "Candidate proactive update to evaluate:",
        clampTextLines(cleanCandidate, 5500)
      ].join("\n");

  // modelCalled: the provider request went out, whatever came back (the
  // usage meter counts it; a bad or missing verdict was still spent).
  try {
    const result = await modelProvider.generate({
      input,
      instructions,
      messages: [],
      tools: [],
      task: "plan",
      agent: { id: "supervisor-proactive-gate", name: assistant }
    });
    const parsed = extractJsonObject(result?.text ?? "");
    if (forceRewriteOnly) {
      const composed = parsed && typeof parsed.message === "string" && parsed.message.trim().length >= 20
        ? clampTextLines(redactSecrets(parsed.message.trim()), 6000)
        : cleanCandidate;
      return {
        send: true,
        text: composed,
        reason: parsed?.message ? "humanized_by_agent" : "rewrite_fallback",
        agentReviewed: Boolean(parsed?.message),
        modelCalled: true
      };
    }
    if (!parsed || typeof parsed.send !== "boolean") {
      if (!isFollowThrough) {
        return { send: false, deferred: true, reason: "unparseable_agent_verdict", agentReviewed: false, modelCalled: true };
      }
      return { send: true, text: cleanCandidate, reason: "unparseable_agent_verdict", agentReviewed: false, modelCalled: true };
    }
    if (!parsed.send) {
      return {
        send: false,
        reason: clampText(String(parsed.reason ?? "suppressed_by_agent"), 180),
        agentReviewed: true,
        modelCalled: true
      };
    }
    const composed = !preserveDecision && typeof parsed.message === "string" && parsed.message.trim().length >= 20
      ? clampTextLines(redactSecrets(parsed.message.trim()), 6000)
      : cleanCandidate;
    return {
      send: true,
      text: composed,
      reason: clampText(String(parsed.reason ?? "approved_by_agent"), 180),
      agentReviewed: true,
      modelCalled: true
    };
  } catch {
    if (forceRewriteOnly) {
      return { send: true, text: cleanCandidate, reason: "rewrite_error_fallback", agentReviewed: false, modelCalled: true };
    }
    if (!isFollowThrough) {
      return { send: false, deferred: true, reason: "agent_review_error", agentReviewed: false, modelCalled: true };
    }
    return { send: true, text: cleanCandidate, reason: "agent_review_error_fallback", agentReviewed: false, modelCalled: true };
  }
}

function contentFingerprint(text) {
  const norm = String(text ?? "")
    .toLowerCase()
    .replace(/\b\d+\s*(?:min|mins|minutes?|h|hr|hrs|hours?|s|sec|secs|seconds?)\b/g, "#")
    .replace(/\b(?:new|changed):/g, "item:")
    .replace(/[^a-z0-9#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return shortHash(norm);
}

// Single-hub gate for proactive appends arriving at the main daemon (whether
// from local FleetSupervisor or from paired nodes like buildbot3 / spencer-mac).
// Enforces cadence, cross-node dedupe, global cooldown, and agent judgment in
// one place so multiple paired nodes can never flood the shared chat.
export function createHubProactiveGuard({
  getPreferences = () => ({}),
  getRecentMessages = () => [],
  getModelProvider = () => null,
  judgeProactiveUpdate = null,
  getLastPostedAtMs = null,
  getLastOwnerAckAtMs = null,
  getResolvedDecisionKeys = null,
  getQuietHours = null,
  getTimeZone = null,
  getMaxUnansweredProactive = null,
  failClosed = false,
  onPosted = null,
  now = () => Date.now()
} = {}) {
  let lastPostedAtMs = 0;
  let lastOwnerAckAtMs = 0;
  let lastReviewFailureAtMs = 0;
  let evalChain = Promise.resolve();
  const recentFingerprints = new Map();
  const recentDecisionTokens = new Map();
  // Which of the tracked fingerprints and tokens reached the chat, as
  // opposed to being voted down: a duplicate of a posted check-in is already
  // in front of the owner, a duplicate of a suppressed one is not.
  const posted = new Set();

  const forget = (map, key) => { map.delete(key); posted.delete(key); };
  const prune = (nowMs) => {
    for (const [k, at] of recentFingerprints) {
      if (nowMs - at >= HUB_DEDUPE_TTL_MS) forget(recentFingerprints, k);
    }
    for (const [k, at] of recentDecisionTokens) {
      if (nowMs - at >= HUB_DEDUPE_TTL_MS) forget(recentDecisionTokens, k);
    }
    while (recentFingerprints.size > MAX_TRACKED_KEYS) {
      forget(recentFingerprints, recentFingerprints.keys().next().value);
    }
    while (recentDecisionTokens.size > MAX_TRACKED_KEYS) {
      forget(recentDecisionTokens, recentDecisionTokens.keys().next().value);
    }
  };

  // Cadence, quiet hours, the cooldown and the cap on unanswered check-ins
  // do not apply to a post-send verification notice on an owner-directed
  // watch: a one-shot truth report, resolved once the watch settles.
  const bypassesCooldown = (kind, skipCooldown) => skipCooldown === true || kind === "follow_through_verification";

  // The reasons a post is not sent, or must wait, that need no model and do
  // not depend on its wording: check-ins off, the owner's own command still
  // unanswered, the quiet cadence, quiet hours, and the cap on unanswered
  // check-ins. evaluate() applies them first; precheck() answers from the
  // same code, so a caller can ask before it spends a model turn on a post
  // these would stop. Returns the refusal (or null) and the chat it read.
  const standingRefusal = ({ kind, decisionKinds, skipCooldown, nowMs, prefs }) => {
    if (prefs?.cadence === "off") {
      return { refusal: { send: false, reason: "cadence_off" } };
    }

    // Never in place of the result of the owner's own command, not even a
    // post-send verification notice: held until it is answered (or holdMs).
    const recentMessages = getRecentMessages?.() ?? [];
    if (ownerCommandAwaitingAnswer(recentMessages, { nowMs })) {
      return { refusal: { send: false, deferred: true, reason: "owner_command_pending" }, recentMessages };
    }

    const bypassCooldown = bypassesCooldown(kind, skipCooldown);

    // Enforce the hub's authoritative quiet_until_ready cadence even when a
    // paired node still has a diverged local cadence (e.g. "balanced").
    const cleanKinds = Array.isArray(decisionKinds)
      ? decisionKinds.map((k) => String(k ?? "").trim().toLowerCase()).filter(Boolean)
      : [];
    if (!bypassCooldown && prefs?.cadence === "quiet_until_ready" && cleanKinds.length > 0) {
      const hasCritical = cleanKinds.some((k) => CRITICAL_DECISION_KINDS.has(k));
      if (!hasCritical) {
        return { refusal: { send: false, reason: "cadence_quiet_until_ready" }, recentMessages };
      }
    }

    // Quiet hours check (timezone-aware): defer check-ins until quiet hours end
    // without permanently suppressing them.
    if (!bypassCooldown && typeof getQuietHours === "function") {
      const quiet = getQuietHours(prefs);
      if (quiet && isQuietHour(new Date(nowMs), quiet, getTimeZone?.() ?? null)) {
        return { refusal: { send: false, deferred: true, reason: "quiet_hours" }, recentMessages };
      }
    }

    // Stop dripping check-ins when prior proactive check-in(s) are still
    // unanswered by the owner (e.g. overnight or while away). Answering a
    // Needs You card or resolving every referenced decision clears the cap.
    if (!bypassCooldown && typeof getMaxUnansweredProactive === "function") {
      const cap = Number(getMaxUnansweredProactive(prefs));
      if (Number.isFinite(cap) && cap > 0) {
        const externalAckMs = Number(getLastOwnerAckAtMs?.()) || 0;
        const effectiveAckMs = Math.max(lastOwnerAckAtMs, externalAckMs);
        const resolvedDecisionKeys = typeof getResolvedDecisionKeys === "function" ? getResolvedDecisionKeys() : null;
        const unanswered = countUnansweredProactiveMessages(recentMessages, {
          lastOwnerAckAtMs: effectiveAckMs,
          resolvedDecisionKeys
        });
        if (unanswered >= cap) {
          return { refusal: { send: false, deferred: true, reason: "awaiting_owner_reply" }, recentMessages };
        }
      }
    }
    return { refusal: null, recentMessages };
  };

  // The minimum gap between check-ins. Also model-free and wording-free;
  // evaluate() applies it after its duplicate checks.
  const cooldownRefusal = ({ kind, skipCooldown, nowMs, prefs }) => {
    const externalLastPosted = Number(getLastPostedAtMs?.()) || 0;
    const effectiveLastPostedAtMs = Math.max(lastPostedAtMs, externalLastPosted);
    const cooldownMs = effectiveCheckinCooldownMs(prefs);
    if (!bypassesCooldown(kind, skipCooldown) && cooldownMs > 0 && effectiveLastPostedAtMs > 0 && nowMs - effectiveLastPostedAtMs < cooldownMs) {
      return { send: false, deferred: true, reason: "hub_cooldown" };
    }
    return null;
  };

  const evaluateSerialized = async ({
    text,
    sourceText = null,
    kind = "proactive_supervisor_delta",
    decisionKeys = [],
    decisionTokens = [],
    decisionKinds = [],
    alreadyAgentReviewed = false,
    rewriteOnly = false,
    skipCooldown = false,
    judgeFn = null,
    persist = null
  } = {}) => {
    const cleanText = String(text ?? "").trim();
    if (!cleanText) return { send: false, reason: "empty" };
    const nowMs = now();
    prune(nowMs);
    const prefs = getPreferences?.() ?? {};
    const standing = standingRefusal({ kind, decisionKinds, skipCooldown, nowMs, prefs });
    if (standing.refusal) return standing.refusal;
    const bypassCooldown = bypassesCooldown(kind, skipCooldown);
    const recentMessages = standing.recentMessages;

    const fp = contentFingerprint(cleanText);
    if (recentFingerprints.has(fp)) {
      return { send: false, reason: "hub_deduped", ...(posted.has(fp) ? { alreadyPosted: true } : {}) };
    }
    const cleanKeys = Array.isArray(decisionKeys)
      ? decisionKeys.map((k) => String(k ?? "").trim()).filter(Boolean)
      : [];
    // Deduplicate by decision key + material hash when available so materially
    // changed decisions (e.g., a new PR head SHA or new choices) remain
    // announceable after cooldown instead of being blocked for 4 hours.
    const cleanTokens = Array.isArray(decisionTokens) && decisionTokens.length > 0
      ? decisionTokens.map((t) => String(t ?? "").trim()).filter(Boolean)
      : cleanKeys;
    if (cleanTokens.length > 0 && cleanTokens.every((t) => recentDecisionTokens.has(t))) {
      return { send: false, reason: "hub_decisions_deduped", ...(cleanTokens.every((t) => posted.has(t)) ? { alreadyPosted: true } : {}) };
    }

    const cooling = cooldownRefusal({ kind, skipCooldown, nowMs, prefs });
    if (cooling) return cooling;

    let finalText = cleanText;
    let agentReviewed = Boolean(alreadyAgentReviewed);
    // Whether this evaluation sent a model request (for the usage meter).
    let modelCalled = false;
    if (!alreadyAgentReviewed) {
      if (!bypassCooldown && lastReviewFailureAtMs > 0 && nowMs - lastReviewFailureAtMs < REVIEW_ERROR_BACKOFF_MS) {
        return { send: false, deferred: true, reason: "agent_review_backoff", agentReviewed: false };
      }
      const verdict = await reviewProactiveUpdateWithAgent({
        candidateText: cleanText,
        sourceText,
        kind,
        decisionKeys: cleanKeys,
        recentMessages,
        preferences: prefs,
        modelProvider: getModelProvider?.() ?? null,
        judgeFn: judgeFn ?? judgeProactiveUpdate,
        failClosed: Boolean(failClosed) && !bypassCooldown,
        rewriteOnly: Boolean(rewriteOnly) || REWRITE_ONLY_KINDS.has(kind)
      });
      agentReviewed = verdict.agentReviewed;
      modelCalled = verdict.modelCalled === true;
      if (!verdict.send) {
        if (verdict.deferred === true) {
          if (verdict.reason === "agent_review_error" || verdict.reason === "unparseable_agent_verdict") {
            lastReviewFailureAtMs = nowMs;
          }
          return { send: false, deferred: true, reason: verdict.reason, agentReviewed, modelCalled };
        }
        lastReviewFailureAtMs = 0;
        recentFingerprints.set(fp, nowMs);
        for (const t of cleanTokens) recentDecisionTokens.set(t, nowMs);
        return { send: false, reason: verdict.reason, agentReviewed, modelCalled };
      }
      lastReviewFailureAtMs = 0;
      finalText = verdict.text || cleanText;
    }

    // Commit dedupe & cooldown state ONLY after persistence succeeds when a
    // persist callback is provided, so a failed conversation-store append never
    // permanently suppresses retries after storage recovers.
    let persistResult = null;
    if (typeof persist === "function") {
      try {
        persistResult = await persist(finalText, { agentReviewed });
        if (persistResult === false || persistResult?.ok === false) {
          return { send: false, deferred: true, reason: "persist_failed", agentReviewed, modelCalled };
        }
      } catch (error) {
        return { send: false, deferred: true, reason: "persist_failed", error, agentReviewed, modelCalled };
      }
    }

    if (kind !== "follow_through_verification") {
      lastPostedAtMs = nowMs;
      try { onPosted?.(nowMs); } catch { /* best-effort */ }
    }
    const finalFp = contentFingerprint(finalText);
    recentFingerprints.set(fp, nowMs);
    recentFingerprints.set(finalFp, nowMs);
    for (const t of cleanTokens) recentDecisionTokens.set(t, nowMs);
    for (const key of [fp, finalFp, ...cleanTokens]) posted.add(key);
    return { send: true, text: finalText, agentReviewed, modelCalled, ...(persistResult != null ? { persistResult } : {}) };
  };

  return {
    evaluate(args = {}) {
      const next = evalChain.then(
        () => evaluateSerialized(args),
        () => evaluateSerialized(args)
      );
      evalChain = next.catch(() => {});
      return next;
    },
    // What evaluate() would answer for a post of this kind, whatever its
    // wording, while one of the standing reasons or the cooldown applies;
    // null when none does. Asks no model and records nothing. A null is not
    // a promise: evaluate() still decides (duplicates, the model's vote).
    precheck({ kind = "proactive_supervisor_delta", decisionKinds = [], skipCooldown = false } = {}) {
      const nowMs = now();
      const prefs = getPreferences?.() ?? {};
      return standingRefusal({ kind, decisionKinds, skipCooldown, nowMs, prefs }).refusal
        ?? cooldownRefusal({ kind, skipCooldown, nowMs, prefs });
    },
    noteOwnerActivity(atMs = now()) {
      const ts = Number(atMs);
      if (Number.isFinite(ts) && ts > lastOwnerAckAtMs) {
        lastOwnerAckAtMs = ts;
      }
      return lastOwnerAckAtMs;
    },
    reset() {
      lastPostedAtMs = 0;
      lastOwnerAckAtMs = 0;
      lastReviewFailureAtMs = 0;
      recentFingerprints.clear();
      recentDecisionTokens.clear();
      posted.clear();
    }
  };
}
