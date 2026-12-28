// Canonical Supervisor Portfolio projection & orphaned-decision reconciliation.
//
// Unifies the four fragmented fleet stores (snapshot threads, open questions,
// Active Work goals, and custom organization projects) into one fast, cached,
// case-normalized portfolio view so both UIs and the Supervisor LLM see the
// exact same truth across all projects — and ensures no unmuted `needs-human`
// thread can silently vanish without an active decision item.

import { SETTLED_PR_ASK_MAX_AGE_MS, STALE_AGENT_ASK_MAX_AGE_MS, clampText, isSelfThread, parsePrRef, prUrlForRef, redactSecrets, stripCharterHeader } from "./contracts.js";
import { isReviewerWork, needsOwnerDecision } from "./cards.js";
import { buildDecisionView } from "./decision-view.js";
import { decisionSource, isClosedOrContradictoryDecision, isDecisionRecap } from "./decision-context.js";
import { buildConciseBriefTrigger } from "./brief.js";
import { hasFollowupChoice, terminalEntry, treatsPrAsOpen } from "./terminal-prs.js";
import { consideredStands, reviewCitesEarlierPrClose } from "./store.js";

const SHIPPED_WINDOW_MS = 24 * 60 * 60 * 1000;
const STALE_ACTIVITY_MS = 2 * 60 * 60 * 1000;
const IMAGE_URL_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i;

function classifyPortfolioMediaKind(label, url) {
  const hay = `${label ?? ""} ${url ?? ""}`;
  if (/\bbefore\b|before[-_]|[-_]before\./i.test(hay)) return "before";
  if (/\bafter\b|after[-_]|[-_]after\./i.test(hay)) return "after";
  if (/\bdiff\b/i.test(hay)) return "diff";
  return "screenshot";
}

function isMediaUrl(url) {
  if (typeof url !== "string") return false;
  const clean = url.trim();
  if (/^\/api\/media\/[A-Za-z0-9._-]+/i.test(clean)) return true;
  return /^https?:\/\//i.test(clean) && IMAGE_URL_EXT_RE.test(clean);
}

function collectMediaItems({ existing = [], texts = [], limit = 6 } = {}) {
  const out = [];
  const seen = new Set();
  const push = (rawUrl, rawLabel = null, explicitKind = null, pairGroupId = null, explicitId = null) => {
    if (out.length >= limit) return;
    const url = String(rawUrl ?? "").trim().replace(/[.,;:!?)]+$/, "");
    if (!url || !isMediaUrl(url) || seen.has(url)) return;
    seen.add(url);
    const labelClean = rawLabel ? clampText(redactSecrets(String(rawLabel).trim()), 60) : null;
    const kind = explicitKind || classifyPortfolioMediaKind(labelClean, url);
    const defaultLabel = kind === "before" ? "Before" : kind === "after" ? "After" : kind === "diff" ? "Diff" : "Screenshot";
    out.push({
      id: explicitId || `media_${out.length + 1}`,
      kind,
      label: labelClean || defaultLabel,
      url,
      pairGroupId: pairGroupId ?? null
    });
  };

  for (const item of Array.isArray(existing) ? existing : []) {
    if (!item) continue;
    if (typeof item === "string") {
      push(item, null);
    } else if (typeof item === "object") {
      push(item.url ?? item.path, item.label ?? item.alt ?? item.caption ?? null, item.kind ?? null, item.pairGroupId ?? null, item.id ?? null);
    }
  }
  for (const raw of texts) {
    if (typeof raw !== "string" || !raw) continue;
    for (const m of raw.matchAll(/!\[([^\]]{0,80})\]\(((?:https?:\/\/|\/api\/media\/)[^\s)>"']+)\)/g)) {
      push(m[2], m[1] || null);
    }
    for (const m of raw.matchAll(/\/api\/media\/[A-Za-z0-9._-]+/g)) {
      push(m[0], null);
    }
    for (const m of raw.matchAll(/https?:\/\/[^\s)>"'`]+\.(?:png|jpe?g|webp|gif)(?:[?#][^\s)>"'`]*)?/gi)) {
      push(m[0], null);
    }
  }

  const unpairedBefores = out.filter((m) => m.kind === "before" && !m.pairGroupId);
  const unpairedAfters = out.filter((m) => m.kind === "after" && !m.pairGroupId);
  const pairCount = Math.min(unpairedBefores.length, unpairedAfters.length);
  for (let i = 0; i < pairCount; i += 1) {
    const groupId = `before-after-${i + 1}`;
    unpairedBefores[i].pairGroupId = groupId;
    unpairedAfters[i].pairGroupId = groupId;
  }
  return out;
}

function collectEvidenceItems({ existing = [], texts = [], prRef = null, prUrl = null, extraUrls = [], limit = 6 } = {}) {
  const out = [];
  const seen = new Set();
  const push = (rawUrl, rawLabel = null) => {
    if (out.length >= limit || typeof rawUrl !== "string") return;
    const url = rawUrl.trim().replace(/[.,;:!?)]+$/, "");
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    const label = rawLabel ? clampText(redactSecrets(String(rawLabel).trim()), 80) : null;
    const fallbackLabel = /vercel\.app/i.test(url)
      ? "Vercel preview"
      : (/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(url) ? "Pull request" : "Link");
    out.push({ label: label || fallbackLabel, url });
  };

  for (const item of Array.isArray(existing) ? existing : []) {
    if (!item) continue;
    if (typeof item === "string") push(item, null);
    else if (typeof item === "object") push(item.url, item.label ?? item.title ?? null);
  }
  if (prUrl || prRef) {
    const resolvedPrUrl = (typeof prUrl === "string" && prUrl.trim()) ? prUrl.trim() : prUrlForRef(prRef);
    const prNum = parsePrRef(prRef)?.number ?? null;
    if (resolvedPrUrl) push(resolvedPrUrl, prNum ? `PR #${prNum}` : "Pull request");
  }
  for (const extra of Array.isArray(extraUrls) ? extraUrls : []) {
    if (!extra) continue;
    if (typeof extra === "string") push(extra, null);
    else if (typeof extra === "object") push(extra.url, extra.label ?? null);
  }
  for (const raw of texts) {
    if (typeof raw !== "string" || !raw) continue;
    for (const m of raw.matchAll(/(?<!!)\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)>"']+)\)/g)) {
      push(m[2], m[1]);
    }
    for (const m of raw.matchAll(/https:\/\/[a-z0-9.-]+\.(?:vercel\.app|buildbetter\.app|buildbetter\.internal|netlify\.app|pages\.dev)(?:\/[^\s)>"'`]*)?/gi)) {
      push(m[0], /vercel\.app/i.test(m[0]) ? "Vercel preview" : "Live preview");
    }
  }
  return out;
}

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeProjectKey(raw) {
  const clean = String(raw ?? "").trim().replace(/^#/, "");
  if (!clean) return "general";
  return clean
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "general";
}

function resolveProjectAlias(raw, aliases = {}) {
  const clean = String(raw ?? "").trim();
  if (!clean) return "General";
  if (!aliases || typeof aliases !== "object") return clean;
  const lower = clean.toLowerCase();
  const slug = normalizeProjectKey(clean);
  const compact = lower.replace(/[^a-z0-9]+/g, "");
  const mapped = aliases[lower] ?? aliases[slug] ?? aliases[compact];
  return typeof mapped === "string" && mapped.trim() ? mapped.trim() : clean;
}

function preferredDisplayName(current, candidate) {
  const cur = String(current ?? "").trim();
  const cand = String(candidate ?? "").trim();
  if (!cur) return cand || "General";
  if (!cand) return cur;
  // Prefer mixed-case / human-formatted display labels over all-lowercase slugs
  const curHasUpper = /[A-Z]/.test(cur);
  const candHasUpper = /[A-Z]/.test(cand);
  if (!curHasUpper && candHasUpper) return cand;
  return cur;
}

function projectFromThread(thread, threadAssignments = {}) {
  const assigned = threadAssignments?.[thread?.key]?.project;
  if (typeof assigned === "string" && assigned.trim()) return assigned.trim();
  if (typeof thread?.repo === "string" && thread.repo.includes("/")) {
    return thread.repo.split("/").pop().trim();
  }
  const ws = typeof thread?.workspace === "string" ? thread.workspace.trim() : "";
  if (ws && ws.length <= 48 && ws.split(/\s+/).length <= 4) {
    return ws;
  }
  if (typeof thread?.cwd === "string" && thread.cwd.trim()) {
    const seg = thread.cwd.replace(/\/+$/, "").split("/").pop();
    if (seg && seg !== "dev" && seg !== "Users" && seg !== "home" && seg !== "Antigravity" && seg !== "imported-history") return seg;
  }
  return "General";
}

function isMutedThread(muted, threadKey, now = Date.now()) {
  if (!muted || !threadKey) return false;
  const entry = muted[threadKey];
  if (!entry) return false;
  if (entry === true) return true;
  const untilMs = toMs(entry);
  if (untilMs !== null) return untilMs > now;
  return Boolean(entry);
}

function needsHumanThread(thread) {
  if (!["needs-human", "ready-needs-human"].includes(thread?.state)) return false;
  const source = thread.lastAgentFull ?? thread.lastAgentText ?? thread.lastAgentTail;
  if (isDecisionRecap(source)) return false;
  const ask = { kind: thread.state === "ready-needs-human" ? "ready" : "agent-ask", body: source, meta: thread.meta, ownerBlocker: thread.ownerBlocker };
  return !isReviewerWork({ ...ask, kind: "agent-ask" }) && !isClosedOrContradictoryDecision(ask, thread);
}

// An open, non-owner issue can represent this turn (e.g. an ask routed
// to a steward). Informational receipts and older issues cannot cover a
// later decision from the same session.
function isInternalAskForTurn(q, thread) {
  const agentAt = toMs(thread?.lastAgentAt);
  return ["agent-ask", "agent-card", "ready"].includes(q.kind)
    && agentAt !== null && toMs(q.agentAskedAt) === agentAt;
}

function isQuestionAllMuted(q, muted, now) {
  const keys = [q?.threadKey, ...(Array.isArray(q?.threadKeys) ? q.threadKeys : [])].filter(Boolean);
  return keys.length > 0 && keys.every((k) => isMutedThread(muted, k, now));
}

function isThreadSettledOrHeld(thread, { allQuestions = [], dismissedAgentTurns, consideredAsks, now = Date.now(), followupReminderHours = null } = {}) {
  const coversThread = (q) => q && (q.threadKey === thread.key || (Array.isArray(q.threadKeys) && q.threadKeys.includes(thread.key)));
  // Threads with an open question in `enriching` (waiting on compiler ask-back)
  // must NEVER be treated as settled while the ask-back is active.
  if (allQuestions.some((q) => coversThread(q) && q.status === "open" && q.compiledDecision?.status === "enriching")) {
    return false;
  }
  if (thread.state === "needs-human" && !thread.pr?.ref && !thread.prRefs?.length
    && thread.lastAgentAt && dismissedAgentTurns?.[thread.key]?.at === toMs(thread.lastAgentAt)) return true;
  const agentMs = toMs(thread.lastAgentAt) ?? toMs(thread.lastActivityAt);
  const userMs = toMs(thread.lastOwnerAt) ?? toMs(thread.lastUserAt);
  // If the owner replied AFTER the latest agent ask, the agent isn't waiting on us.
  if (agentMs !== null && userMs !== null && userMs > agentMs) return true;
  // The store's record of this session's last closed ask still stands: the
  // agent has not spoken since the message it covered and its PR has no new
  // commit (the rule the scan's own ask is held by too).
  if (consideredStands(consideredAsks?.[thread.key], { agentMs, pr: thread.pr })) return true;

  // Respect explicit owner answer, dismissal, or non-review supervisor resolution
  // (e.g. a merged PR that settled the ask) recorded at/after the latest agent ask.
  const settledAfterAsk = allQuestions.some((q) => {
    if (!coversThread(q)) return false;
    if (q.status === "answered" || q.status === "dismissed") {
      const handledMs = toMs(q.answeredAt) ?? toMs(q.updatedAt);
      return handledMs !== null && (agentMs === null || handledMs >= agentMs);
    }
    if (q.status === "resolved" && q.resolvedBy !== "review") {
      const resolvedMs = toMs(q.answeredAt) ?? toMs(q.updatedAt) ?? toMs(q.createdAt);
      return resolvedMs !== null && (agentMs === null || resolvedMs >= agentMs);
    }
    return false;
  });
  if (settledAfterAsk) return true;

  // Respect an expired-question cooldown when no newer agent message arrived.
  const reminderHours = Number(followupReminderHours);
  const expiryCooldownMs = Number.isFinite(reminderHours) && reminderHours > 0
    ? reminderHours * 3_600_000
    : 24 * 60 * 60 * 1000;
  const recentExpiryHold = allQuestions.some((q) => {
    if (!coversThread(q)) return false;
    if (q.status !== "expired" && q.resolvedBy !== "expired") return false;
    const expiredMs = toMs(q.expiredAt) ?? toMs(q.answeredAt) ?? toMs(q.updatedAt);
    if (expiredMs === null) return false;
    const effectiveAgentMs = agentMs ?? toMs(q.agentAskedAt);
    if (effectiveAgentMs !== null && effectiveAgentMs > expiredMs) return false;
    return (now - expiredMs) < expiryCooldownMs;
  });
  if (recentExpiryHold) return true;

  // Respect an intentional review-close ONLY when it did not falsely close a post-merge ask
  // and no newer agent message arrived after it.
  const validReviewHold = allQuestions.some((q) => {
    if (!coversThread(q) || q.resolvedBy !== "review") return false;
    const reviewedMs = toMs(q.reviewedAt) ?? toMs(q.answeredAt);
    if (reviewedMs === null) return false;
    const effectiveAgentMs = agentMs ?? toMs(q.agentAskedAt);
    if (effectiveAgentMs !== null && effectiveAgentMs > reviewedMs) return false;
    if (reviewCitesEarlierPrClose(q.reviewReason ?? q.resolveReason, thread.pr, effectiveAgentMs)) return false;
    return (now - reviewedMs) < 24 * 60 * 60 * 1000;
  });
  return validReviewHold;
}

// The card the sweep opens for a needs-human thread no question covers.
function recoveredAsk(thread) {
  const isReady = thread.state === "ready-needs-human";
  const askText = clampText(redactSecrets(thread.lastAgentText ?? thread.lastAgentTail ?? ""), 900);
  return {
    kind: isReady ? "ready" : "agent-ask",
    title: clampText(
      `${thread.title || thread.workspace || thread.key}: ${thread.reason || (isReady ? "ready for owner decision" : "needs owner decision")}`,
      140
    ),
    body: askText || `Thread is waiting on your decision (${thread.reason || thread.state}).`,
    options: isReady ? ["merge", "open thread", "dismiss"] : ["open thread", "dismiss"],
    askContext: askText || null
  };
}

// Whether the next scan's own rules would close that card as stale
// (supervisor.js: the stale-ask pass, settledAsk and reapGhostQuestions).
// The sweep opened such a card every scan and the scan closed it minutes
// later, so the thread is owed neither a card nor a place among the
// orphaned decisions.
function isStaleAsk(thread, ask, { terminalPrs = null, now = Date.now() } = {}) {
  const lastAgentMs = toMs(thread.lastAgentAt);
  if (ask.kind === "agent-ask" && lastAgentMs !== null && now - lastAgentMs > STALE_AGENT_ASK_MAX_AGE_MS) return true;
  // A choice of what to do next outlives the PR it came with: both
  // settled-PR rules leave such an ask open.
  if (!thread.pr || hasFollowupChoice(ask)) return false;
  // A stored thread row says its PR closed but not when; the ledger of
  // verified PR outcomes does.
  const settled = terminalPrs && !Array.isArray(terminalPrs) ? terminalEntry(terminalPrs, thread.pr.ref) : null;
  const state = String(settled?.state ?? thread.pr.state ?? "").toUpperCase();
  if (!["MERGED", "CLOSED"].includes(state)) return false;
  const prClosedMs = toMs(thread.pr.mergedAt) ?? toMs(thread.pr.closedAt) ?? toMs(settled?.mergedAt) ?? toMs(settled?.closedAt);
  // When closure time is unknown, preserve the decision rather than
  // suppressing fresh work on a reused chat.
  if (prClosedMs === null) return false;
  // Whenever it was asked: a merge card for that PR, any ask on a PR closed
  // unmerged, and an ask whose words take the PR for still open.
  if (ask.kind === "ready" || state === "CLOSED" || treatsPrAsOpen(ask, thread.pr.ref)) return true;
  // The agent did not ask again after its PR merged.
  if (!lastAgentMs || lastAgentMs <= prClosedMs) return true;
  // It did, but neither the PR nor the agent has moved since.
  return now - prClosedMs > SETTLED_PR_ASK_MAX_AGE_MS && now - lastAgentMs > SETTLED_PR_ASK_MAX_AGE_MS;
}

const PRIORITY_RANK = Object.freeze({ asap: 3, critical: 3, high: 2, normal: 1 });

function normalizePriorityValue(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean) return null;
  if (clean === "critical") return "asap";
  if (clean === "asap" || clean === "high" || clean === "normal") return clean;
  return null;
}

function higherPriority(a, b) {
  const na = normalizePriorityValue(a);
  const nb = normalizePriorityValue(b);
  if (!na) return nb;
  if (!nb) return na;
  return (PRIORITY_RANK[nb] ?? 0) > (PRIORITY_RANK[na] ?? 0) ? nb : na;
}

function failingCiCheckNames(thread) {
  const failing = thread?.pr?.ci?.failing;
  if (!Array.isArray(failing) || !failing.length) return [];
  return failing
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      if (entry && typeof entry === "object") return String(entry.name ?? entry.context ?? entry.label ?? "").trim();
      return "";
    })
    .filter(Boolean);
}

function prNumberForThread(thread) {
  const prRef = thread?.pr?.ref ?? thread?.prRefs?.[0] ?? null;
  const parsedPr = parsePrRef(prRef);
  return Number.isFinite(Number(thread?.pr?.number)) && Number(thread.pr.number) > 0
    ? Number(thread.pr.number)
    : (parsedPr?.number ?? null);
}

function formatEtaMinutes(isoOrMs, now = Date.now()) {
  const targetMs = toMs(isoOrMs);
  if (targetMs === null || targetMs <= now) return null;
  const mins = Math.max(1, Math.ceil((targetMs - now) / 60_000));
  if (mins >= 120) return `${Math.round(mins / 60)}h`;
  return `${mins}m`;
}

function isOwnerOnlyWall(thread, combined, errKind) {
  if (errKind === "disk-full") return true;
  if (
    thread?.ownerBlocker === true
    || thread?.meta?.ownerBlocker === true
    || thread?.meta?.ownerBlocker === "true"
    || thread?.hardRedLine === true
    || thread?.meta?.hardRedLine === true
  ) {
    return true;
  }
  return /\b(?:disk[- ]?full|enospc|no\s+space\s+left\s+on\s+device|hard\s+red\s*line|needs\s+owner|owner\s+blocker|owner\s+gate|owner\s+approval|manual\s+(?:intervention|action)\s+required)\b/i.test(combined);
}

function classifyBlockerFailureKind(thread) {
  const errKind = String(thread?.error?.kind ?? "").trim().toLowerCase();
  const errText = String(thread?.error?.text ?? "");
  const reason = String(thread?.reason ?? "");
  const decisionReason = String(thread?.decision?.reason ?? "");
  const combined = `${reason} ${decisionReason} ${errKind} ${errText}`;
  const ci = String(thread?.pr?.ci?.state ?? (typeof thread?.pr?.ci === "string" ? thread.pr.ci : "") ?? thread?.pr?.ciState ?? "").toUpperCase();
  const failingChecks = failingCiCheckNames(thread);

  if (isOwnerOnlyWall(thread, combined, errKind)) return "owner_wall";
  if (
    thread?.paseoClosed === true
    || thread?.meta?.paseoClosed === true
    || /\bpaseo\s+session\s+sleeping\b|\bpaseo\s+chat\s+closed\b/i.test(combined)
  ) {
    return "paseo_closed";
  }
  if (
    errKind === "provider-auth"
    || errKind === "logged-out"
    || /\b(?:provider[- ]?auth|auth_unavailable|auth_not_found|no\s+auth\s+available|logged[- ]?out|not\s+logged\s+in|401\b)\b/i.test(combined)
  ) {
    return "provider_auth";
  }
  if (
    errKind === "model-limit"
    || errKind === "usage-limit"
    || errKind === "session-limit"
    || /\b(?:model[- ]?limit|usage[- ]?limit|session[- ]?limit|unknown\s+provider\s+for\s+model|model_not_found|unsupported\s+model|invalid\s+model)\b/i.test(combined)
  ) {
    return "model_limit";
  }
  if (
    errKind === "overloaded"
    || /\b(?:overloaded|server_is_overloaded|service_unavailable_error|at\s+capacity|model_capacity_exhausted|503\b|529\b)\b/i.test(combined)
  ) {
    return "model_capacity_or_503";
  }
  if (
    ci === "FAILURE"
    || ci === "ERROR"
    || failingChecks.length > 0
    || /\b(?:ci\b.*fail|checks?\s+fail|tests?\s+fail|red\s+ci|build\s+fail)\b/i.test(combined)
  ) {
    return "ci_failed";
  }
  if (
    thread?.watchdog?.diagnosis
    || (thread?.state === "stopped" && /\b(?:snag|tool|command|timeout|lockfile|port\s+in\s+use|econnreset|enetunreach|disconnected|env|environment)\b/i.test(combined))
  ) {
    return "tool_snag";
  }
  return "session_error";
}

function isBareGenericBlockerText(text) {
  const clean = String(text ?? "").trim().toLowerCase();
  if (!clean) return true;
  return /^(?:blocked(?:\s*:\s*|\s+)(?:overloaded|infra[- ]?blocked|stopped|error|503|unknown)?|overloaded|infra[- ]?blocked|stopped|error|503|session[- ]?error|other)$/.test(clean);
}

function extractBlockerDetail(thread, failureKind) {
  const errText = String(thread?.error?.text ?? "").trim();
  if (errText && !isBareGenericBlockerText(errText)) {
    return clampText(redactSecrets(errText), 240);
  }
  const failingChecks = failingCiCheckNames(thread);
  if (failingChecks.length > 0) {
    return clampText(redactSecrets(`Failing CI checks: ${failingChecks.slice(0, 5).join(", ")}`), 240);
  }
  const blockers = Array.isArray(thread?.blockers)
    ? thread.blockers.map((b) => String(b ?? "").trim()).filter((b) => b && !isBareGenericBlockerText(b))
    : [];
  if (blockers.length > 0) {
    return clampText(redactSecrets(blockers.slice(0, 3).join("; ")), 240);
  }
  const diagLabel = String(thread?.watchdog?.diagnosis?.label ?? "").trim();
  if (diagLabel && !isBareGenericBlockerText(diagLabel)) {
    return clampText(redactSecrets(diagLabel), 240);
  }
  const agentExcerpt = String(thread?.lastAgentText ?? thread?.lastAgentTail ?? "").trim();
  if (agentExcerpt && !isBareGenericBlockerText(agentExcerpt)) {
    return clampText(redactSecrets(agentExcerpt), 240);
  }
  const decisionReason = String(thread?.decision?.reason ?? "").trim();
  if (decisionReason && !isBareGenericBlockerText(decisionReason)) {
    return clampText(redactSecrets(decisionReason), 240);
  }
  const rawReason = String(thread?.reason ?? "").trim();
  if (rawReason && !isBareGenericBlockerText(rawReason)) {
    return clampText(redactSecrets(rawReason), 240);
  }
  switch (failureKind) {
    case "model_capacity_or_503":
      return "Model provider returned HTTP 503 / capacity overload";
    case "provider_auth":
      return "Provider authentication unavailable on model proxy";
    case "model_limit":
      return "Selected model hit usage cap or is unavailable on provider";
    case "ci_failed":
      return "PR CI checks are failing";
    case "paseo_closed":
      return "Paseo session was unloaded/closed before completing work";
    case "tool_snag":
      return "Session stopped after a tool or environment snag";
    case "owner_wall":
      return "Blocked on an owner-only decision or host action";
    default:
      return "Session stopped with an unrecovered error";
  }
}

function buildSupervisorTriedSummary(thread, remediationStatus, { now = Date.now(), nextRetryAt = null, attempts = 0, failureKind = "session_error" } = {}) {
  if (remediationStatus === "held") return thread.remediation.summary;
  const rem = thread?.remediation && typeof thread.remediation === "object" ? thread.remediation : null;
  const recentHops = Number(rem?.recentHops ?? thread?.recentHops ?? 0) || 0;
  const lastFailover = rem?.lastFailover ?? null;
  const fromProv = rem?.fromProvider ?? lastFailover?.fromProvider ?? null;
  const fromMod = rem?.fromModel ?? lastFailover?.fromModel ?? null;
  const toProv = rem?.toProvider ?? lastFailover?.toProvider ?? null;
  const toMod = rem?.toModel ?? lastFailover?.toModel ?? null;
  const switchDesc = (fromProv || fromMod) && (toProv || toMod)
    ? `${fromProv && fromMod ? `${fromProv}/${fromMod}` : (fromProv || fromMod)} → ${toProv && toMod ? `${toProv}/${toMod}` : (toProv || toMod)}`
    : null;
  const maxAtt = Number(rem?.maxAttempts) > 0 ? Number(rem.maxAttempts) : 2;
  const attemptNum = Number(rem?.attempt) > 0 ? Number(rem.attempt) : attempts;
  const eta = formatEtaMinutes(nextRetryAt, now);

  const parts = [];
  if (remediationStatus === "switching_model") {
    if (attemptNum > 0) parts.push(`Auto-retrying (attempt ${attemptNum}/${maxAtt})`);
    if (switchDesc) {
      parts.push(`switching ${switchDesc}`);
    } else if (rem?.queued) {
      parts.push("Queued for automatic model/provider failover next tick");
    } else if (rem?.summary) {
      parts.push(String(rem.summary));
    } else {
      parts.push("Switching model/provider automatically");
    }
  } else if (remediationStatus === "auto_retrying") {
    if (attemptNum > 0) {
      parts.push(`Auto-retrying (attempt ${attemptNum}/${maxAtt})`);
    } else if (rem?.summary) {
      parts.push(String(rem.summary));
    } else {
      parts.push("Auto-retrying session");
    }
    if (switchDesc) parts.push(`last switch ${switchDesc}`);
  } else {
    if (recentHops >= 2) {
      parts.push(`Exhausted automatic failover (${recentHops} switches in 6h)`);
    } else if (attempts > 0) {
      parts.push(`Tried ${attempts} automatic ${attempts === 1 ? "retry" : "retries"} without progress`);
    } else if (rem?.summary) {
      parts.push(String(rem.summary));
    } else if (thread?.lastActionSummary) {
      parts.push(String(thread.lastActionSummary));
    } else if (failureKind === "owner_wall") {
      parts.push("Held for owner — requires manual decision or host action");
    } else {
      parts.push("No automatic recovery path remaining");
    }
    if (switchDesc && !parts.some((p) => p.includes("→"))) {
      parts.push(`tried ${switchDesc}`);
    }
  }
  if (eta) parts.push(`next retry in ${eta}`);
  return clampText(redactSecrets(parts.join(" · ")), 220);
}

function recommendedActionForBlocked(thread, { remediationStatus = "needs_owner", failureKind = null, blockerDetail = null, nextRetryAt = null, attempts = 0, now = Date.now() } = {}) {
  if (remediationStatus === "held") return "Check the writer, original assignment and ChatGPT availability before retrying this turn.";
  const reason = String(thread?.reason ?? "").trim();
  const state = String(thread?.state ?? "").trim();
  const prNum = prNumberForThread(thread);
  const ci = String(thread?.pr?.ci?.state ?? (typeof thread?.pr?.ci === "string" ? thread.pr.ci : "") ?? thread?.pr?.ciState ?? "").toUpperCase();
  const failingChecks = failingCiCheckNames(thread);
  const kind = failureKind ?? classifyBlockerFailureKind(thread);
  const detail = blockerDetail || extractBlockerDetail(thread, kind);
  const rem = thread?.remediation && typeof thread.remediation === "object" ? thread.remediation : null;
  const eta = formatEtaMinutes(nextRetryAt, now);

  if (remediationStatus === "switching_model") {
    const toDesc = rem?.toProvider && rem?.toModel
      ? `${rem.toProvider}/${rem.toModel}`
      : (rem?.toProvider || rem?.toModel || null);
    if (toDesc) {
      return `No action needed — Supervisor is switching to ${toDesc} and resuming automatically.`;
    }
    if (rem?.queued) {
      return "No action needed — Supervisor queued this session for automatic model/provider failover next tick.";
    }
    return "No action needed — Supervisor is automatically switching to a healthy model/provider.";
  }

  if (remediationStatus === "auto_retrying") {
    const maxAtt = Number(rem?.maxAttempts) > 0 ? Number(rem.maxAttempts) : 2;
    const att = Math.max(1, Number(rem?.attempt) || attempts || 1);
    return eta
      ? `No action needed — Supervisor will auto-retry in ${eta} (attempt ${att}/${maxAtt}).`
      : `No action needed — Supervisor is auto-retrying this session (attempt ${att}/${maxAtt}).`;
  }

  if (kind === "owner_wall") {
    if (String(thread?.error?.kind ?? "").toLowerCase() === "disk-full" || /\b(?:disk[- ]?full|enospc|no\s+space\s+left)\b/i.test(`${reason} ${detail}`)) {
      return "Free disk space on the host, then resume the session.";
    }
    return `Review owner blocker (${clampText(redactSecrets(detail), 90)}) and reply in chat.`;
  }
  if (kind === "ci_failed" || ci === "FAILURE" || ci === "ERROR" || /\b(?:ci\b.*fail|checks?\s+fail|tests?\s+fail|red\s+ci|build\s+fail)/i.test(reason)) {
    const checkList = failingChecks.length ? ` (${failingChecks.slice(0, 3).join(", ")})` : "";
    return prNum
      ? `Inspect failing CI${checkList} on PR #${prNum} and decide whether to fix or rerun.`
      : `Inspect failing CI${checkList} and push a fix.`;
  }
  if (/\b(?:conflicts?|merge\s+conflicts?|rebase|behind\s+main|dirty)\b/i.test(reason)) {
    return prNum
      ? `Rebase PR #${prNum} onto main to resolve merge conflicts.`
      : "Rebase onto main to resolve merge conflicts.";
  }
  if (/\bdraft\b/i.test(reason)) {
    return prNum
      ? `Finish implementation and mark PR #${prNum} ready for review.`
      : "Finish implementation and mark the draft PR ready for review.";
  }
  if (/\b(?:changes\s+requested|review|approval)\b/i.test(reason)) {
    return prNum
      ? `Address review feedback on PR #${prNum} and request re-review.`
      : "Address review feedback and request re-review.";
  }
  if (kind === "provider_auth") {
    return "Sign in / restore provider auth on the model proxy, or switch provider in chat.";
  }
  if (kind === "model_capacity_or_503" || kind === "model_limit") {
    return "Automatic failovers were exhausted — pick a working model/provider or pause this session.";
  }
  if (kind === "paseo_closed") {
    return "Open or respawn this sleeping Paseo session if the work still needs to continue.";
  }
  if (state === "infra-blocked") {
    return `Resolve infrastructure blocker (${clampText(redactSecrets(detail), 90)}) and retry.`;
  }
  if (state === "stopped") {
    return `Inspect the stopped session (${clampText(redactSecrets(detail), 90)}) and retry or close it.`;
  }
  return prNum
    ? `Inspect PR #${prNum} blocker (${clampText(redactSecrets(detail), 80)}) and decide next step.`
    : `Inspect the error (${clampText(redactSecrets(detail), 80)}) and switch model, retry, or close.`;
}

export function remediationStatusForBlocker(thread, { mode = null } = {}) {
  const decisionAction = String(thread?.decision?.action ?? "").trim().toLowerCase();
  const decisionReason = String(thread?.decision?.reason ?? "");
  const errKind = String(thread?.error?.kind ?? "").trim().toLowerCase();
  const errText = String(thread?.error?.text ?? "");
  const reason = String(thread?.reason ?? "");
  const combined = `${reason} ${decisionReason} ${errKind} ${errText}`;
  const rem = thread?.remediation && typeof thread.remediation === "object" ? thread.remediation : null;
  const recentHops = Number(rem?.recentHops ?? thread?.recentHops ?? 0) || 0;
  const attempts = Number(thread?.attemptsWithoutProgress ?? rem?.attempts ?? 0) || 0;
  const normalizedMode = mode ? String(mode).trim().toLowerCase() : null;
  const canAutoRemediate = !normalizedMode || normalizedMode === "auto";
  const keyStr = String(thread?.key ?? "");
  const isRoutable = !thread?.kind
    || thread.kind === "paseo"
    || thread.kind === "coding"
    || keyStr.startsWith("paseo:")
    || keyStr.startsWith("coding:");

  // 1. Check genuine owner-only walls and exhausted failover chains FIRST.
  if (rem?.exhausted === true || rem?.status === "needs_owner") {
    return "needs_owner";
  }
  if (isOwnerOnlyWall(thread, combined, errKind)) {
    return "needs_owner";
  }
  if (
    recentHops >= 2
    || /\b(?:failover\s+(?:exhausted|stopped|blocked)|no\s+healthy\s+alternate|all\s+providers?\s+(?:exhausted|unavailable)|automatic\s+failover\s+stopped|retry\s+budget\s+exhausted|max\s+(?:retries|attempts)\s+(?:reached|exhausted))\b/i.test(combined)
  ) {
    return "needs_owner";
  }

  // Respect explicit active remediation recorded by Supervisor during act().
  if (rem?.status === "held") return "held";
  if (rem?.status === "switching_model") return "switching_model";
  if (rem?.status === "auto_retrying") return "auto_retrying";

  // 2. Model/provider failover-eligible classes BEFORE checking decisionAction === "ask-user".
  const isModelLimit = errKind === "model-limit"
    || /\b(?:model[- ]?limit|unknown\s+provider\s+for\s+model|model_not_found|unsupported\s+model|invalid\s+model)\b/i.test(combined);
  const isOverloaded = errKind === "overloaded"
    || /\b(?:overloaded|server_is_overloaded|service_unavailable_error|at\s+capacity|model_capacity_exhausted|503\b|529\b)\b/i.test(combined);
  const isProviderAuth = errKind === "provider-auth"
    || /\b(?:provider[- ]?auth|auth_unavailable|auth_not_found|no\s+auth\s+available)\b/i.test(combined);
  const isUsageLimit = errKind === "usage-limit"
    || errKind === "session-limit"
    || /\b(?:usage[- ]?limit|session[- ]?limit)\b/i.test(combined);
  const isLoggedOut = errKind === "logged-out"
    || /\blogged[- ]?out\b/i.test(combined);
  const isExplicitSwitch = /\b(?:switch(?:ing)?\s+model|provider\s+failover|auto[- ]failover|failover)\b/i.test(combined);

  const isFailoverClass = isModelLimit || isOverloaded || isProviderAuth || isUsageLimit || isLoggedOut || isExplicitSwitch;
  if (isFailoverClass && isRoutable) {
    const hasStructuredFailoverSignal = Boolean(
      normalizedMode === "auto"
      || ["model-limit", "overloaded", "provider-auth", "usage-limit", "session-limit", "logged-out"].includes(errKind)
      || decisionAction === "nudge"
      || decisionAction === "wait"
      || decisionAction === "ask-user"
      || isExplicitSwitch
    );
    if (canAutoRemediate && hasStructuredFailoverSignal) {
      return "switching_model";
    }
    if (!canAutoRemediate && (decisionAction === "nudge" || decisionAction === "wait")) {
      return "switching_model";
    }
  }

  // 3. Auto-retrying states: active nudge/wait (except un-respawned sleeping hold),
  //    tool/env snag stopped threads under retry budget, and retryable generic errors under budget.
  const isUnrespawnedSleepingHold = /\bheld:\s*paseo\s+session\s+sleeping\b/i.test(decisionReason);
  if (!isUnrespawnedSleepingHold && (decisionAction === "nudge" || decisionAction === "wait")) {
    return "auto_retrying";
  }
  const hasToolSnag = Boolean(
    thread?.watchdog?.diagnosis
    || /\b(?:snag|tool|command|timeout|econnreset|enetunreach|lockfile|port\s+in\s+use|transient|disconnected)\b/i.test(combined)
  );
  if (canAutoRemediate && !isUnrespawnedSleepingHold && thread?.state === "stopped" && hasToolSnag && attempts < 3) {
    return "auto_retrying";
  }
  if (
    canAutoRemediate
    && !isUnrespawnedSleepingHold
    && isRoutable
    && thread?.agentStatus === "error"
    && (!errKind || errKind === "other")
    && attempts < 2
  ) {
    return "auto_retrying";
  }

  return "needs_owner";
}

function concreteBlockerStageReason(item, count = 1) {
  if (!item) return `${count} blocked session${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} unblocking`;
  const parsedPr = parsePrRef(item.prRef);
  const prTag = parsedPr?.number ? `PR #${parsedPr.number}` : null;
  const suffix = count > 1 ? ` (+${count - 1} more)` : "";
  if (item.failureKind === "ci_failed") {
    const detailClean = String(item.blockerDetail ?? "").replace(/^Failing CI checks:\s*/i, "").trim();
    const lead = prTag ? `${prTag} CI red` : `${item.title || "CI"} red`;
    return clampText(redactSecrets(`${lead}${detailClean ? `: ${detailClean}` : ""}${suffix}`), 140);
  }
  const lead = prTag || item.title || "Blocked session";
  const detail = item.blockerDetail || item.reason || "";
  if (detail && detail.toLowerCase() !== lead.toLowerCase()) {
    return clampText(redactSecrets(`${lead}: ${detail}${suffix}`), 140);
  }
  return clampText(redactSecrets(`${lead}${suffix}`), 140);
}

const APPROVAL_WAITING_WORK_RE = /\b(?:await(?:ing)?\s+(?:owner\s+)?(?:approval|confirmation|decision|(?:dispatch|handoff)\s+(?:approval|confirmation))|after\s+handoff\s+(?:approval|confirmation)|waiting\s+(?:(?:on|for)\s+)?(?:owner|user|spencer|approval)|(?:needs?|pending)\s+(?:owner\s+)?(?:approval|confirmation|decision|(?:dispatch|handoff)\s+(?:approval|confirmation)))\b/i;
const APPROVAL_WAITING_STATE_EXACT_RE = /^(?:needs?\s+(?:owner|human)|waiting\s+(?:on\s+)?(?:owner|human|you))$/;

export function isActiveWorkWaitingOnApproval(item) {
  if (!item || typeof item !== "object") return false;
  const nextAction = String(item.nextAction ?? "").trim();
  const stateText = String(item.state ?? "").trim().replace(/[_-]+/g, " ");
  if (nextAction && APPROVAL_WAITING_WORK_RE.test(nextAction)) return true;
  if (stateText && (APPROVAL_WAITING_WORK_RE.test(stateText) || APPROVAL_WAITING_STATE_EXACT_RE.test(stateText.toLowerCase()))) {
    return true;
  }
  return false;
}

function approvalWaitingStageReason(items) {
  const count = items.length;
  const top = items[0] ?? null;
  if (!top) {
    return `${count} active work item${count === 1 ? "" : "s"} awaiting owner approval`;
  }
  const suffix = count > 1 ? ` (+${count - 1} more)` : "";
  const goal = String(top.goal ?? "").trim();
  const nextAction = String(top.nextAction ?? "").trim();
  const stateText = String(top.state ?? "").trim().replace(/[_-]+/g, " ");
  if (goal && nextAction) {
    return clampText(redactSecrets(`${goal}: ${nextAction}${suffix}`), 140);
  }
  if (goal && stateText && (APPROVAL_WAITING_WORK_RE.test(stateText) || APPROVAL_WAITING_STATE_EXACT_RE.test(stateText.toLowerCase()))) {
    return clampText(redactSecrets(`${goal}: ${stateText}${suffix}`), 140);
  }
  if (goal) {
    return clampText(redactSecrets(`${goal}: awaiting owner approval${suffix}`), 140);
  }
  if (nextAction) {
    return clampText(redactSecrets(`${nextAction}${suffix}`), 140);
  }
  return clampText(redactSecrets(`${count} active work item${count === 1 ? "" : "s"} awaiting owner approval`), 140);
}

function mergeUniqueMatchers(existing = [], incoming = []) {
  const out = [];
  const seen = new Set();
  for (const list of [existing, incoming]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (raw === null || raw === undefined) continue;
      const clean = String(raw).trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function formatElapsedAge(isoOrMs, nowMs = Date.now()) {
  const ts = toMs(isoOrMs);
  if (ts === null || ts > nowMs) return null;
  const elapsedMs = nowMs - ts;
  if (elapsedMs < 60_000) return null;
  const mins = Math.round(elapsedMs / 60_000);
  if (mins < 90) return `${mins}m`;
  const hours = elapsedMs / 3_600_000;
  if (hours < 10) {
    const rounded = Math.round(hours * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}h`;
  }
  return `${Math.round(hours)}h`;
}

function isActivelyAutoRecoveringItem(item, nowMs = Date.now()) {
  if (!item?.remediationStatus || ["needs_owner", "held"].includes(item.remediationStatus)) return false;
  const retryMs = toMs(item.nextRetryAt);
  if (retryMs !== null && retryMs > nowMs) return true;
  const itemMs = toMs(item.lastActivityAt);
  if (itemMs !== null && (nowMs - itemMs) > STALE_ACTIVITY_MS) return false;
  return true;
}

function isTransientCapacityBlocker(item) {
  if (!item) return false;
  const hay = `${item.failureKind ?? ""} ${item.reason ?? ""} ${item.blockerDetail ?? ""}`;
  return /\b(?:selected\s+model\s+is\s+at\s+capacity|model\s+is\s+(?:currently\s+)?at\s+capacity|model_capacity_exhausted|server_is_overloaded|service_unavailable_error|cooling\s+down|rate_limit_error|overloaded)\b/i.test(hay);
}

function deriveProjectStage(bucket, nowMs = Date.now()) {
  const c = bucket.counts;
  const needsCount = (c.needsYou ?? 0) + (c.orphanedNeedsHuman ?? 0);
  const blockedItems = Array.isArray(bucket.blockedItems) ? bucket.blockedItems : [];
  const ownerBlockedItems = blockedItems.filter((item) => item?.remediationStatus === "needs_owner");
  const actionableOwnerBlockedItems = ownerBlockedItems.filter((item) => !isTransientCapacityBlocker(item));
  const ownerBlockedCount = blockedItems.length > 0
    ? actionableOwnerBlockedItems.length
    : (c.blocked ?? 0);
  const transientOnlyBlocked = blockedItems.length > 0 && ownerBlockedItems.length > 0 && actionableOwnerBlockedItems.length === 0;
  const activeAutoRecoveringItems = blockedItems.filter((item) => isActivelyAutoRecoveringItem(item, nowMs));
  const staleAutoRecoveringItems = blockedItems.filter(
    (item) => item?.remediationStatus && item.remediationStatus !== "needs_owner" && !isActivelyAutoRecoveringItem(item, nowMs)
  );
  const activeAutoRecoveringCount = blockedItems.length > 0
    ? activeAutoRecoveringItems.length
    : Math.max(0, (c.blocked ?? 0) - ownerBlockedCount);
  const blockedCount = Math.max(0, Number(c.blocked ?? 0) || 0);
  const stalledCount = Math.max(0, Number(c.stalled ?? 0) || 0);
  const runningCount = Math.max(0, Number(c.running ?? 0) || 0);
  const waitingCiCount = Math.max(0, Number(c.waitingCi ?? 0) || 0);
  const agentWorkCount = Math.max(0, Number(c.agentWork ?? 0) || 0);
  const approvedDone = bucket.approvedDone === true;
  const failingPrs = (Array.isArray(bucket.openPrs) ? bucket.openPrs : [])
    .filter((p) => p?.ci === "FAILURE" || p?.ci === "ERROR");
  const hasFailingCiPr = failingPrs.length > 0;
  const latestMs = toMs(bucket.latestActivityAt);
  const isStaleActivity = latestMs !== null && (nowMs - latestMs) > STALE_ACTIVITY_MS;

  const approvalWaitingItems = (Array.isArray(bucket.activeWork) ? bucket.activeWork : [])
    .filter((item) => isActiveWorkWaitingOnApproval(item));
  const approvalWaitingCount = approvalWaitingItems.length;
  if (c && typeof c === "object") {
    c.approvalWaitingWork = approvalWaitingCount;
  }

  if (needsCount > 0) {
    const topDecision = bucket.openQuestions?.[0]?.title || bucket.orphanedDecisions?.[0]?.title || null;
    const stageReason = topDecision
      ? clampText(redactSecrets(needsCount > 1 ? `${topDecision} (+${needsCount - 1} more)` : topDecision), 140)
      : `${needsCount} decision${needsCount === 1 ? "" : "s"} waiting on you`;
    return {
      stage: "waiting_on_you",
      stageReason
    };
  }
  if (ownerBlockedCount > 0) {
    const topOwnerBlocker = actionableOwnerBlockedItems[0] ?? ownerBlockedItems[0] ?? blockedItems[0] ?? null;
    return {
      stage: "waiting_on_you",
      stageReason: concreteBlockerStageReason(topOwnerBlocker, ownerBlockedCount)
    };
  }
  if (transientOnlyBlocked && runningCount === 0 && waitingCiCount === 0 && activeAutoRecoveringCount === 0) {
    const topCap = ownerBlockedItems[0];
    const capMs = toMs(topCap?.lastActivityAt ?? bucket.latestActivityAt);
    const capFresh = capMs !== null && (nowMs - capMs) <= STALE_ACTIVITY_MS;
    if (!capFresh) {
      const age = formatElapsedAge(topCap?.lastActivityAt ?? bucket.latestActivityAt, nowMs);
      return {
        stage: "idle",
        stageReason: clampText(redactSecrets(`Capacity wait${age ? ` (${age})` : ""}: ${concreteBlockerStageReason(topCap, ownerBlockedItems.length)}`), 140)
      };
    }
    return {
      stage: "moving_forward",
      stageReason: clampText(redactSecrets(`Retrying after provider capacity: ${topCap?.title ?? "blocked session"}`), 140)
    };
  }
  if (approvalWaitingCount > 0) {
    return {
      stage: "waiting_on_you",
      stageReason: approvalWaitingStageReason(approvalWaitingItems)
    };
  }
  // Honest stage guard when 0 agents are running:
  // Never claim "moving_forward" when a PR has red CI with no CI run pending,
  // when sessions are blocked/stalled without active auto-recovery right now,
  // or when stale (>2h) agentWork is the only remaining signal.
  if (runningCount === 0) {
    if (hasFailingCiPr && waitingCiCount === 0) {
      const topFail = failingPrs[0];
      const suffix = failingPrs.length > 1 ? ` (+${failingPrs.length - 1} more)` : "";
      return {
        stage: "idle",
        stageReason: clampText(redactSecrets(`PR #${topFail.number} CI failing${suffix} — no active agent running`), 140)
      };
    }
    if ((blockedCount > 0 || stalledCount > 0) && activeAutoRecoveringCount === 0) {
      if (staleAutoRecoveringItems.length > 0) {
        const topStale = staleAutoRecoveringItems[0];
        const age = formatElapsedAge(topStale.lastActivityAt ?? bucket.latestActivityAt, nowMs);
        return {
          stage: "idle",
          stageReason: clampText(
            redactSecrets(`Stalled${age ? ` ${age}` : ""}: ${concreteBlockerStageReason(topStale, staleAutoRecoveringItems.length)}`),
            140
          )
        };
      }
      const topStopped = (bucket.threads ?? []).find((t) => !t.muted && t.state === "stopped") ?? null;
      const age = formatElapsedAge(topStopped?.lastActivityAt ?? bucket.latestActivityAt, nowMs);
      const lead = topStopped?.title || `${stalledCount} stalled session${stalledCount === 1 ? "" : "s"}`;
      return {
        stage: "idle",
        stageReason: clampText(redactSecrets(`Stalled${age ? ` ${age}` : ""}: ${lead} (0 running)`), 140)
      };
    }
    if (waitingCiCount === 0 && activeAutoRecoveringCount === 0 && agentWorkCount > 0 && isStaleActivity) {
      const age = formatElapsedAge(bucket.latestActivityAt, nowMs);
      const openPrCount = Array.isArray(bucket.openPrs) ? bucket.openPrs.length : 0;
      const detail = openPrCount > 0
        ? `${openPrCount} open PR${openPrCount === 1 ? "" : "s"}, 0 running`
        : "no active agent running";
      return {
        stage: "idle",
        stageReason: clampText(redactSecrets(`Idle${age ? ` (${age})` : ""} — ${detail}`), 140)
      };
    }
  }
  if (runningCount > 0 || waitingCiCount > 0 || activeAutoRecoveringCount > 0 || (agentWorkCount > 0 && !isStaleActivity)) {
    const parts = [];
    if (runningCount > 0) parts.push(`${runningCount} running`);
    if (waitingCiCount > 0) parts.push(`${waitingCiCount} waiting on CI`);
    if (agentWorkCount > 0) parts.push(`${agentWorkCount} agent work`);
    if (activeAutoRecoveringCount > 0) parts.push(`${activeAutoRecoveringCount} auto-recovering`);
    const topGoal = bucket.activeWork?.[0]?.goal || null;
    const topRunning = (bucket.threads ?? []).find((t) => t.state === "running" && t.title)?.title || null;
    const topWaitingCi = bucket.waitingCiItems?.[0] ?? null;
    const topAuto = activeAutoRecoveringItems[0] ?? null;
    let stageReason = parts.join(" · ");
    if (runningCount > 0 && (topGoal || topRunning)) {
      stageReason = clampText(redactSecrets(`${topGoal || topRunning} (${parts.join(" · ")})`), 140);
    } else if (waitingCiCount > 0 && topWaitingCi?.prRef) {
      const prNum = parsePrRef(topWaitingCi.prRef)?.number;
      const prLabel = prNum ? `PR #${prNum}` : topWaitingCi.prRef;
      stageReason = clampText(redactSecrets(`${prLabel} waiting on CI (${parts.join(" · ")})`), 140);
    } else if (activeAutoRecoveringCount > 0 && topAuto) {
      const lead = topAuto.title || "Session";
      const summary = topAuto.supervisorTried || topAuto.blockerDetail || "auto-recovering";
      stageReason = clampText(redactSecrets(`${lead}: ${summary}`), 140);
    } else if (topGoal) {
      stageReason = clampText(redactSecrets(`${topGoal} (${parts.join(" · ")})`), 140);
    }
    return {
      stage: "moving_forward",
      stageReason
    };
  }
  if (approvedDone) {
    return {
      stage: "done",
      stageReason: "Confirmed 100% done"
    };
  }
  return {
    stage: "idle",
    stageReason: "Quiet — no active work or pending decisions"
  };
}

function deriveProjectStatus(bucket) {
  const c = bucket.counts;
  if ((c.needsYou ?? 0) > 0 || (c.orphanedNeedsHuman ?? 0) > 0 || (c.approvalWaitingWork ?? 0) > 0) return "needs-you";
  const hasFailingPr = Array.isArray(bucket.openPrs)
    && bucket.openPrs.some((p) => p?.ci === "FAILURE" || p?.ci === "ERROR");
  if ((c.blocked ?? 0) > 0 || hasFailingPr) return "blocked";
  if ((c.running ?? 0) > 0) return "working";
  if ((c.waitingCi ?? 0) > 0 || (c.agentWork ?? 0) > 0 || (bucket.openPrs?.length ?? 0) > 0 || (c.activeWork ?? 0) > 0) return "waiting";
  return "quiet";
}

function deriveProjectHeadline(bucket, configuredGoal = null) {
  const c = bucket.counts;
  const urgentCount = (c.needsYou ?? 0) + (c.orphanedNeedsHuman ?? 0);
  if (urgentCount > 0) {
    const topTitle = bucket.openQuestions?.[0]?.title || bucket.orphanedDecisions?.[0]?.title || null;
    if (topTitle) {
      return clampText(redactSecrets(`${urgentCount} needs you — ${topTitle}`), 140);
    }
    return `${urgentCount} decision${urgentCount === 1 ? "" : "s"} waiting on you`;
  }
  const failingPr = (bucket.openPrs ?? []).find((p) => p?.ci === "FAILURE" || p?.ci === "ERROR");
  if (failingPr) {
    return clampText(`PR #${failingPr.number} CI failing${c.blocked > 0 ? ` · ${c.blocked} blocked` : ""}`, 140);
  }
  if (c.running > 0) {
    const runningThread = (bucket.threads ?? []).find((t) => t.state === "running" && t.title);
    const goalLead = bucket.activeWork?.[0]?.goal;
    const detail = goalLead || runningThread?.title || null;
    return clampText(
      redactSecrets(detail ? `${c.running} running — ${detail}` : `${c.running} session${c.running === 1 ? "" : "s"} running`),
      140
    );
  }
  if (c.blocked > 0) {
    const blockedItem = bucket.blockedItems?.[0] ?? null;
    const detail = blockedItem?.reason || blockedItem?.title || null;
    return clampText(redactSecrets(detail ? `${c.blocked} blocked — ${detail}` : `${c.blocked} blocked session${c.blocked === 1 ? "" : "s"}`), 140);
  }
  if (bucket.activeWork?.length > 0 && bucket.activeWork[0].goal) {
    return clampText(redactSecrets(bucket.activeWork[0].goal), 140);
  }
  if (bucket.openPrs?.length > 0) {
    const count = bucket.openPrs.length;
    const first = bucket.openPrs[0];
    const ciTag = first.ci ? ` (${String(first.ci).toLowerCase()})` : "";
    return clampText(`${count} open PR${count === 1 ? "" : "s"} · #${first.number}${ciTag}`, 140);
  }
  if (c.waitingCi > 0) {
    return `${c.waitingCi} waiting on CI`;
  }
  if (configuredGoal) {
    return clampText(redactSecrets(configuredGoal), 140);
  }
  const topThread = (bucket.threads ?? []).find((t) => t.title);
  if (topThread?.title) {
    return clampText(redactSecrets(topThread.title), 140);
  }
  if (bucket.stage === "done") {
    return bucket.approvedDone ? "Confirmed 100% done" : "No active work";
  }
  return "Quiet — no active work or pending decisions";
}

function repoFromConfiguredProject(proj) {
  if (typeof proj?.repo === "string" && /^[^/\s#]+\/[^/\s#]+$/.test(proj.repo.trim())) {
    return proj.repo.trim();
  }
  for (const m of Array.isArray(proj?.matchers) ? proj.matchers : []) {
    if (typeof m === "string" && /^[^/\s#]+\/[^/\s#]+$/.test(m.trim())) {
      return m.trim();
    }
  }
  return null;
}

/**
 * Derive shared/monorepo repos and their generic umbrella bucket IDs purely
 * from configured `organization.projects` — completely owner-agnostic.
 */
function buildMonorepoContext(customProjects) {
  const list = Array.isArray(customProjects) ? customProjects : [];
  const repoOwners = new Map();
  const prRefReposByProject = new Map();

  for (const proj of list) {
    if (!proj?.name) continue;
    const projId = normalizeProjectKey(proj.name);
    const cfgRepo = repoFromConfiguredProject(proj)?.toLowerCase() ?? null;
    if (cfgRepo) {
      const set = repoOwners.get(cfgRepo) ?? new Set();
      set.add(projId);
      repoOwners.set(cfgRepo, set);
    }
    for (const m of Array.isArray(proj.matchers) ? proj.matchers : []) {
      const parsed = typeof m === "string" ? parsePrRef(m) : null;
      if (parsed?.repo) {
        const refRepo = parsed.repo.toLowerCase();
        const set = prRefReposByProject.get(refRepo) ?? new Set();
        set.add(projId);
        prRefReposByProject.set(refRepo, set);
      }
    }
  }

  const sharedRepos = new Set();
  const genericMonorepoIds = new Set(["general"]);

  for (const [repo, owners] of repoOwners.entries()) {
    const refProjects = prRefReposByProject.get(repo);
    const hasSubprojectPrRef = Boolean(refProjects && [...refProjects].some((id) => !owners.has(id)));
    if (owners.size >= 2 || hasSubprojectPrRef) {
      sharedRepos.add(repo);
    }
  }
  for (const proj of list) {
    if (proj?.monorepo === true && proj?.name) {
      const cfgRepo = repoFromConfiguredProject(proj)?.toLowerCase() ?? null;
      if (cfgRepo) sharedRepos.add(cfgRepo);
      genericMonorepoIds.add(normalizeProjectKey(proj.name));
    }
  }
  for (const repo of sharedRepos) {
    const leaf = repo.split("/").pop();
    if (leaf) genericMonorepoIds.add(normalizeProjectKey(leaf));
  }

  return { sharedRepos, genericMonorepoIds };
}

/**
 * Build the single canonical portfolio view from cached fleet state.
 * Pure, synchronous, and O(threads + questions + activeWork) (<5ms).
 */
function escapeRegexLiteral(str) {
  return String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenMatchesText(haystack, token) {
  const clean = String(token ?? "").trim();
  if (!clean || clean.length < 2) return false;
  if (clean.includes("/") || clean.includes("#")) {
    return haystack.toLowerCase().includes(clean.toLowerCase());
  }
  try {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(clean)}(?:$|[^a-z0-9])`, "i").test(haystack);
  } catch {
    return haystack.toLowerCase().includes(clean.toLowerCase());
  }
}

/**
 * Route monorepo and cross-workspace threads/items into the most specific pinned
 * project whose `matchers` (or PR repo) match the item's title, branch,
 * PR ref/title, or workspace — generically across ANY configured monorepo
 * sharing a `repo` across multiple projects, while protecting dedicated repos
 * and preventing unrelated threads from misrouting.
 */
function resolvePinnedProjectForThread(thread, customProjects, defaultName, threadAssignments, monorepoCtx = null) {
  const rawAssignment = thread?.key ? threadAssignments?.[thread.key] : null;
  const assignedProject = typeof rawAssignment === "string"
    ? rawAssignment.trim()
    : (typeof rawAssignment?.project === "string" ? rawAssignment.project.trim() : "");
  if (assignedProject) {
    return defaultName;
  }
  const pinnedList = (Array.isArray(customProjects) ? customProjects : []).filter((p) => p?.pinned === true && p?.name);
  if (!pinnedList.length) return defaultName;

  const { sharedRepos, genericMonorepoIds } = monorepoCtx ?? buildMonorepoContext(customProjects);

  const prRef = String(thread?.pr?.ref ?? thread?.prRefs?.[0] ?? "").trim();
  const prRepo = parsePrRef(prRef)?.repo?.toLowerCase() ?? null;
  const prNum = parsePrRef(prRef)?.number ?? null;

  // 1. If the attached PR belongs to a dedicated non-shared pinned repo
  //    (e.g. owner/app#18 on another workspace thread), route to that repo's project.
  if (prRepo && !sharedRepos.has(prRepo)) {
    const repoMatch = pinnedList.find((p) => {
      const cfgRepo = repoFromConfiguredProject(p)?.toLowerCase();
      return cfgRepo && cfgRepo === prRepo && !sharedRepos.has(cfgRepo);
    });
    if (repoMatch) return repoMatch.name;
  }

  // Protect dedicated non-shared pinned repos from being stolen by generic topic
  // keywords unless the item came from a shared monorepo or a generic bucket.
  const defaultId = normalizeProjectKey(defaultName);
  const threadRepo = String(thread?.repo ?? "").trim().toLowerCase();
  const effectiveRepo = prRepo || threadRepo || null;
  if (threadRepo && !sharedRepos.has(threadRepo)) {
    const dedicatedNonMonorepo = pinnedList.find((p) => {
      const cfgRepo = repoFromConfiguredProject(p)?.toLowerCase();
      return cfgRepo && cfgRepo === threadRepo && !sharedRepos.has(cfgRepo);
    });
    if (dedicatedNonMonorepo && !genericMonorepoIds.has(defaultId)) {
      return dedicatedNonMonorepo.name;
    }
  }

  const alreadyDedicatedPinned = pinnedList.find((p) => {
    const id = normalizeProjectKey(p.name);
    return id === defaultId && !genericMonorepoIds.has(id);
  });
  if (alreadyDedicatedPinned) {
    return alreadyDedicatedPinned.name;
  }

  const primaryHaystack = [
    thread?.title,
    thread?.pr?.title,
    thread?.branch,
    prRef
  ].filter(Boolean).join(" | ");
  const workspaceHaystack = typeof thread?.workspace === "string" ? thread.workspace.trim() : "";
  if (!primaryHaystack && !workspaceHaystack) return defaultName;

  let best = null;
  let bestScore = 0;
  for (const proj of pinnedList) {
    const projId = normalizeProjectKey(proj.name);
    const projRepo = repoFromConfiguredProject(proj)?.toLowerCase() ?? null;
    const isForeignDedicatedRepo = Boolean(
      effectiveRepo && projRepo && !sharedRepos.has(projRepo) && projRepo !== effectiveRepo
    );
    const matchers = [
      ...(Array.isArray(proj.matchers) ? proj.matchers : []),
      proj.name
    ].map((m) => String(m ?? "").trim()).filter((m) => m.length >= 2);

    let score = 0;
    for (const m of matchers) {
      const ml = m.toLowerCase();
      const mlKey = normalizeProjectKey(m);
      // Skip broad repo/umbrella catch-all matchers when evaluating specific subprojects
      if (ml === "general" || sharedRepos.has(ml) || genericMonorepoIds.has(mlKey)) continue;
      if (projRepo && sharedRepos.has(projRepo)) {
        const repoLeaf = projRepo.split("/").pop();
        if (ml === projRepo || (repoLeaf && mlKey === normalizeProjectKey(repoLeaf))) continue;
      }

      // Explicit PR reference matcher (owner/repo#N, #N, or N)
      const parsedMatcherPr = parsePrRef(m);
      if (parsedMatcherPr) {
        if (
          prNum
          && prRepo
          && parsedMatcherPr.repo.toLowerCase() === prRepo
          && parsedMatcherPr.number === prNum
        ) {
          score = Math.max(score, 120);
        }
        continue;
      }
      if (/^#?\d+$/.test(ml)) {
        const numOnly = Number(ml.replace(/^#/, ""));
        if (prNum && numOnly === prNum && (!projRepo || !prRepo || projRepo === prRepo)) {
          score = Math.max(score, 110);
        }
        continue;
      }

      // Do not allow a dedicated different repo's text keywords to steal threads
      if (isForeignDedicatedRepo) continue;

      if (primaryHaystack && tokenMatchesText(primaryHaystack, m)) {
        const isUmbrella = genericMonorepoIds.has(projId);
        const exactNameBonus = ml === proj.name.toLowerCase() ? 10 : 0;
        const specificity = isUmbrella ? 15 : (60 + Math.min(30, m.length * 2) + exactNameBonus);
        score = Math.max(score, specificity);
      } else if (workspaceHaystack && m.length >= 3 && tokenMatchesText(workspaceHaystack, m)) {
        const isUmbrella = genericMonorepoIds.has(projId);
        const specificity = isUmbrella ? 10 : (45 + Math.min(15, m.length));
        score = Math.max(score, specificity);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = proj.name;
    }
  }
  if (best && (bestScore >= 60 || (genericMonorepoIds.has(defaultId) && bestScore >= 45))) {
    return best;
  }
  return defaultName;
}

export function buildCanonicalPortfolio({
  snapshot = null,
  openQuestions = [],
  allQuestions = null,
  dismissedAgentTurns = null,
  consideredAsks = null,
  ownerDirective = null,
  awaitingReviewIds = null,
  followupReminderHours = null,
  activeWorkItems = [],
  organization = null,
  muted = {},
  terminalPrs = null,
  ownerName = null,
  now = Date.now(),
  projectFilter = null,
  limit = 60
} = {}) {
  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const threads = Array.isArray(snapshot?.threads) ? snapshot.threads : [];
  const questions = Array.isArray(openQuestions) ? openQuestions : [];
  const historyQuestions = Array.isArray(allQuestions) ? allQuestions : questions;
  const heldIds = awaitingReviewIds instanceof Set
    ? awaitingReviewIds
    : new Set(Array.isArray(awaitingReviewIds) ? awaitingReviewIds : []);
  const awItems = Array.isArray(activeWorkItems) ? activeWorkItems : [];
  const threadAssignments = organization?.threadAssignments ?? {};
  const projectAliases = organization?.projectAliases ?? {};
  const customProjects = Array.isArray(organization?.projects) ? organization.projects : [];
  const monorepoCtx = buildMonorepoContext(customProjects);
  const resolvedFilter = projectFilter ? resolveProjectAlias(projectFilter, projectAliases) : null;
  const filterKey = resolvedFilter ? normalizeProjectKey(resolvedFilter) : null;

  const openQuestionByThread = new Map();
  const heldThreadKeys = new Set();
  const threadByKey = new Map(threads.filter(t => t?.key).map(t => [t.key, t]));
  for (const q of questions) {
    if (!q || q.status !== "open" || isQuestionAllMuted(q, muted, now)) continue;
    const keys = [q.threadKey, ...(Array.isArray(q.threadKeys) ? q.threadKeys : [])].filter(Boolean);
    const isEnriching = q.compiledDecision?.status === "enriching";
    const isAutoHandledOrResolved = q.compiledDecision?.status === "auto_handled" || q.compiledDecision?.verdict === "duplicate_or_resolved";
    const ownerDecision = !isEnriching && !isAutoHandledOrResolved && needsOwnerDecision(q);
    if (heldIds.has(q.id) || !ownerDecision || isEnriching) {
      for (const k of keys) if (ownerDecision || isEnriching || isInternalAskForTurn(q, threadByKey.get(k))) heldThreadKeys.add(k);
      continue;
    }
    for (const k of keys) {
      const list = openQuestionByThread.get(k) ?? [];
      list.push(q);
      openQuestionByThread.set(k, list);
    }
  }

  const buckets = new Map();
  const seenQuestionIdsByBucket = new Map();
  const openPrsByBucket = new Map();
  const threadEvidenceByBucket = new Map();
  const threadMediaByBucket = new Map();
  const configuredMetaByBucket = new Map();
  const ensureBucket = (rawName) => {
    const resolvedName = resolveProjectAlias(rawName, projectAliases);
    const id = normalizeProjectKey(resolvedName);
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = {
        id,
        name: String(resolvedName ?? "").trim() || id,
        pinned: false,
        approvedDone: false,
        priority: null,
        repo: null,
        matchers: [],
        goal: null,
        hasExplicitGoal: false,
        charter: null,
        status: "quiet",
        stage: "idle",
        stageReason: "Quiet — no active work or pending decisions",
        headline: "Quiet — no active threads",
        openPrs: [],
        blockedItems: [],
        waitingCiItems: [],
        counts: {
          running: 0,
          waitingCi: 0,
          needsYou: 0,
          orphanedNeedsHuman: 0,
          blocked: 0,
          stalled: 0,
          agentWork: 0,
          prNotReady: 0,
          approvalWaitingWork: 0,
          done: 0,
          total: 0,
          activeWork: 0
        },
        latestActivityAt: null,
        openQuestions: [],
        orphanedDecisions: [],
        activeWork: [],
        threads: [],
        shippedLast24h: [],
        evidenceUrls: [],
        recentMedia: []
      };
      buckets.set(id, bucket);
      seenQuestionIdsByBucket.set(id, new Set());
      openPrsByBucket.set(id, new Map());
      threadEvidenceByBucket.set(id, []);
      threadMediaByBucket.set(id, []);
    } else {
      bucket.name = preferredDisplayName(bucket.name, resolvedName);
    }
    return bucket;
  };

  const addOpenPrToBucket = (bucketId, prObj) => {
    if (!prObj || typeof prObj !== "object") return;
    const state = String(prObj.state ?? "OPEN").toUpperCase();
    if (state === "MERGED" || state === "CLOSED") return;
    const ref = typeof prObj.ref === "string" && prObj.ref.trim() ? prObj.ref.trim() : null;
    const parsed = parsePrRef(ref);
    const repo = (typeof prObj.repo === "string" && prObj.repo.includes("/") ? prObj.repo.trim() : null)
      ?? parsed?.repo
      ?? null;
    const number = Number.isFinite(Number(prObj.number)) && Number(prObj.number) > 0
      ? Number(prObj.number)
      : (parsed?.number ?? null);
    const canonicalRef = ref ?? (repo && number ? `${repo}#${number}` : null);
    if (!canonicalRef || !number) return;
    const key = canonicalRef.toLowerCase();
    if (ownerDirective?.({ prRef: canonicalRef, project: buckets.get(bucketId)?.name })) return;
    const map = openPrsByBucket.get(bucketId);
    if (!map) return;
    const ci = prObj.ci?.state ?? (typeof prObj.ci === "string" ? prObj.ci : null) ?? prObj.ciState ?? null;
    const url = (typeof prObj.url === "string" && prObj.url.trim() ? prObj.url.trim() : null) ?? prUrlForRef(canonicalRef);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ref: canonicalRef,
        number,
        repo,
        url,
        state,
        ci: ci ? String(ci).toUpperCase() : null
      });
    } else {
      if (!existing.url && url) existing.url = url;
      if (!existing.repo && repo) existing.repo = repo;
      if (!existing.ci && ci) existing.ci = String(ci).toUpperCase();
    }
  };

  for (const proj of customProjects) {
    if (!proj?.name) continue;
    const bucket = ensureBucket(proj.name);
    if (proj.pinned === true) bucket.pinned = true;
    if (proj.approvedDone === true) bucket.approvedDone = true;
    bucket.priority = higherPriority(bucket.priority, proj.priority ?? "normal");
    if (Array.isArray(proj.matchers) && proj.matchers.length > 0) {
      bucket.matchers = mergeUniqueMatchers(bucket.matchers, proj.matchers);
    }
    if (proj.charter && typeof proj.charter === "object") {
      bucket.charter = structuredClone(proj.charter);
    }
    const cfgRepo = repoFromConfiguredProject(proj);
    if (cfgRepo && !bucket.repo) bucket.repo = cfgRepo;
    const prevMeta = configuredMetaByBucket.get(bucket.id);
    const projGoal = typeof proj.goal === "string" && proj.goal.trim() ? proj.goal.trim() : null;
    const charterObjective = typeof proj.charter?.objective === "string" && proj.charter.objective.trim()
      ? proj.charter.objective.trim()
      : null;
    configuredMetaByBucket.set(bucket.id, {
      configured: true,
      explicitGoal: projGoal ?? prevMeta?.explicitGoal ?? null,
      goal: projGoal ?? charterObjective ?? prevMeta?.goal ?? null
    });
  }

  const awGoalByThread = new Map();
  const awGoalByPrRef = new Map();
  for (const item of awItems) {
    if (!item || item.state === "done" || item.state === "archived" || ownerDirective?.(item)) continue;
    const g = typeof item.goal === "string" && item.goal.trim() ? item.goal.trim() : null;
    if (!g) continue;
    if (item.owner?.threadKey && !awGoalByThread.has(item.owner.threadKey)) {
      awGoalByThread.set(item.owner.threadKey, g);
    }
    if (typeof item.prRef === "string" && item.prRef.trim()) {
      const normRef = item.prRef.trim().toLowerCase();
      if (!awGoalByPrRef.has(normRef)) awGoalByPrRef.set(normRef, g);
    }
  }
  const resolveGoalContext = (bucket, { thread = null, prRef = null, threadKey = null } = {}) => {
    const tk = threadKey ?? thread?.key ?? null;
    const ref = prRef ?? thread?.pr?.ref ?? thread?.prRefs?.[0] ?? null;
    const raw = (tk ? awGoalByThread.get(tk) : null)
      ?? (ref ? awGoalByPrRef.get(String(ref).trim().toLowerCase()) : null)
      // A first request stored with the charter header still on it is no
      // goal: the header is this code's own words about the project.
      ?? (stripCharterHeader(thread?.firstUserText).trim() || null)
      ?? (stripCharterHeader(thread?.meta?.firstUserText).trim() || null)
      ?? (typeof bucket?.charter?.objective === "string" && bucket.charter.objective.trim() ? bucket.charter.objective.trim() : null)
      ?? configuredMetaByBucket.get(bucket?.id)?.goal
      ?? null;
    return raw ? clampText(redactSecrets(raw), 180) : null;
  };
  const formatPortfolioQuestion = (q, { bucket, thread = null, prRef = null } = {}) => {
    const compiled = q?.compiledDecision && typeof q.compiledDecision === "object" ? q.compiledDecision : null;
    if (compiled) {
      const compiledOptions = Array.isArray(compiled.options)
        ? compiled.options.map((o) => String(o?.label || o?.value || "").trim()).filter(Boolean)
        : [];
      const compiledMedia = Array.isArray(compiled.media) ? structuredClone(compiled.media) : [];
      const compiledLinks = Array.isArray(compiled.links) ? structuredClone(compiled.links) : [];
      const compiledEvidence = [
        ...compiledLinks.map((l) => ({ label: l.label, url: l.url, kind: l.kind })),
        ...compiledMedia.map((m) => ({ label: m.label, url: m.previewUrl || m.tailscaleUrl || m.url }))
      ];
      const compiledDecisionView = {
        version: 2,
        kind: q.kind ?? "choose",
        ask: compiled.ask,
        today: compiled.situation,
        heldUp: compiled.blocker ?? null,
        goal: { title: compiled.project, text: compiled.goal ?? null, unknown: !compiled.goal },
        blocker: { text: compiled.blocker ?? compiled.situation, unknown: !compiled.blocker },
        status: {
          done: compiled.situation ? [compiled.situation] : [],
          blocked: compiled.blocker ? [compiled.blocker] : [],
          unverified: [],
          prs: compiled.pr ? [{
            ref: compiled.pr.ref,
            title: compiled.pr.title ?? null,
            facts: [compiled.pr.ciState, compiled.pr.reviewDecision, compiled.pr.userStory].filter(Boolean)
          }] : [],
          unknown: false
        },
        decision: {
          question: compiled.ask,
          options: (compiled.options ?? []).map((o) => ({
            id: o.id,
            value: o.value,
            label: o.label,
            summary: o.summary,
            consequence: o.consequence,
            after: o.after,
            tradeoff: o.tradeoffs,
            tradeoffs: o.tradeoffs,
            undo: o.undo ?? null,
            undoHow: o.undoHow ?? null,
            adminBypass: Boolean(o.adminBypass),
            recommended: Boolean(o.recommended),
            recommendedBecause: o.recommendedBecause ?? null,
            requiresInput: Boolean(o.requiresInput),
            inputPrompt: o.inputPrompt ?? null
          })),
          unknown: false
        },
        recommendation: {
          option: compiled.recommendation?.optionValue ?? null,
          label: compiled.recommendation?.label ?? null,
          why: compiled.recommendation?.rationale ?? null,
          confidence: compiled.recommendation?.confidence ?? "none",
          unknown: !compiled.recommendation?.optionValue
        },
        evidence: compiledEvidence,
        media: compiledMedia
      };
      return {
        id: q.id,
        kind: q.kind ?? null,
        title: compiled.title || redactSecrets(String(q.title ?? "")),
        body: compiled.situation || compiled.ask || null,
        goal: compiled.goal ?? resolveGoalContext(bucket, { thread, prRef: compiled.pr?.ref ?? q.prRef ?? prRef ?? null, threadKey: q.threadKey ?? thread?.key ?? null }),
        recommendation: compiled.recommendation?.rationale ?? compiled.recommendation?.label ?? null,
        recommendationSource: "decision-compiler",
        options: compiledOptions,
        threadKey: q.threadKey ?? thread?.key ?? null,
        prRef: compiled.pr?.ref ?? q.prRef ?? prRef ?? null,
        createdAt: q.createdAt ?? null,
        agentAskedAt: q.agentAskedAt ?? null,
        compiledDecision: structuredClone(compiled),
        decisionView: compiledDecisionView,
        evidence: compiledEvidence,
        media: compiledMedia,
        links: compiledLinks
      };
    }
    const fromCard = Object.hasOwn(q, "boundPrRef");
    const rawBody = fromCard ? q.decisionView?.decision?.question
      : q.body || q.askContext || q.reviewBrief?.whatChanged || q.reviewBrief?.decision || null;
    const rawRec = fromCard ? q.decisionView?.recommendation?.why
      : q.reviewBrief?.recommendation || q.recommendation || null;
    const options = fromCard ? q.decisionView?.decision?.options?.map(o => o.label) : q.options;
    const opts = Array.isArray(options)
      ? options.slice(0, 6).map((o) => clampText(redactSecrets(String(o ?? "").trim()), 60)).filter(Boolean)
      : [];
    const resolvedPrRef = fromCard ? q.boundPrRef : q.prRef ?? prRef ?? null;
    const resolvedGoal = fromCard ? q.decisionView?.goal?.text ?? null
      : resolveGoalContext(bucket, { thread, prRef: resolvedPrRef, threadKey: q.threadKey ?? thread?.key ?? null });
    const origin = decisionSource(q, thread);
    const prMatches = thread?.pr && (!fromCard || (resolvedPrRef && thread.pr.ref === resolvedPrRef));
    const agentTexts = [
      origin?.originalMessage,
      ...(!fromCard ? [q.askContext, q.body, q.reviewBrief?.whatChanged, q.reviewBrief?.context,
        thread?.lastAgentFull, thread?.lastAgentText, thread?.lastAgentTail] : [])
    ].filter((t) => typeof t === "string" && t.trim()).map((t) => redactSecrets(t));

    const prContext = prMatches
      ? {
          ref: thread.pr.ref ?? resolvedPrRef,
          title: thread.pr.title ?? null,
          ciState: thread.pr.ci?.state ?? (typeof thread.pr.ci === "string" ? thread.pr.ci : null) ?? thread.pr.ciState ?? null,
          mergeState: thread.pr.mergeState ?? null,
          isDraft: thread.pr.isDraft === true
        }
      : null;

    const decisionView = q.decisionView && typeof q.decisionView === "object"
      ? structuredClone(q.decisionView)
      : buildDecisionView({
          ctx: {
            itemName: q.title ?? thread?.title ?? null,
            goal: resolvedGoal,
            status: rawBody,
            changed: q.reviewBrief?.whatChanged ?? null,
            verified: null,
            decision: q.reviewBrief?.decision ?? q.body ?? null,
            sources: Array.isArray(q.evidence) ? q.evidence : []
          },
          options: opts,
          recommendation: rawRec,
          prContext,
          prRef: resolvedPrRef,
          agentTexts,
          itemName: q.title ?? thread?.title ?? null
        });

    const evidence = collectEvidenceItems({
      existing: [...(Array.isArray(decisionView?.evidence) ? decisionView.evidence : []), ...(Array.isArray(q.evidence) ? q.evidence : [])],
      texts: agentTexts,
      prRef: resolvedPrRef,
      prUrl: prMatches ? thread.pr.url : null,
      extraUrls: fromCard ? [q.previewUrl, q.liveUrl] : [thread?.previewUrl, thread?.liveUrl, q.previewUrl, q.liveUrl]
    });
    const media = collectMediaItems({
      existing: [...(Array.isArray(q.media) ? q.media : []), ...(Array.isArray(decisionView?.media) ? decisionView.media : []), ...(!fromCard && Array.isArray(thread?.media) ? thread.media : [])],
      texts: agentTexts
    });
    if (decisionView && typeof decisionView === "object") {
      if (evidence.length > 0 && (!Array.isArray(decisionView.evidence) || decisionView.evidence.length < evidence.length)) {
        decisionView.evidence = evidence;
      }
      if (media.length > 0) {
        decisionView.media = media;
      }
    }

    return {
      id: q.id,
      kind: q.kind ?? null,
      title: clampText(redactSecrets(q.title ?? ""), 140),
      body: rawBody ? clampText(redactSecrets(String(rawBody)), 320) : null,
      goal: resolvedGoal,
      recommendation: rawRec ? clampText(redactSecrets(String(rawRec)), 200) : null,
      recommendationSource: q.recommendationSource ?? null,
      options: opts,
      threadKey: q.threadKey ?? thread?.key ?? null,
      prRef: resolvedPrRef,
      createdAt: q.createdAt ?? null,
      agentAskedAt: q.agentAskedAt ?? null,
      ...(q.checked ? { checked: clampText(redactSecrets(q.checked), 900) } : {}),
      ...origin,
      ...(q.questionItems?.length ? { questionItems: q.questionItems } : {}),
      decisionView,
      evidence,
      media
    };
  };
  const snapshotMode = snapshot?.mode ?? null;

  const isWithinLast24h = (isoOrMs) => {
    const ms = toMs(isoOrMs);
    return ms !== null && ms <= nowMs + 5 * 60_000 && (nowMs - ms) <= SHIPPED_WINDOW_MS;
  };
  const shippedByRef = new Map();
  const threadPrMetaByRef = new Map();
  const recordShippedPr = ({ projectId, projectName, prRef, title = null, url = null, mergedAt }) => {
    if (!prRef || !mergedAt || !isWithinLast24h(mergedAt)) return;
    const key = String(prRef).trim().toLowerCase();
    const resolvedUrl = (typeof url === "string" && url.trim()) ? url.trim() : prUrlForRef(prRef);
    const cleanTitle = title ? clampText(redactSecrets(String(title).trim()), 160) : null;
    const prev = shippedByRef.get(key);
    if (!prev) {
      shippedByRef.set(key, {
        projectId,
        projectName,
        prRef: String(prRef).trim(),
        title: cleanTitle,
        url: resolvedUrl,
        mergedAt
      });
    } else {
      if (!prev.title && cleanTitle) prev.title = cleanTitle;
      if (!prev.url && resolvedUrl) prev.url = resolvedUrl;
      if ((toMs(mergedAt) ?? 0) > (toMs(prev.mergedAt) ?? 0)) prev.mergedAt = mergedAt;
    }
  };

  const orphanedDecisions = [];
  const attachedOpenQIds = new Set();

  for (const t of threads) {
    if (!t?.key || t.excluded) continue;
    const rawProjName = projectFromThread(t, threadAssignments);
    const projName = resolvePinnedProjectForThread(t, customProjects, rawProjName, threadAssignments, monorepoCtx);
    const bucket = ensureBucket(projName);
    const bucketSeenQ = seenQuestionIdsByBucket.get(bucket.id);
    const directive = ownerDirective?.({ ...t, project: bucket.name });
    if (!bucket.repo && typeof t.repo === "string" && t.repo.includes("/")) {
      bucket.repo = t.repo.trim();
    }
    if (t.pr && typeof t.pr === "object") {
      addOpenPrToBucket(bucket.id, t.pr);
      if (!bucket.repo) {
        const prRepo = parsePrRef(t.pr.ref)?.repo;
        if (prRepo) bucket.repo = prRepo;
      }
      const prRefStr = typeof t.pr.ref === "string" && t.pr.ref.trim() ? t.pr.ref.trim() : null;
      if (prRefStr) {
        threadPrMetaByRef.set(prRefStr.toLowerCase(), {
          projectId: bucket.id,
          projectName: bucket.name,
          title: t.pr.title ?? t.title ?? null,
          url: t.pr.url ?? prUrlForRef(prRefStr)
        });
        if (String(t.pr.state ?? "").toUpperCase() === "MERGED" && t.pr.mergedAt) {
          recordShippedPr({
            projectId: bucket.id,
            projectName: bucket.name,
            prRef: prRefStr,
            title: t.pr.title ?? t.title ?? null,
            url: t.pr.url ?? prUrlForRef(prRefStr),
            mergedAt: t.pr.mergedAt
          });
        }
      }
    }
    const threadTexts = [t.lastAgentFull, t.lastAgentText, t.lastAgentTail].filter((s) => typeof s === "string" && s.trim()).map((s) => redactSecrets(s));
    const bucketEvidenceList = threadEvidenceByBucket.get(bucket.id);
    if (bucketEvidenceList && !directive) {
      const threadEv = collectEvidenceItems({
        texts: threadTexts,
        prRef: t.pr?.ref ?? t.prRefs?.[0] ?? null,
        prUrl: t.pr?.url ?? null,
        extraUrls: [t.previewUrl, t.liveUrl]
      });
      bucketEvidenceList.push(...threadEv);
    }
    const bucketMediaList = threadMediaByBucket.get(bucket.id);
    if (bucketMediaList && !directive) {
      const threadMed = collectMediaItems({
        existing: Array.isArray(t.media) ? t.media : [],
        texts: threadTexts
      });
      bucketMediaList.push(...threadMed);
    }
    bucket.counts.total += 1;
    const actAt = t.lastActivityAt ?? t.lastAgentAt ?? null;
    if (actAt && (!bucket.latestActivityAt || String(actAt) > bucket.latestActivityAt)) {
      bucket.latestActivityAt = actAt;
    }

    const qList = (openQuestionByThread.get(t.key) ?? []).filter((q) => q?.compiledDecision?.status !== "enriching" && q?.compiledDecision?.status !== "auto_handled");
    for (const q of qList) {
      attachedOpenQIds.add(q.id);
      if (bucketSeenQ.has(q.id)) continue;
      bucketSeenQ.add(q.id);
      bucket.counts.needsYou += 1;
      bucket.openQuestions.push(formatPortfolioQuestion(q, { bucket, thread: t, prRef: q.prRef ?? t.pr?.ref ?? null }));
    }

    const threadMuted = isMutedThread(muted, t.key, now);
    const threadPrRef = t.pr?.ref ?? t.prRefs?.[0] ?? null;
    const threadPrUrl = (typeof t.pr?.url === "string" && t.pr.url.trim() ? t.pr.url.trim() : null) ?? (threadPrRef ? prUrlForRef(threadPrRef) : null);
    if (directive) { /* Keep facts on the thread without elevating it as work to follow up. */ }
    else if (t.state === "running") bucket.counts.running += 1;
    else if (t.state === "waiting-ci") {
      bucket.counts.waitingCi += 1;
      const rawCi = t.pr?.ci?.state ?? (typeof t.pr?.ci === "string" ? t.pr.ci : null) ?? t.pr?.ciState ?? "PENDING";
      bucket.waitingCiItems.push({
        threadKey: t.key,
        title: clampText(redactSecrets(t.title ?? t.key), 140),
        prRef: threadPrRef,
        prUrl: threadPrUrl,
        ciState: String(rawCi).toUpperCase(),
        lastActivityAt: actAt
      });
    } else if (t.state === "done") bucket.counts.done += 1;
    else if (needsHumanThread(t)) {
      if (
        qList.length === 0
        && !heldThreadKeys.has(t.key)
        && !threadMuted
        && !isThreadSettledOrHeld(t, { allQuestions: historyQuestions, dismissedAgentTurns, consideredAsks, now, followupReminderHours })
        && !isStaleAsk(t, recoveredAsk(t), { terminalPrs, now: nowMs })
      ) {
        bucket.counts.orphanedNeedsHuman += 1;
        const orphanGoal = resolveGoalContext(bucket, { thread: t, prRef: threadPrRef });
        const orphanTexts = [t.lastAgentFull, t.lastAgentText, t.lastAgentTail]
          .filter((s) => typeof s === "string" && s.trim())
          .map((s) => redactSecrets(s));
        const orphanPrContext = t.pr
          ? {
              ref: t.pr.ref ?? threadPrRef,
              title: t.pr.title ?? null,
              ciState: t.pr.ci?.state ?? (typeof t.pr.ci === "string" ? t.pr.ci : null) ?? t.pr.ciState ?? null,
              mergeState: t.pr.mergeState ?? null,
              isDraft: t.pr.isDraft === true
            }
          : null;
        const orphanDecisionView = buildDecisionView({
          ctx: {
            itemName: t.title ?? t.key,
            goal: orphanGoal,
            status: t.lastAgentText ?? t.lastAgentTail ?? t.reason ?? null,
            decision: t.reason ?? "Needs owner decision"
          },
          options: t.state === "ready-needs-human" ? ["Merge", "Hold"] : [],
          recommendation: null,
          prContext: orphanPrContext,
          prRef: threadPrRef,
          agentTexts: orphanTexts,
          itemName: t.title ?? t.key
        });
        const orphanEvidence = collectEvidenceItems({
          existing: Array.isArray(orphanDecisionView?.evidence) ? orphanDecisionView.evidence : [],
          texts: orphanTexts,
          prRef: threadPrRef,
          prUrl: threadPrUrl,
          extraUrls: [t.previewUrl, t.liveUrl]
        });
        const orphanMedia = collectMediaItems({
          existing: [...(Array.isArray(t.media) ? t.media : []), ...(Array.isArray(orphanDecisionView?.media) ? orphanDecisionView.media : [])],
          texts: orphanTexts
        });
        if (orphanDecisionView) {
          if (orphanEvidence.length > 0) orphanDecisionView.evidence = orphanEvidence;
          if (orphanMedia.length > 0) orphanDecisionView.media = orphanMedia;
        }
        const orphan = {
          threadKey: t.key,
          project: bucket.name,
          projectId: bucket.id,
          title: clampText(t.title ?? t.key, 140),
          state: t.state,
          reason: clampText(t.reason ?? "needs owner decision", 160),
          goal: orphanGoal,
          prRef: threadPrRef,
          lastAgentAt: t.lastAgentAt ?? null,
          lastOwnerAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastUserAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastAgentText: clampText(redactSecrets(t.lastAgentText ?? t.lastAgentTail ?? ""), 280) || null,
          decisionView: orphanDecisionView,
          evidence: orphanEvidence,
          media: orphanMedia
        };
        bucket.orphanedDecisions.push(orphan);
        orphanedDecisions.push(orphan);
      }
    } else if (!threadMuted && t.state === "pr-not-ready") {
      bucket.counts.prNotReady += 1;
      bucket.counts.agentWork += 1;
    } else if (!threadMuted && t.state === "stopped" && t.agentStatus !== "error" && !t.error && t.decision?.action !== "ask-user") {
      bucket.counts.agentWork += 1;
      bucket.counts.stalled += 1;
    } else if (!threadMuted && (t.state === "infra-blocked" || t.state === "stopped" || t.agentStatus === "error")) {
      const remediationStatus = remediationStatusForBlocker(t, { mode: snapshotMode });
      const failureKind = classifyBlockerFailureKind(t);
      const blockerDetail = extractBlockerDetail(t, failureKind);
      const nextRetryAt = t.decision?.notBefore ?? t.remediation?.nextRetryAt ?? t.error?.resetAt ?? null;
      const attempts = Number.isFinite(Number(t.attemptsWithoutProgress))
        ? Number(t.attemptsWithoutProgress)
        : (Number.isFinite(Number(t.remediation?.attempts)) ? Number(t.remediation.attempts) : 0);
      const supervisorTried = buildSupervisorTriedSummary(t, remediationStatus, { now, nextRetryAt, attempts, failureKind });
      const goal = resolveGoalContext(bucket, { thread: t, prRef: threadPrRef });
      bucket.counts.blocked += 1;
      bucket.counts.stalled += 1;
      bucket.blockedItems.push({
        threadKey: t.key,
        title: clampText(redactSecrets(t.title ?? t.key), 140),
        prRef: threadPrRef,
        prUrl: threadPrUrl,
        state: t.state,
        failureKind,
        goal,
        reason: clampText(redactSecrets(t.reason ?? t.state), 180),
        blockerDetail,
        supervisorTried,
        nextRetryAt,
        attempts,
        recommendedAction: clampText(recommendedActionForBlocked(t, { remediationStatus, failureKind, blockerDetail, nextRetryAt, attempts, now }), 200),
        remediationStatus,
        lastActivityAt: actAt
      });
    }

    bucket.threads.push({
      key: t.key,
      title: clampText(t.title ?? t.key, 120),
      state: t.state ?? "unknown",
      reason: clampText(t.reason ?? "", 120) || null,
      prRef: t.pr?.ref ?? t.prRefs?.[0] ?? null,
      hasOpenQuestion: qList.length > 0,
      muted: threadMuted,
      ...(directive ? { ownerDirective: directive.kind } : {}),
      lastActivityAt: actAt
    });
  }

  // Attach any open questions not linked to an in-scope thread
  for (const q of questions) {
    if (!q || q.status !== "open" || q.compiledDecision?.status === "enriching" || q.compiledDecision?.status === "auto_handled" || q.compiledDecision?.verdict === "duplicate_or_resolved" || !needsOwnerDecision(q) || heldIds.has(q.id) || isQuestionAllMuted(q, muted, now) || attachedOpenQIds.has(q.id)) continue;
    attachedOpenQIds.add(q.id);
    const prRepo = typeof q.prRef === "string" && q.prRef.includes("/") ? q.prRef.split("#")[0].split("/").pop() : null;
    const rawQProj = (q.kind === "work-blocker" && q.meta?.project) || prRepo || "General";
    const resolvedQProj = resolvePinnedProjectForThread(
      { key: q.threadKey ?? null, title: q.title ?? "", pr: q.prRef ? { ref: q.prRef } : null },
      customProjects,
      rawQProj,
      threadAssignments,
      monorepoCtx
    );
    const bucket = ensureBucket(resolvedQProj);
    const bucketSeenQ = seenQuestionIdsByBucket.get(bucket.id);
    if (bucketSeenQ.has(q.id)) continue;
    bucketSeenQ.add(q.id);
    bucket.counts.needsYou += 1;
    bucket.openQuestions.push(formatPortfolioQuestion(q, { bucket, thread: null, prRef: q.prRef ?? null }));
  }

  // Merge Active Work goals into the exact same case-normalized project buckets
  let activeWorkTotal = 0;
  let activeWorkUnowned = 0;
  for (const item of awItems) {
    if (!item || item.state === "done" || item.state === "archived") continue;
    activeWorkTotal += 1;
    if (!item.owner?.threadKey) activeWorkUnowned += 1;
    const rawProj = item.project || (typeof item.repo === "string" && item.repo.includes("/") ? item.repo.split("/").pop() : "General");
    const resolvedAwProj = resolvePinnedProjectForThread(
      {
        key: item.owner?.threadKey ?? null,
        title: item.goal ?? "",
        repo: item.repo ?? null,
        pr: item.prRef ? { ref: item.prRef } : null,
        workspace: item.repo ?? null
      },
      customProjects,
      rawProj,
      threadAssignments,
      monorepoCtx
    );
    const bucket = ensureBucket(resolvedAwProj);
    if (item.pinned === true) bucket.pinned = true;
    if (item.urgency) bucket.priority = higherPriority(bucket.priority, item.urgency);
    if (!bucket.repo && typeof item.repo === "string" && item.repo.includes("/")) {
      bucket.repo = item.repo.trim();
    }
    bucket.counts.activeWork += 1;
    const awEntry = {
      id: item.id,
      goal: clampText(item.goal ?? "", 180),
      state: typeof item.state === "string" && item.state.trim() ? item.state.trim() : null,
      nextAction: clampText(item.nextAction ?? "", 160) || null,
      permittedNudges: item.permittedNudges ?? "propose_only",
      ownerThreadKey: item.owner?.threadKey ?? null,
      prRef: item.prRef ?? null
    };
    if (isActiveWorkWaitingOnApproval(awEntry)) {
      bucket.counts.approvalWaitingWork += 1;
    }
    bucket.activeWork.push(awEntry);
  }

  // Collect recently merged PRs (last 24h) from store.terminalPrs() in addition to snapshot threads
  const terminalPrEntries = [];
  if (Array.isArray(terminalPrs)) {
    for (const item of terminalPrs) {
      if (item && typeof item === "object") terminalPrEntries.push([item.ref ?? item.prRef ?? null, item]);
    }
  } else if (terminalPrs && typeof terminalPrs === "object") {
    for (const [refKey, entry] of Object.entries(terminalPrs)) {
      if (entry && typeof entry === "object") terminalPrEntries.push([entry.ref ?? refKey, entry]);
    }
  }
  for (const [rawRef, entry] of terminalPrEntries) {
    if (!rawRef || String(entry?.state ?? "").toUpperCase() !== "MERGED") continue;
    const mergedAt = entry.mergedAt ?? null;
    if (!mergedAt || !isWithinLast24h(mergedAt)) continue;
    const prRefStr = String(rawRef).trim();
    const meta = threadPrMetaByRef.get(prRefStr.toLowerCase()) ?? null;
    let projectId = meta?.projectId ?? null;
    let projectName = meta?.projectName ?? null;
    if (!projectId) {
      const parsed = parsePrRef(prRefStr);
      const repoLeaf = parsed?.repo?.includes("/") ? parsed.repo.split("/").pop().trim() : "General";
      const routed = resolvePinnedProjectForThread(
        {
          title: entry.title ?? prRefStr,
          repo: parsed?.repo ?? null,
          pr: { ref: prRefStr, title: entry.title ?? null }
        },
        customProjects,
        repoLeaf,
        threadAssignments,
        monorepoCtx
      );
      const aliased = resolveProjectAlias(routed, projectAliases);
      projectId = normalizeProjectKey(aliased);
      const existingBucket = buckets.get(projectId);
      projectName = existingBucket ? existingBucket.name : aliased;
    }
    recordShippedPr({
      projectId,
      projectName,
      prRef: prRefStr,
      title: entry.title ?? meta?.title ?? null,
      url: entry.url ?? meta?.url ?? prUrlForRef(prRefStr),
      mergedAt
    });
  }

  const allShippedLast24h = [...shippedByRef.values()]
    .sort((a, b) => (toMs(b.mergedAt) ?? 0) - (toMs(a.mergedAt) ?? 0));
  for (const shipped of allShippedLast24h) {
    const bucket = buckets.get(shipped.projectId);
    if (bucket && bucket.shippedLast24h.length < 30) {
      bucket.shippedLast24h.push(shipped);
    }
  }

  const byNewestActivity = (a, b) => (toMs(b?.lastActivityAt) ?? 0) - (toMs(a?.lastActivityAt) ?? 0);
  for (const bucket of buckets.values()) {
    const prMap = openPrsByBucket.get(bucket.id);
    bucket.openPrs = prMap ? [...prMap.values()] : [];
    bucket.blockedItems.sort(byNewestActivity);
    if (bucket.blockedItems.length > 12) bucket.blockedItems = bucket.blockedItems.slice(0, 12);
    bucket.waitingCiItems.sort(byNewestActivity);
    if (bucket.waitingCiItems.length > 12) bucket.waitingCiItems = bucket.waitingCiItems.slice(0, 12);
    bucket.evidenceUrls = collectEvidenceItems({
      existing: [
        ...bucket.openQuestions.flatMap((q) => Array.isArray(q.evidence) ? q.evidence : []),
        ...bucket.orphanedDecisions.flatMap((o) => Array.isArray(o.evidence) ? o.evidence : []),
        ...bucket.openPrs.map((p) => ({ label: `PR #${p.number}`, url: p.url })),
        ...(threadEvidenceByBucket.get(bucket.id) ?? [])
      ],
      limit: 6
    });
    bucket.recentMedia = collectMediaItems({
      existing: [
        ...bucket.openQuestions.flatMap((q) => Array.isArray(q.media) ? q.media : []),
        ...bucket.orphanedDecisions.flatMap((o) => Array.isArray(o.media) ? o.media : []),
        ...(threadMediaByBucket.get(bucket.id) ?? [])
      ],
      limit: 6
    });
    const cfgMeta = configuredMetaByBucket.get(bucket.id) ?? null;
    const projectDirective = ownerDirective?.({ project: bucket.name });
    if (projectDirective) bucket.ownerDirective = projectDirective.kind;
    const explicitGoal = cfgMeta?.explicitGoal ?? null;
    const charterObjective = typeof bucket.charter?.objective === "string" && bucket.charter.objective.trim()
      ? bucket.charter.objective.trim()
      : null;
    const topActiveWorkGoal = (bucket.activeWork ?? [])
      .map((aw) => String(aw?.goal ?? "").trim())
      .find(Boolean) ?? null;
    const topThreadTitle = (() => {
      const titled = (bucket.threads ?? []).filter((t) => {
        const title = typeof t?.title === "string" ? t.title.trim() : "";
        return Boolean(!t.ownerDirective && title && title !== String(t?.key ?? "").trim());
      });
      if (!titled.length) return null;
      const unmuted = titled.filter((t) => !t.muted);
      const pool = unmuted.length ? unmuted : titled;
      const sorted = [...pool].sort((a, b) => (toMs(b?.lastActivityAt) ?? 0) - (toMs(a?.lastActivityAt) ?? 0));
      return sorted[0]?.title?.trim() || null;
    })();
    const rawProjectGoal = explicitGoal || charterObjective || topActiveWorkGoal || topThreadTitle || null;
    bucket.goal = rawProjectGoal ? clampText(redactSecrets(rawProjectGoal), 180) : null;
    bucket.hasExplicitGoal = Boolean(explicitGoal || charterObjective);

    const { stage, stageReason } = deriveProjectStage(bucket, nowMs);
    bucket.stage = stage;
    bucket.stageReason = stageReason;
    bucket.status = deriveProjectStatus(bucket);
    bucket.headline = deriveProjectHeadline(bucket, cfgMeta?.goal ?? null);

    // Honest unmet-goal / dropped-ball tracking: a pinned project with an
    // explicit goal that is not verified done and currently has 0 running
    // agents (or has failing CI / stalled work with 0 running) must NEVER be
    // silently treated as "we're good" in briefs or audits.
    const hasFailingCiPr = Array.isArray(bucket.openPrs)
      && bucket.openPrs.some((p) => p?.ci === "FAILURE" || p?.ci === "ERROR");
    const isUnmetInactiveGoal = Boolean(
      bucket.pinned === true
      && !projectDirective
      && (!bucket.threads.length || bucket.threads.some(t => !t.ownerDirective) || bucket.activeWork.length > 0)
      && bucket.hasExplicitGoal
      && bucket.stage === "idle"
      && (bucket.counts?.running ?? 0) === 0
      && (bucket.counts?.waitingCi ?? 0) === 0
    );
    const isStalledOrRedNoAgent = Boolean(
      !bucket.blockedItems?.some((item) => isActivelyAutoRecoveringItem(item, nowMs))
      && (bucket.counts?.running ?? 0) === 0
      && (bucket.counts?.waitingCi ?? 0) === 0
      && (hasFailingCiPr || (bucket.counts?.blocked ?? 0) > 0 || (bucket.counts?.stalled ?? 0) > 0)
    );
    bucket.goalStatus = bucket.stage === "done"
      ? "verified_done"
      : !bucket.hasExplicitGoal
        ? "no_goal"
        : (isUnmetInactiveGoal || isStalledOrRedNoAgent)
          ? "unmet_inactive"
          : "active";
    bucket.needsFollowUp = Boolean(
      !projectDirective && bucket.pinned === true && (isUnmetInactiveGoal || isStalledOrRedNoAgent)
    );
    bucket.unmetGoalSummary = bucket.needsFollowUp
      ? clampText(
          redactSecrets(
            isStalledOrRedNoAgent && bucket.stageReason && bucket.stageReason !== "Quiet — no active work or pending decisions"
              ? bucket.stageReason
              : `Unmet goal (0 agents running): ${bucket.goal || bucket.name}`
          ),
          160
        )
      : null;
  }

  const matchingProjects = [...buckets.values()].filter((p) => {
    if (filterKey && p.id !== filterKey) return false;
    const isConfigured = configuredMetaByBucket.get(p.id)?.configured === true;
    return p.pinned || isConfigured || p.counts.total > 0 || p.counts.needsYou > 0 || p.counts.activeWork > 0;
  });

  matchingProjects.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const urgA = a.counts.needsYou + a.counts.orphanedNeedsHuman + (a.counts.approvalWaitingWork ?? 0);
    const urgB = b.counts.needsYou + b.counts.orphanedNeedsHuman + (b.counts.approvalWaitingWork ?? 0);
    if (urgB !== urgA) return urgB - urgA;
    if (b.counts.running !== a.counts.running) return b.counts.running - a.counts.running;
    if (b.counts.activeWork !== a.counts.activeWork) return b.counts.activeWork - a.counts.activeWork;
    if (b.counts.total !== a.counts.total) return b.counts.total - a.counts.total;
    const prioDiff = (PRIORITY_RANK[b.priority] ?? 0) - (PRIORITY_RANK[a.priority] ?? 0);
    if (prioDiff !== 0) return prioDiff;
    return String(a.name ?? "").localeCompare(String(b.name ?? ""));
  });

  const maxProjects = Math.max(1, Math.min(100, Number(limit) || 60));
  const projects = matchingProjects.slice(0, maxProjects);
  const scopedOrphaned = filterKey
    ? orphanedDecisions.filter((o) => o.projectId === filterKey)
    : orphanedDecisions;
  const scopedActiveWorkTotal = filterKey
    ? matchingProjects.reduce((sum, p) => sum + p.counts.activeWork, 0)
    : activeWorkTotal;
  const scopedActiveWorkUnowned = filterKey
    ? matchingProjects.reduce((sum, p) => sum + p.activeWork.filter((a) => !a.ownerThreadKey).length, 0)
    : activeWorkUnowned;

  const uniqueNeedsYouIds = new Set();
  for (const p of matchingProjects) {
    for (const q of p.openQuestions) uniqueNeedsYouIds.add(q.id);
  }

  const totals = {
    projects: matchingProjects.length,
    threads: matchingProjects.reduce((sum, p) => sum + p.counts.total, 0),
    running: matchingProjects.reduce((sum, p) => sum + p.counts.running, 0),
    waitingCi: matchingProjects.reduce((sum, p) => sum + p.counts.waitingCi, 0),
    needsYou: uniqueNeedsYouIds.size,
    orphanedNeedsHuman: scopedOrphaned.length,
    blocked: matchingProjects.reduce((sum, p) => sum + p.counts.blocked, 0),
    stalled: matchingProjects.reduce((sum, p) => sum + p.counts.stalled, 0),
    agentWork: matchingProjects.reduce((sum, p) => sum + (p.counts.agentWork ?? 0), 0),
    prNotReady: matchingProjects.reduce((sum, p) => sum + (p.counts.prNotReady ?? 0), 0),
    approvalWaitingWork: matchingProjects.reduce((sum, p) => sum + (p.counts.approvalWaitingWork ?? 0), 0),
    waitingOnYou: matchingProjects.filter((p) => p.stage === "waiting_on_you").length,
    movingForward: matchingProjects.filter((p) => p.stage === "moving_forward").length,
    idle: matchingProjects.filter((p) => p.stage === "idle").length,
    done: matchingProjects.filter((p) => p.stage === "done").length,
    pinned: matchingProjects.filter((p) => p.pinned === true).length,
    activeWorkItems: scopedActiveWorkTotal,
    activeWorkUnowned: scopedActiveWorkUnowned
  };

  const scopedShippedLast24h = (filterKey
    ? allShippedLast24h.filter((s) => s.projectId === filterKey)
    : allShippedLast24h).slice(0, 30);

  const pinnedProjectNames = matchingProjects
    .filter((p) => p.pinned === true)
    .map((p) => p.name);
  const autoUnblockingCount = matchingProjects.reduce(
    (sum, p) => sum + (p.blockedItems ?? []).filter((b) => b?.remediationStatus && !["needs_owner", "held"].includes(b.remediationStatus)).length,
    0
  );
  const ownerBlockedCount = matchingProjects.reduce(
    (sum, p) => {
      const represented = new Set([...p.openQuestions, ...p.orphanedDecisions].map((q) => q.threadKey).filter(Boolean));
      return sum + (p.blockedItems ?? []).filter((b) => b?.remediationStatus === "needs_owner" && !represented.has(b.threadKey)).length;
    },
    0
  );
  const elevatedApprovalWorkCount = matchingProjects.reduce((sum, p) => {
    const hasOtherWait = (p.counts.needsYou ?? 0) > 0
      || (p.counts.orphanedNeedsHuman ?? 0) > 0
      || (p.blockedItems ?? []).some((b) => !b?.remediationStatus || b.remediationStatus === "needs_owner");
    return sum + (hasOtherWait ? 0 : (p.counts.approvalWaitingWork ?? 0));
  }, 0);
  const missingGoalAudit = matchingProjects.filter((p) => {
    if (p.hasExplicitGoal) return false;
    if (p.pinned === true) return true;
    const isActive = p.stage === "waiting_on_you"
      || p.stage === "moving_forward"
      || (p.counts?.activeWork ?? 0) > 0
      || (p.counts?.running ?? 0) > 0
      || (p.counts?.waitingCi ?? 0) > 0
      || (p.counts?.needsYou ?? 0) > 0
      || (p.counts?.orphanedNeedsHuman ?? 0) > 0
      || (p.counts?.blocked ?? 0) > 0;
    return isActive && !p.goal;
  });
  const missingGoalProjects = missingGoalAudit
    .slice(0, 30)
    .map((p) => p.name);
  const overduePinnedGoals = matchingProjects
    .filter((p) => p.pinned === true && p.needsFollowUp === true && !ownerDirective?.({ project: p.name }))
    .map((p) => ({
      name: p.name,
      priority: p.priority ?? "normal",
      goal: p.goal ?? null,
      reason: p.unmetGoalSummary ?? p.stageReason ?? "Unmet goal with 0 agents running",
      openPrCount: Array.isArray(p.openPrs) ? p.openPrs.length : 0,
      latestActivityAt: p.latestActivityAt ?? null
    }))
    .slice(0, 30);
  const summary = {
    pinnedProjects: pinnedProjectNames.length,
    totalProjects: matchingProjects.length,
    needsHumanDecisionCount: totals.needsYou + totals.orphanedNeedsHuman + ownerBlockedCount + elevatedApprovalWorkCount,
    autoUnblockingCount,
    shippedLast24hCount: scopedShippedLast24h.length,
    missingGoalCount: missingGoalAudit.length,
    missingGoalProjects,
    overduePinnedGoalCount: overduePinnedGoals.length,
    overduePinnedGoals
  };
  const briefPrompt = buildConciseBriefTrigger({
    cadence: "live",
    summary,
    pinnedProjects: pinnedProjectNames,
    totalProjects: matchingProjects.length
  });

  return {
    at: new Date(nowMs).toISOString(),
    snapshotAt: snapshot?.at ?? null,
    totals,
    summary,
    shippedLast24h: scopedShippedLast24h,
    briefPrompt,
    orphanedDecisions: scopedOrphaned.slice(0, 40),
    projects
  };
}

/**
 * Self-healing invariant: every unmuted `needs-human` / `ready-needs-human`
 * thread with an unanswered agent ask MUST have an open decision question.
 *
 * Skips threads whose owner already answered/dismissed a question AFTER the
 * thread's latest agent message so intentional dismissals are respected, and
 * threads whose ask was already considered and closed (consideredAsks) or
 * that the next scan would close as stale: one card per agent message.
 */
export function reconcileOrphanedDecisions(supervisor, { now = Date.now() } = {}) {
  const store = supervisor?.store;
  if (!store || typeof store.upsertQuestion !== "function") return { surfaced: [], checked: 0 };
  const snap = store.state?.snapshot;
  const threads = Array.isArray(snap?.threads) ? snap.threads : [];
  const muted = store.state?.muted ?? {};
  const openQuestions = store.openQuestions?.() ?? [];
  const allQuestions = Array.isArray(store.state?.questions) ? store.state.questions : [];

  const openThreadKeys = new Set();
  const threadByKey = new Map(threads.filter(t => t?.key).map(t => [t.key, t]));
  for (const q of openQuestions) {
    const ownerDecision = needsOwnerDecision(q);
    const isEnriching = q?.compiledDecision?.status === "enriching";
    const keys = [q?.threadKey, ...(q?.threadKeys ?? [])].filter(Boolean);
    for (const key of keys) {
      if (ownerDecision || isEnriching || isInternalAskForTurn(q, threadByKey.get(key))) openThreadKeys.add(key);
    }
  }

  const surfaced = [];
  let checked = 0;

  const followupReminderHours = supervisor?.store?.preferences?.()?.followupReminderHours ?? null;

  for (const thread of threads) {
    if (!thread?.key || thread.excluded || thread.archived) continue;
    if (isSelfThread(thread, supervisor?.config)) continue;
    const failover = store.providerFailoverFor?.(thread.key) ?? null;
    if (failover?.newKey && failover.newKey !== thread.key) {
      const linkMs = toMs(failover.at);
      const ownerMs = toMs(thread.lastOwnerAt) ?? toMs(thread.lastUserAt);
      if (!linkMs || !ownerMs || ownerMs <= linkMs) continue;
    }
    if (!needsHumanThread(thread)) continue;
    if (isMutedThread(muted, thread.key, now) || supervisor.ownerDirective?.(thread)) continue;
    checked += 1;
    if (openThreadKeys.has(thread.key)) continue;

    if (isThreadSettledOrHeld(thread, { allQuestions, dismissedAgentTurns: store.state?.dismissedAgentTurns, consideredAsks: store.state?.consideredAsks, now, followupReminderHours })) continue;
    const ask = recoveredAsk(thread);
    if (isStaleAsk(thread, ask, { terminalPrs: store.state?.terminalPrs, now })) continue;

    const agentMs = toMs(thread.lastAgentAt) ?? toMs(thread.lastActivityAt);
    const originalMessage = !thread.lastAgentPreviewOnly ? thread.lastAgentFull ?? null : null;
    const prRef = thread.pr?.ref ?? thread.prRefs?.[0] ?? null;
    const stamp = agentMs ? String(agentMs) : String(Math.floor(now / 3_600_000));
    const dedupeKey = `reconcile:${thread.key}:${stamp}`;

    const q = store.upsertQuestion({
      dedupeKey,
      ...ask,
      threadKey: thread.key,
      prRef,
      playbook: "portfolio-reconcile",
      originalMessage,
      agentAskedAt: thread.lastAgentAt ?? null
    });
    if (q && q.status === "open" && !q.suppressed) {
      openThreadKeys.add(thread.key);
      surfaced.push({ questionId: q.id, threadKey: thread.key, title: q.title });
    }
  }

  return { surfaced, checked };
}
