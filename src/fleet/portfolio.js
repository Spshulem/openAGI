// Canonical Supervisor Portfolio projection & orphaned-decision reconciliation.
//
// Unifies the four fragmented fleet stores (snapshot threads, open questions,
// Active Work goals, and custom organization projects) into one fast, cached,
// case-normalized portfolio view so both UIs and the Supervisor LLM see the
// exact same truth across all projects — and ensures no unmuted `needs-human`
// thread can silently vanish without an active decision item.

import { clampText, isSelfThread, parsePrRef, prUrlForRef, redactSecrets } from "./contracts.js";
import { needsOwnerDecision } from "./cards.js";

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
  return thread?.state === "needs-human" || thread?.state === "ready-needs-human";
}

function isQuestionAllMuted(q, muted, now) {
  const keys = [q?.threadKey, ...(Array.isArray(q?.threadKeys) ? q.threadKeys : [])].filter(Boolean);
  return keys.length > 0 && keys.every((k) => isMutedThread(muted, k, now));
}

function isThreadSettledOrHeld(thread, { allQuestions = [], now = Date.now(), followupReminderHours = null } = {}) {
  const agentMs = toMs(thread.lastAgentAt) ?? toMs(thread.lastActivityAt);
  const userMs = toMs(thread.lastOwnerAt) ?? toMs(thread.lastUserAt);
  // If the owner replied AFTER the latest agent ask, the agent isn't waiting on us.
  if (agentMs !== null && userMs !== null && userMs > agentMs) return true;

  const coversThread = (q) => q && (q.threadKey === thread.key || (Array.isArray(q.threadKeys) && q.threadKeys.includes(thread.key)));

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
    const reasonText = String(q.reviewReason ?? q.resolveReason ?? "");
    const closedForMergedPr = /\b(?:merged|closed)\b/i.test(reasonText)
      && !/\b(?:owner|user)\s+(?:replied|answered|already\s+answered|chose|approved|decided|confirmed)\b/i.test(reasonText);
    const prIsClosed = thread.pr?.state === "MERGED" || thread.pr?.state === "CLOSED";
    const prClosedMs = toMs(thread.pr?.mergedAt) ?? toMs(thread.pr?.closedAt);
    if (closedForMergedPr && prIsClosed && prClosedMs !== null && effectiveAgentMs !== null && effectiveAgentMs > prClosedMs) {
      return false;
    }
    return (now - reviewedMs) < 24 * 60 * 60 * 1000;
  });
  return validReviewHold;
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

function recommendedActionForBlocked(thread) {
  const reason = String(thread?.reason ?? "").trim();
  const state = String(thread?.state ?? "").trim();
  const prRef = thread?.pr?.ref ?? thread?.prRefs?.[0] ?? null;
  const parsedPr = parsePrRef(prRef);
  const prNum = Number.isFinite(Number(thread?.pr?.number)) && Number(thread.pr.number) > 0
    ? Number(thread.pr.number)
    : (parsedPr?.number ?? null);
  const ci = String(thread?.pr?.ci?.state ?? (typeof thread?.pr?.ci === "string" ? thread.pr.ci : "") ?? thread?.pr?.ciState ?? "").toUpperCase();

  if (ci === "FAILURE" || ci === "ERROR" || /\b(?:ci\b.*fail|checks?\s+fail|tests?\s+fail|red\s+ci|build\s+fail)/i.test(reason)) {
    return prNum
      ? `Fix failing CI checks on PR #${prNum} and rerun verification.`
      : "Fix failing CI checks and rerun verification.";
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
  if (state === "infra-blocked" || /\b(?:auth|token|rate\s*limit|quota|offline|unreachable|infra|503|401)\b/i.test(reason)) {
    return reason
      ? `Resolve infrastructure blocker (${clampText(redactSecrets(reason), 90)}) and retry.`
      : "Resolve the infrastructure or provider blocker and retry the session.";
  }
  if (state === "stopped") {
    return "Unblock or retry the stopped session so it can complete its task.";
  }
  return prNum
    ? `Inspect PR #${prNum} blockers (${clampText(redactSecrets(reason || "not ready"), 80)}) and push a fix.`
    : "Inspect the blocker on this session and push a fix or retry.";
}

function remediationStatusForBlocker(thread) {
  const decisionAction = String(thread?.decision?.action ?? "").trim().toLowerCase();
  const decisionReason = String(thread?.decision?.reason ?? "");
  const errKind = String(thread?.error?.kind ?? "").trim().toLowerCase();
  const reason = String(thread?.reason ?? "");
  const combined = `${reason} ${decisionReason} ${errKind}`;
  if (
    decisionAction === "ask-user"
    || thread?.decision?.question
    || errKind === "logged-out"
    || errKind === "disk-full"
    || /\b(?:exhausted|logged[- ]?out|disk[- ]?full|needs owner|owner blocker|manual)\b/i.test(combined)
  ) {
    return "needs_owner";
  }
  if (
    errKind === "model-limit"
    || /\b(?:switch(?:ing)?\s+model|failover|model[- ]?limit|server_is_overloaded|at capacity|503)\b/i.test(combined)
  ) {
    if (decisionAction === "nudge" || decisionAction === "wait" || errKind === "model-limit") {
      return "switching_model";
    }
  }
  if (decisionAction === "nudge" || decisionAction === "wait") {
    return "auto_retrying";
  }
  return "needs_owner";
}

function deriveProjectStage(bucket) {
  const c = bucket.counts;
  const needsCount = (c.needsYou ?? 0) + (c.orphanedNeedsHuman ?? 0);
  const blockedItems = Array.isArray(bucket.blockedItems) ? bucket.blockedItems : [];
  const ownerBlockedCount = blockedItems.length > 0
    ? blockedItems.filter((item) => item?.remediationStatus === "needs_owner").length
    : (c.blocked ?? 0);
  const autoRecoveringCount = Math.max(0, (c.blocked ?? 0) - ownerBlockedCount);
  const runningCount = c.running ?? 0;
  const waitingCiCount = c.waitingCi ?? 0;
  const agentWorkCount = c.agentWork ?? 0;
  const approvedDone = bucket.approvedDone === true;

  if (needsCount > 0) {
    return {
      stage: "waiting_on_you",
      stageReason: `${needsCount} decision${needsCount === 1 ? "" : "s"} waiting on you`
    };
  }
  if (ownerBlockedCount > 0) {
    return {
      stage: "waiting_on_you",
      stageReason: `${ownerBlockedCount} blocked session${ownerBlockedCount === 1 ? "" : "s"} need${ownerBlockedCount === 1 ? "s" : ""} unblocking`
    };
  }
  if (runningCount > 0 || waitingCiCount > 0 || agentWorkCount > 0 || autoRecoveringCount > 0) {
    const parts = [];
    if (runningCount > 0) parts.push(`${runningCount} running`);
    if (waitingCiCount > 0) parts.push(`${waitingCiCount} waiting on CI`);
    if (agentWorkCount > 0) parts.push(`${agentWorkCount} agent work`);
    if (autoRecoveringCount > 0) parts.push(`${autoRecoveringCount} auto-recovering`);
    return {
      stage: "moving_forward",
      stageReason: parts.join(" · ")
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
  if ((c.needsYou ?? 0) > 0 || (c.orphanedNeedsHuman ?? 0) > 0) return "needs-you";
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
  if (typeof proj?.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(proj.repo.trim())) {
    return proj.repo.trim();
  }
  for (const m of Array.isArray(proj?.matchers) ? proj.matchers : []) {
    if (typeof m === "string" && /^[^/\s]+\/[^/\s]+$/.test(m.trim())) {
      return m.trim();
    }
  }
  return null;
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
 * PR ref/title, or workspace — so customer/product projects like Loopit,
 * Brex, BoB, Sales, StayVista, SIWC, Strictly, Paid Ads, and AI-SEO receive
 * their live threads instead of all piling into one generic monorepo bucket.
 */
function resolvePinnedProjectForThread(thread, customProjects, defaultName, threadAssignments) {
  if (thread?.key && typeof threadAssignments?.[thread.key] === "string" && threadAssignments[thread.key].trim()) {
    return defaultName;
  }
  const pinnedList = (Array.isArray(customProjects) ? customProjects : []).filter((p) => p?.pinned === true && p?.name);
  if (!pinnedList.length) return defaultName;

  const prRef = String(thread?.pr?.ref ?? thread?.prRefs?.[0] ?? "").trim();
  const prRepo = parsePrRef(prRef)?.repo?.toLowerCase() ?? null;
  const prNum = parsePrRef(prRef)?.number ?? null;

  // 1. If the attached PR belongs to a specific non-monorepo pinned repo
  //    (e.g. spshulem/ai-seo#18 on an openAGI workspace thread), route to that repo's project.
  if (prRepo) {
    const repoMatch = pinnedList.find((p) => {
      const cfgRepo = repoFromConfiguredProject(p)?.toLowerCase();
      return cfgRepo && cfgRepo === prRepo && cfgRepo !== "buildbetter-app/buildbetter";
    });
    if (repoMatch) return repoMatch.name;
  }

  // Protect dedicated non-monorepo pinned repos (e.g. bb-website, bb-recorder, ai-seo)
  // from being stolen by generic topic keywords like "Sales" unless the item came from
  // the monorepo, openAGI, or a generic bucket.
  const defaultLower = String(defaultName ?? "").trim().toLowerCase();
  const GENERIC_MONOREPO_IDS = new Set(["buildbetter", "general"]);
  const threadRepo = String(thread?.repo ?? "").trim().toLowerCase();
  const dedicatedNonMonorepo = pinnedList.find((p) => {
    const cfgRepo = repoFromConfiguredProject(p)?.toLowerCase();
    return cfgRepo && cfgRepo === threadRepo && cfgRepo !== "buildbetter-app/buildbetter";
  });
  if (dedicatedNonMonorepo && !GENERIC_MONOREPO_IDS.has(defaultLower)) {
    return dedicatedNonMonorepo.name;
  }

  const alreadyDedicatedPinned = pinnedList.find((p) => {
    const id = normalizeProjectKey(p.name);
    return id === defaultLower && !GENERIC_MONOREPO_IDS.has(id);
  });
  if (alreadyDedicatedPinned) {
    return alreadyDedicatedPinned.name;
  }

  const haystack = [
    thread?.title,
    thread?.branch,
    thread?.pr?.title,
    prRef,
    thread?.workspace,
    defaultName
  ].filter(Boolean).join(" | ");
  if (!haystack) return defaultName;

  let best = null;
  let bestScore = 0;
  for (const proj of pinnedList) {
    const projId = normalizeProjectKey(proj.name);
    const matchers = [
      ...(Array.isArray(proj.matchers) ? proj.matchers : []),
      proj.name
    ].map((m) => String(m ?? "").trim()).filter((m) => m.length >= 2);

    let score = 0;
    for (const m of matchers) {
      const ml = m.toLowerCase();
      // Skip broad repo catch-all matchers when evaluating specific subprojects
      if (ml === "buildbetter" || ml === "buildbetter-app/buildbetter" || ml === "general") continue;
      if (prNum && (ml === String(prNum) || ml.endsWith(`#${prNum}`))) {
        score = Math.max(score, 100);
      } else if (tokenMatchesText(haystack, m)) {
        const specificity = GENERIC_MONOREPO_IDS.has(projId) ? 10 : 50 + Math.min(20, m.length);
        score = Math.max(score, specificity);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = proj.name;
    }
  }
  if (best && (GENERIC_MONOREPO_IDS.has(defaultLower) || bestScore >= 50)) {
    return best;
  }
  return defaultName;
}

export function buildCanonicalPortfolio({
  snapshot = null,
  openQuestions = [],
  allQuestions = null,
  awaitingReviewIds = null,
  followupReminderHours = null,
  activeWorkItems = [],
  organization = null,
  muted = {},
  now = Date.now(),
  projectFilter = null,
  limit = 60
} = {}) {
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
  const resolvedFilter = projectFilter ? resolveProjectAlias(projectFilter, projectAliases) : null;
  const filterKey = resolvedFilter ? normalizeProjectKey(resolvedFilter) : null;

  const openQuestionByThread = new Map();
  const heldThreadKeys = new Set();
  for (const q of questions) {
    if (!q || q.status !== "open" || !needsOwnerDecision(q)) continue;
    if (isQuestionAllMuted(q, muted, now)) continue;
    const keys = [q.threadKey, ...(Array.isArray(q.threadKeys) ? q.threadKeys : [])].filter(Boolean);
    if (heldIds.has(q.id)) {
      for (const k of keys) heldThreadKeys.add(k);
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
          done: 0,
          total: 0,
          activeWork: 0
        },
        latestActivityAt: null,
        openQuestions: [],
        orphanedDecisions: [],
        activeWork: [],
        threads: []
      };
      buckets.set(id, bucket);
      seenQuestionIdsByBucket.set(id, new Set());
      openPrsByBucket.set(id, new Map());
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
    if (proj.charter && typeof proj.charter === "object") {
      bucket.charter = structuredClone(proj.charter);
    }
    const cfgRepo = repoFromConfiguredProject(proj);
    if (cfgRepo && !bucket.repo) bucket.repo = cfgRepo;
    configuredMetaByBucket.set(bucket.id, {
      configured: true,
      goal: (typeof proj.goal === "string" && proj.goal.trim() ? proj.goal.trim() : null)
        ?? (typeof proj.charter?.objective === "string" && proj.charter.objective.trim() ? proj.charter.objective.trim() : null)
    });
  }

  const orphanedDecisions = [];
  const attachedOpenQIds = new Set();

  for (const t of threads) {
    if (!t?.key || t.excluded) continue;
    const rawProjName = projectFromThread(t, threadAssignments);
    const projName = resolvePinnedProjectForThread(t, customProjects, rawProjName, threadAssignments);
    const bucket = ensureBucket(projName);
    const bucketSeenQ = seenQuestionIdsByBucket.get(bucket.id);
    if (!bucket.repo && typeof t.repo === "string" && t.repo.includes("/")) {
      bucket.repo = t.repo.trim();
    }
    if (t.pr && typeof t.pr === "object") {
      addOpenPrToBucket(bucket.id, t.pr);
      if (!bucket.repo) {
        const prRepo = parsePrRef(t.pr.ref)?.repo;
        if (prRepo) bucket.repo = prRepo;
      }
    }
    bucket.counts.total += 1;
    const actAt = t.lastActivityAt ?? t.lastAgentAt ?? null;
    if (actAt && (!bucket.latestActivityAt || String(actAt) > bucket.latestActivityAt)) {
      bucket.latestActivityAt = actAt;
    }

    const qList = openQuestionByThread.get(t.key) ?? [];
    for (const q of qList) {
      attachedOpenQIds.add(q.id);
      if (bucketSeenQ.has(q.id)) continue;
      bucketSeenQ.add(q.id);
      bucket.counts.needsYou += 1;
      bucket.openQuestions.push({
        id: q.id,
        kind: q.kind ?? null,
        title: clampText(q.title ?? "", 140),
        threadKey: q.threadKey ?? t.key,
        prRef: q.prRef ?? t.pr?.ref ?? null,
        createdAt: q.createdAt ?? null
      });
    }

    const threadMuted = isMutedThread(muted, t.key, now);
    const threadPrRef = t.pr?.ref ?? t.prRefs?.[0] ?? null;
    const threadPrUrl = (typeof t.pr?.url === "string" && t.pr.url.trim() ? t.pr.url.trim() : null) ?? (threadPrRef ? prUrlForRef(threadPrRef) : null);
    if (t.state === "running") bucket.counts.running += 1;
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
        && !isThreadSettledOrHeld(t, { allQuestions: historyQuestions, now, followupReminderHours })
      ) {
        bucket.counts.orphanedNeedsHuman += 1;
        const orphan = {
          threadKey: t.key,
          project: bucket.name,
          projectId: bucket.id,
          title: clampText(t.title ?? t.key, 140),
          state: t.state,
          reason: clampText(t.reason ?? "needs owner decision", 160),
          prRef: threadPrRef,
          lastAgentAt: t.lastAgentAt ?? null,
          lastOwnerAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastUserAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastAgentText: clampText(redactSecrets(t.lastAgentText ?? t.lastAgentTail ?? ""), 280) || null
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
      const remediationStatus = remediationStatusForBlocker(t);
      bucket.counts.blocked += 1;
      bucket.counts.stalled += 1;
      bucket.blockedItems.push({
        threadKey: t.key,
        title: clampText(redactSecrets(t.title ?? t.key), 140),
        prRef: threadPrRef,
        prUrl: threadPrUrl,
        state: t.state,
        reason: clampText(redactSecrets(t.reason ?? t.state), 180),
        recommendedAction: clampText(recommendedActionForBlocked(t), 180),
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
      lastActivityAt: actAt
    });
  }

  // Attach any open questions not linked to an in-scope thread
  for (const q of questions) {
    if (!q || q.status !== "open" || !needsOwnerDecision(q) || heldIds.has(q.id) || isQuestionAllMuted(q, muted, now) || attachedOpenQIds.has(q.id)) continue;
    attachedOpenQIds.add(q.id);
    const prRepo = typeof q.prRef === "string" && q.prRef.includes("/") ? q.prRef.split("#")[0].split("/").pop() : null;
    const rawQProj = prRepo || "General";
    const resolvedQProj = resolvePinnedProjectForThread(
      { key: q.threadKey ?? null, title: q.title ?? "", pr: q.prRef ? { ref: q.prRef } : null },
      customProjects,
      rawQProj,
      threadAssignments
    );
    const bucket = ensureBucket(resolvedQProj);
    const bucketSeenQ = seenQuestionIdsByBucket.get(bucket.id);
    if (bucketSeenQ.has(q.id)) continue;
    bucketSeenQ.add(q.id);
    bucket.counts.needsYou += 1;
    bucket.openQuestions.push({
      id: q.id,
      kind: q.kind ?? null,
      title: clampText(q.title ?? "", 140),
      threadKey: q.threadKey ?? null,
      prRef: q.prRef ?? null,
      createdAt: q.createdAt ?? null
    });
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
      threadAssignments
    );
    const bucket = ensureBucket(resolvedAwProj);
    if (item.pinned === true) bucket.pinned = true;
    if (item.urgency) bucket.priority = higherPriority(bucket.priority, item.urgency);
    if (!bucket.repo && typeof item.repo === "string" && item.repo.includes("/")) {
      bucket.repo = item.repo.trim();
    }
    bucket.counts.activeWork += 1;
    bucket.activeWork.push({
      id: item.id,
      goal: clampText(item.goal ?? "", 180),
      nextAction: clampText(item.nextAction ?? "", 160) || null,
      permittedNudges: item.permittedNudges ?? "propose_only",
      ownerThreadKey: item.owner?.threadKey ?? null,
      prRef: item.prRef ?? null
    });
  }

  const byNewestActivity = (a, b) => (toMs(b?.lastActivityAt) ?? 0) - (toMs(a?.lastActivityAt) ?? 0);
  for (const bucket of buckets.values()) {
    const prMap = openPrsByBucket.get(bucket.id);
    bucket.openPrs = prMap ? [...prMap.values()] : [];
    bucket.blockedItems.sort(byNewestActivity);
    if (bucket.blockedItems.length > 12) bucket.blockedItems = bucket.blockedItems.slice(0, 12);
    bucket.waitingCiItems.sort(byNewestActivity);
    if (bucket.waitingCiItems.length > 12) bucket.waitingCiItems = bucket.waitingCiItems.slice(0, 12);
    const { stage, stageReason } = deriveProjectStage(bucket);
    bucket.stage = stage;
    bucket.stageReason = stageReason;
    bucket.status = deriveProjectStatus(bucket);
    bucket.headline = deriveProjectHeadline(bucket, configuredMetaByBucket.get(bucket.id)?.goal ?? null);
  }

  const matchingProjects = [...buckets.values()].filter((p) => {
    if (filterKey && p.id !== filterKey) return false;
    const isConfigured = configuredMetaByBucket.get(p.id)?.configured === true;
    return p.pinned || isConfigured || p.counts.total > 0 || p.counts.needsYou > 0 || p.counts.activeWork > 0;
  });

  matchingProjects.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const urgA = a.counts.needsYou + a.counts.orphanedNeedsHuman;
    const urgB = b.counts.needsYou + b.counts.orphanedNeedsHuman;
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
    waitingOnYou: matchingProjects.filter((p) => p.stage === "waiting_on_you").length,
    movingForward: matchingProjects.filter((p) => p.stage === "moving_forward").length,
    idle: matchingProjects.filter((p) => p.stage === "idle").length,
    done: matchingProjects.filter((p) => p.stage === "done").length,
    pinned: matchingProjects.filter((p) => p.pinned === true).length,
    activeWorkItems: scopedActiveWorkTotal,
    activeWorkUnowned: scopedActiveWorkUnowned
  };

  return {
    at: new Date(typeof now === "number" ? now : Date.now()).toISOString(),
    snapshotAt: snapshot?.at ?? null,
    totals,
    orphanedDecisions: scopedOrphaned.slice(0, 40),
    projects
  };
}

/**
 * Self-healing invariant: every unmuted `needs-human` / `ready-needs-human`
 * thread with an unanswered agent ask MUST have an open decision question.
 *
 * Skips threads whose owner already answered/dismissed a question AFTER the
 * thread's latest agent message so intentional dismissals are respected.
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
  for (const q of openQuestions) {
    if (!needsOwnerDecision(q)) continue;
    if (q?.threadKey) openThreadKeys.add(q.threadKey);
    for (const k of q?.threadKeys ?? []) openThreadKeys.add(k);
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
    if (isMutedThread(muted, thread.key, now)) continue;
    checked += 1;
    if (openThreadKeys.has(thread.key)) continue;

    if (isThreadSettledOrHeld(thread, { allQuestions, now, followupReminderHours })) continue;
    // Never surface a stale post-merge card from portfolio reconciliation when
    // the thread's only attached PR has a known merged/closed timestamp and the
    // agent did not ask again after it closed. When closure time is unknown,
    // preserve the decision rather than suppressing fresh work on a reused chat.
    if (thread.pr && ["MERGED", "CLOSED"].includes(String(thread.pr.state ?? "").toUpperCase())) {
      const prClosedMs = toMs(thread.pr.mergedAt) ?? toMs(thread.pr.closedAt);
      const lastAgentMs = toMs(thread.lastAgentAt);
      if (prClosedMs !== null && (!lastAgentMs || lastAgentMs <= prClosedMs)) continue;
    }

    const agentMs = toMs(thread.lastAgentAt) ?? toMs(thread.lastActivityAt);
    const askText = clampText(redactSecrets(thread.lastAgentText ?? thread.lastAgentTail ?? ""), 900);
    const prRef = thread.pr?.ref ?? thread.prRefs?.[0] ?? null;
    const isReady = thread.state === "ready-needs-human";
    const stamp = agentMs ? String(agentMs) : String(Math.floor(now / 3_600_000));
    const dedupeKey = `reconcile:${thread.key}:${stamp}`;
    const title = clampText(
      `${thread.title || thread.workspace || thread.key}: ${thread.reason || (isReady ? "ready for owner decision" : "needs owner decision")}`,
      140
    );
    const body = askText || `Thread is waiting on your decision (${thread.reason || thread.state}).`;
    const options = isReady ? ["merge", "open thread", "dismiss"] : ["open thread", "dismiss"];

    const q = store.upsertQuestion({
      dedupeKey,
      kind: isReady ? "ready" : "agent-ask",
      threadKey: thread.key,
      prRef,
      title,
      body,
      options,
      playbook: "portfolio-reconcile",
      askContext: askText || null,
      agentAskedAt: thread.lastAgentAt ?? null
    });
    if (q && q.status === "open" && !q.suppressed) {
      openThreadKeys.add(thread.key);
      surfaced.push({ questionId: q.id, threadKey: thread.key, title: q.title });
    }
  }

  return { surfaced, checked };
}
