// Zero-purgatory explicit session lifecycle classifier for the Fleet Supervisor.
//
// Assigns every discovered Paseo/coding session (including sessions older than
// the 7-day active scan window) one explicit, mutually-exclusive status tag so
// no session sits silently uncategorized:
//   - active              : running, initializing, or waiting on CI/local verify
//   - needs_you           : open genuine owner decision or permission prompt
//   - ready_to_merge      : open non-draft green PR awaiting review/merge
//   - standing_project    : explicitly ongoing workspace/coordinator/steward/self chat
//   - stalled_needs_nudge : interrupted/aborted, errored, red/conflicting PR, or active unverified goal
//   - ready_to_archive    : superseded failover, verified close-out, merged-PR idle, or dormant >7d with no open work
//   - archived            : already archived

import { clampText, isSelfThread, redactSecrets } from "./contracts.js";
import { needsOwnerDecision } from "./cards.js";
import { prReadiness } from "./classify.js";
import { evaluateCloseoutForThread } from "./cleanup.js";
import { resolveCloseoutChecklist } from "./preferences.js";

export const SESSION_LIFECYCLE_STATUSES = Object.freeze([
  "active",
  "needs_you",
  "ready_to_merge",
  "standing_project",
  "stalled_needs_nudge",
  "ready_to_archive",
  "archived"
]);

export const SESSION_OWNER_TAGS = Object.freeze(["standing_project", "finite"]);

const DAY_MS = 24 * 60 * 60 * 1000;
const DORMANT_ARCHIVE_MS = 7 * DAY_MS;
const MERGED_IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;

function toMs(iso) {
  const ms = Date.parse(String(iso ?? ""));
  return Number.isFinite(ms) ? ms : null;
}

export function classifySessionLifecycle(
  thread,
  {
    openQuestions = [],
    allQuestions = [],
    pr = null,
    activeGoal = null,
    failover = null,
    closeout = null,
    ownerTag = null,
    config = null,
    now = Date.now()
  } = {}
) {
  const key = String(thread?.key ?? "");
  if (thread?.archived || thread?.state === "archived") {
    return { status: "archived", reason: "already archived", recommendedAction: "none" };
  }

  const normalizedTag = String(ownerTag?.tag ?? ownerTag ?? "").trim().toLowerCase();
  const goalState = String(activeGoal?.state ?? activeGoal?.status ?? "").trim().toLowerCase();
  const goalOpen = Boolean(activeGoal && !activeGoal.archivedAt && goalState !== "done");
  const isStanding = normalizedTag === "standing_project"
    || (activeGoal?.kind === "standing" && goalOpen)
    || isSelfThread(thread, config);

  // 1. Active / running / waiting on CI always stays "active" (even for standing projects).
  const agentStatus = String(thread?.agentStatus ?? "").toLowerCase();
  const threadState = String(thread?.state ?? "").toLowerCase();
  if (
    agentStatus === "running"
    || threadState === "running"
    || threadState === "waiting-ci"
    || threadState === "local-verify"
  ) {
    return {
      status: "active",
      reason: threadState === "waiting-ci" ? "waiting on CI" : "turn in progress",
      recommendedAction: "monitor"
    };
  }

  // 2. Dead failover source superseded by a live continuation (with no newer owner message).
  if (failover?.newKey && failover.newKey !== key) {
    const linkMs = toMs(failover.at);
    const ownerMs = toMs(thread?.lastUserAt);
    if (!linkMs || !ownerMs || ownerMs <= linkMs) {
      return {
        status: "ready_to_archive",
        reason: `superseded by failover continuation ${failover.newKey}`,
        recommendedAction: "archive"
      };
    }
  }

  // 3. Open PR readiness takes priority for non-archived code sessions — reuse
  // canonical `prReadiness()` checks (CI, gates, unresolved review threads,
  // CHANGES_REQUESTED, mergeability, Codex review, UI QA, draft) so unfinished
  // PRs are never recommended for merge.
  const effectivePr = pr ?? thread?.pr ?? null;
  const prState = String(effectivePr?.state ?? "").toUpperCase();
  const prIsDraft = Boolean(effectivePr?.isDraft);
  const prBlockers = Array.isArray(thread?.blockers) ? thread.blockers : [];
  const readiness = effectivePr ? prReadiness(effectivePr) : null;
  if (
    (threadState === "ready-needs-human" && (!readiness || readiness.ready || readiness.onlyHumanLeft))
    || (
      prState === "OPEN"
      && !prIsDraft
      && prBlockers.length === 0
      && Boolean(readiness && (readiness.ready || readiness.onlyHumanLeft))
    )
  ) {
    return {
      status: "ready_to_merge",
      reason: effectivePr?.ref ? `${effectivePr.ref} is green and ready for review/merge` : "open PR ready for review/merge",
      recommendedAction: "review_and_merge"
    };
  }

  // 4. Genuine open Needs You decision or live unanswered permission prompt.
  const openDecision = (Array.isArray(openQuestions) ? openQuestions : []).find((q) =>
    q && q.status === "open"
    && needsOwnerDecision(q)
    && (q.threadKey === key || (Array.isArray(q.threadKeys) && q.threadKeys.includes(key)))
  );
  const pendingPermId = thread?.meta?.pendingPermission?.id ?? null;
  const permAlreadyAnswered = Boolean(
    pendingPermId
    && Array.isArray(allQuestions)
    && allQuestions.some((q) =>
      q && q.status !== "open"
      && q.kind === "prompt"
      && q.threadKey === key
      && q.meta?.paseoPermissionId === pendingPermId
    )
  );
  if (openDecision || (thread?.meta?.blockedOnOwner === true && !permAlreadyAnswered)) {
    return {
      status: "needs_you",
      reason: openDecision
        ? clampText(redactSecrets(openDecision.title || openDecision.kind || "open owner decision"), 120)
        : "blocked on permission prompt",
      recommendedAction: "decide"
    };
  }

  // 5. Standing projects / coordinators / self threads stay explicitly open even when idle.
  if (isStanding) {
    const standingReason = normalizedTag === "standing_project"
      ? (ownerTag?.note ? `standing project (${clampText(ownerTag.note, 80)})` : "owner-tagged standing project")
      : activeGoal?.kind === "standing"
        ? `standing steward (${clampText(activeGoal.goal || activeGoal.project || "ongoing", 80)})`
        : "protected supervisor/self coordinator session";
    return {
      status: "standing_project",
      reason: standingReason,
      recommendedAction: "keep_open"
    };
  }

  // 6. Stalled / interrupted / errored / failing open PR / unverified active goal -> needs nudge, not purgatory.
  if (
    agentStatus === "aborted"
    || agentStatus === "stalled"
    || agentStatus === "error"
    || thread?.meta?.interruptedTool === true
    || threadState === "stopped"
    || threadState === "pr-not-ready"
    || threadState === "infra-blocked"
    || prState === "OPEN"
    || (goalOpen && !activeGoal.outcomeVerified)
  ) {
    const reason = thread?.meta?.interruptedTool || agentStatus === "aborted"
      ? "turn interrupted mid-work"
      : threadState === "pr-not-ready"
        ? clampText(thread?.reason || "open PR has blockers/CI failures", 120)
        : agentStatus === "error"
          ? clampText(thread?.error?.kind ? `stopped on ${thread.error.kind}` : "stopped on error", 120)
          : prState === "OPEN"
            ? `${prIsDraft ? "open draft PR" : "open PR"} ${effectivePr?.ref ?? ""} ${readiness?.blockers?.length ? `(${readiness.blockers.slice(0, 2).join("; ")})` : "still in progress"}`.trim()
            : "active unverified goal idle";
    return {
      status: "stalled_needs_nudge",
      reason,
      recommendedAction: "nudge_or_resume"
    };
  }

  // 7. Verified close-out (revalidated for post-closeout activity, queued
  // owner follow-ups, and checklist drift) or finite completed/dormant session
  // -> ready to archive.
  const closeoutAnchorMs = toMs(closeout?.repliedAt) ?? toMs(closeout?.requestedAt);
  const newestThreadMs = Math.max(
    toMs(thread?.lastUserAt) ?? 0,
    toMs(thread?.lastAgentAt) ?? 0,
    toMs(thread?.lastActivityAt) ?? 0
  );
  const closeoutFresh = Boolean(
    closeout?.status === "ready_to_archive"
    && !closeout.staleReason
    && !closeout.mismatch
    && (closeoutAnchorMs === null || newestThreadMs <= closeoutAnchorMs + 10_000)
  );
  if (closeoutFresh) {
    return {
      status: "ready_to_archive",
      reason: "passed close-out verification",
      recommendedAction: "archive"
    };
  }

  const lastMs = toMs(thread?.lastActivityAt) ?? toMs(thread?.lastAgentAt) ?? toMs(thread?.meta?.updatedAt);
  const ageMs = lastMs !== null ? Math.max(0, now - lastMs) : null;

  if (["MERGED", "CLOSED"].includes(prState) && (ageMs === null || ageMs >= MERGED_IDLE_ARCHIVE_MS)) {
    return {
      status: "ready_to_archive",
      reason: `PR ${pr?.ref ?? thread?.pr?.ref ?? ""} ${prState.toLowerCase()} and idle`.trim(),
      recommendedAction: "closeout_and_archive"
    };
  }

  if (ageMs !== null && ageMs >= DORMANT_ARCHIVE_MS) {
    const days = Math.floor(ageMs / DAY_MS);
    return {
      status: "ready_to_archive",
      reason: `dormant ${days}d with no open PR, decision, or standing tag`,
      recommendedAction: "closeout_and_archive"
    };
  }

  // Recent (<7d) idle session with no open PR and no standing tag: classify as
  // ready_to_archive if explicitly done/finite, otherwise stalled_needs_nudge so
  // nothing falls into an uncategorized bucket.
  if (threadState === "done" || normalizedTag === "finite") {
    return {
      status: "ready_to_archive",
      reason: threadState === "done" ? "marked done with no remaining open PR" : "finite session idle",
      recommendedAction: "closeout_and_archive"
    };
  }

  return {
    status: "stalled_needs_nudge",
    reason: "recent idle session with no PR or standing-project tag — verify done, nudge, or tag standing_project",
    recommendedAction: "review_or_tag"
  };
}

export function buildSessionLifecycleAudit(
  supervisor,
  {
    status = null,
    host = null,
    includeArchived = false,
    limit = 60,
    now = typeof supervisor?.now === "function" ? supervisor.now() : Date.now()
  } = {}
) {
  const byKey = new Map();
  // Merge full discovered Paseo inventory first so sessions older than the
  // 7-day active scan window (lookbackHours) are accounted for too.
  for (const [key, thread] of supervisor?.allDiscoveredThreads ?? []) {
    if (key && thread) byKey.set(key, { ...thread });
  }
  const snapThreads = supervisor?.store?.state?.snapshot?.threads
    ?? supervisor?.getState?.()?.snapshot?.threads
    ?? [];
  for (const row of Array.isArray(snapThreads) ? snapThreads : []) {
    if (row?.key) byKey.set(row.key, { ...(byKey.get(row.key) ?? {}), ...row });
  }
  for (const [key, thread] of supervisor?.knownThreads ?? []) {
    if (key && thread) byKey.set(key, { ...(byKey.get(key) ?? {}), ...thread });
  }
  for (const [key, thread] of supervisor?.lastThreads ?? []) {
    if (key && thread) byKey.set(key, { ...(byKey.get(key) ?? {}), ...thread });
  }

  const openQuestions = supervisor?.store?.openQuestions?.() ?? [];
  const allQuestions = Array.isArray(supervisor?.store?.state?.questions) ? supervisor.store.state.questions : openQuestions;
  const sessionTags = supervisor?.store?.sessionTags?.() ?? {};
  const requiredChecklist = resolveCloseoutChecklist(supervisor?.store?.preferences?.() ?? {});
  // Read-only store facade so GET /fleet/api/sessions/lifecycle revalidates
  // stored close-out verdicts via cleanup.js without mutating store on disk.
  const readOnlyCloseoutStore = supervisor?.store
    ? {
        closeoutStatus: (k) => supervisor.store.closeoutStatus?.(k) ?? null,
        queuedOwnerMessages: (k) => supervisor.store.queuedOwnerMessages?.(k) ?? []
      }
    : null;
  const activeWorkItems = supervisor?.activeWork?.getActiveWork?.({ includeSnoozed: true, limit: 200 })?.items ?? [];
  const goalByThread = new Map();
  for (const item of activeWorkItems) {
    const tk = item?.owner?.threadKey;
    if (!tk) continue;
    const prev = goalByThread.get(tk);
    if (!prev || (item.kind === "standing" && prev.kind !== "standing")) {
      goalByThread.set(tk, item);
    }
  }
  const prsByRef = new Map();
  for (const [ref, pr] of supervisor?.lastPrReads ?? []) {
    if (ref && pr) prsByRef.set(String(ref).toLowerCase(), pr);
  }
  for (const [key, pr] of supervisor?.lastPrs ?? []) {
    if (pr?.ref) prsByRef.set(String(pr.ref).toLowerCase(), pr);
    if (key && pr) prsByRef.set(key, pr);
  }

  const counts = Object.fromEntries(SESSION_LIFECYCLE_STATUSES.map((s) => [s, 0]));
  const rows = [];
  const hostNeedle = typeof host === "string" && host.trim() ? host.trim().toLowerCase() : null;
  const statusFilter = typeof status === "string" && SESSION_LIFECYCLE_STATUSES.includes(status.trim())
    ? status.trim()
    : null;

  for (const [key, thread] of byKey.entries()) {
    if (thread?.excluded === "paseo-migrated") continue;
    const serverId = thread?.meta?.serverId ?? thread?.openChat?.serverId ?? null;
    if (hostNeedle && !String(serverId ?? "").toLowerCase().includes(hostNeedle) && !key.toLowerCase().includes(hostNeedle)) {
      continue;
    }
    const prRef = thread?.pr?.ref ?? thread?.prRefs?.[0] ?? null;
    const pr = (prRef ? prsByRef.get(String(prRef).toLowerCase()) : null) ?? prsByRef.get(key) ?? thread?.pr ?? null;
    const failover = supervisor?.store?.providerFailoverFor?.(key) ?? null;
    const allRefs = [...new Set([thread?.pr?.ref, ...(Array.isArray(thread?.prRefs) ? thread.prRefs : [])].filter(Boolean))];
    const livePrStates = allRefs.map((ref) => {
      const found = prsByRef.get(String(ref).toLowerCase()) ?? (thread?.pr?.ref === ref ? thread.pr : null);
      return { ref, state: found?.state ? String(found.state).toUpperCase() : "UNKNOWN" };
    });
    const closeout = readOnlyCloseoutStore
      ? evaluateCloseoutForThread(thread, readOnlyCloseoutStore, { livePrStates, requiredChecklist, nowMs: now })
      : null;
    const ownerTag = sessionTags[key] ?? null;
    const activeGoal = goalByThread.get(key) ?? null;

    const classification = classifySessionLifecycle(thread, {
      openQuestions,
      allQuestions,
      pr,
      activeGoal,
      failover,
      closeout,
      ownerTag,
      config: supervisor?.config ?? null,
      now
    });

    if (classification.status === "archived" && !includeArchived) continue;
    counts[classification.status] = (counts[classification.status] || 0) + 1;

    if (statusFilter && classification.status !== statusFilter) continue;

    const lastActivityAt = thread?.lastActivityAt ?? thread?.lastAgentAt ?? thread?.meta?.updatedAt ?? null;
    const lastMs = toMs(lastActivityAt);
    rows.push({
      key,
      title: clampText(redactSecrets(thread?.title || thread?.workspace || key), 100),
      host: serverId,
      provider: thread?.meta?.provider ?? null,
      agentStatus: thread?.agentStatus ?? null,
      lifecycleStatus: classification.status,
      reason: classification.reason,
      recommendedAction: classification.recommendedAction,
      ownerTag: ownerTag?.tag ?? null,
      prRef,
      prState: pr?.state ?? null,
      lastActivityAt,
      ageDays: lastMs !== null ? Math.round(((now - lastMs) / DAY_MS) * 10) / 10 : null
    });
  }

  const order = new Map([
    ["needs_you", 0],
    ["ready_to_merge", 1],
    ["stalled_needs_nudge", 2],
    ["active", 3],
    ["standing_project", 4],
    ["ready_to_archive", 5],
    ["archived", 6]
  ]);
  rows.sort((a, b) =>
    ((order.get(a.lifecycleStatus) ?? 9) - (order.get(b.lifecycleStatus) ?? 9))
    || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? ""))
  );

  const safeLimit = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 60));
  const totalUnarchived = Object.entries(counts)
    .filter(([k]) => k !== "archived")
    .reduce((sum, [, n]) => sum + n, 0);

  return {
    at: new Date(now).toISOString(),
    total: includeArchived ? totalUnarchived + (counts.archived ?? 0) : totalUnarchived,
    totalUnarchived,
    purgatory: 0,
    counts,
    filter: { status: statusFilter, host: hostNeedle, includeArchived },
    sessions: rows.slice(0, safeLimit),
    truncated: rows.length > safeLimit
  };
}
