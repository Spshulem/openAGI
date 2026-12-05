// Canonical Supervisor Portfolio projection & orphaned-decision reconciliation.
//
// Unifies the four fragmented fleet stores (snapshot threads, open questions,
// Active Work goals, and custom organization projects) into one fast, cached,
// case-normalized portfolio view so both UIs and the Supervisor LLM see the
// exact same truth across all projects — and ensures no unmuted `needs-human`
// thread can silently vanish without an active decision item.

import { clampText, isSelfThread, redactSecrets } from "./contracts.js";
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

/**
 * Build the single canonical portfolio view from cached fleet state.
 * Pure, synchronous, and O(threads + questions + activeWork) (<5ms).
 */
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
  const ensureBucket = (rawName) => {
    const resolvedName = resolveProjectAlias(rawName, projectAliases);
    const id = normalizeProjectKey(resolvedName);
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = {
        id,
        name: String(resolvedName ?? "").trim() || id,
        counts: {
          running: 0,
          waitingCi: 0,
          needsYou: 0,
          orphanedNeedsHuman: 0,
          stalled: 0,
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
    } else {
      bucket.name = preferredDisplayName(bucket.name, resolvedName);
    }
    return bucket;
  };

  for (const proj of customProjects) {
    if (proj?.name) ensureBucket(proj.name);
  }

  const orphanedDecisions = [];
  const attachedOpenQIds = new Set();

  for (const t of threads) {
    if (!t?.key || t.excluded) continue;
    const projName = projectFromThread(t, threadAssignments);
    const bucket = ensureBucket(projName);
    const bucketSeenQ = seenQuestionIdsByBucket.get(bucket.id);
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
    if (t.state === "running") bucket.counts.running += 1;
    else if (t.state === "waiting-ci") bucket.counts.waitingCi += 1;
    else if (t.state === "done") bucket.counts.done += 1;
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
          prRef: t.pr?.ref ?? t.prRefs?.[0] ?? null,
          lastAgentAt: t.lastAgentAt ?? null,
          lastOwnerAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastUserAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastAgentText: clampText(redactSecrets(t.lastAgentText ?? t.lastAgentTail ?? ""), 280) || null
        };
        bucket.orphanedDecisions.push(orphan);
        orphanedDecisions.push(orphan);
      }
    } else if (t.state === "stopped" || t.state === "idle-no-pr" || t.state === "pr-not-ready" || t.state === "infra-blocked") {
      bucket.counts.stalled += 1;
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
    const bucket = ensureBucket(prRepo || "General");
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
    const bucket = ensureBucket(rawProj);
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

  const matchingProjects = [...buckets.values()].filter((p) => {
    if (filterKey && p.id !== filterKey) return false;
    return p.counts.total > 0 || p.counts.needsYou > 0 || p.counts.activeWork > 0;
  });

  matchingProjects.sort((a, b) => {
    const urgA = a.counts.needsYou + a.counts.orphanedNeedsHuman;
    const urgB = b.counts.needsYou + b.counts.orphanedNeedsHuman;
    if (urgB !== urgA) return urgB - urgA;
    if (b.counts.running !== a.counts.running) return b.counts.running - a.counts.running;
    if (b.counts.activeWork !== a.counts.activeWork) return b.counts.activeWork - a.counts.activeWork;
    return b.counts.total - a.counts.total;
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
    stalled: matchingProjects.reduce((sum, p) => sum + p.counts.stalled, 0),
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
