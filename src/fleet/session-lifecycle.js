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
//   - audit_pending        : discovered, but its timeline has not hydrated yet
//   - ready_to_archive    : superseded failover, verified close-out, merged-PR idle, or dormant >7d with no open work
//   - archived            : already archived

import { clampText, isSelfThread, redactSecrets } from "./contracts.js";
import { needsOwnerDecision } from "./cards.js";
import { prReadiness } from "./classify.js";
import { evaluateCloseoutForThread } from "./cleanup.js";
import { resolveCloseoutChecklist } from "./preferences.js";
import { indexedPrEvidence } from "./session-index.js";

export const SESSION_LIFECYCLE_STATUSES = Object.freeze([
  "active",
  "needs_you",
  "ready_to_merge",
  "standing_project",
  "stalled_needs_nudge",
  "audit_pending",
  "ready_to_archive",
  "archived"
]);

export const SESSION_OWNER_TAGS = Object.freeze(["standing_project", "finite"]);

const DAY_MS = 24 * 60 * 60 * 1000;
const DORMANT_ARCHIVE_MS = 7 * DAY_MS;
const MERGED_IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;
const GENERIC_BRANCHES = new Set(["main", "master", "develop", "dev", "head", "staging", "stage", "prod", "production"]);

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
    prs = null,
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

  // Discovery without a readable timeline is coverage work, not evidence of
  // failure. Keep it visible in the full-fleet audit while fail-closed for
  // nudges, resumes, close-out, and archive recommendations.
  if (thread?.excluded === "history-unavailable" || thread?.meta?.historyKnown === false) {
    return { status: "audit_pending", reason: "timeline hydration pending; no automatic action", recommendedAction: "hydrate" };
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
    const ownerMs = toMs(thread?.lastOwnerAt) ?? toMs(thread?.lastUserAt);
    if (!linkMs || !ownerMs || ownerMs <= linkMs) {
      return {
        status: "ready_to_archive",
        reason: `superseded by failover continuation ${failover.newKey}`,
        recommendedAction: "archive"
      };
    }
  }

  // 3. Open PR readiness takes priority for non-archived code sessions — check
  // ALL tracked PRs on the session and reuse canonical `prReadiness()` checks
  // (CI, gates, unresolved review threads, CHANGES_REQUESTED, mergeability,
  // Codex review, UI QA, draft) so unfinished PRs are never recommended for
  // merge and sessions with any open/unknown secondary PR are never archived.
  const trackedPrMap = new Map();
  const addTrackedPr = (candidate) => {
    if (!candidate) return;
    if (typeof candidate === "string") {
      const k = candidate.trim().toLowerCase();
      if (k && !trackedPrMap.has(k)) trackedPrMap.set(k, { ref: candidate.trim(), state: "UNKNOWN" });
      return;
    }
    if (typeof candidate !== "object") return;
    const refKey = String(candidate.ref ?? "").trim().toLowerCase() || `__anon_${trackedPrMap.size}`;
    const existing = trackedPrMap.get(refKey);
    const candState = String(candidate.state ?? "").toUpperCase();
    if (!existing || (String(existing.state ?? "").toUpperCase() === "UNKNOWN" && candState && candState !== "UNKNOWN")) {
      trackedPrMap.set(refKey, candidate);
    }
  };
  for (const item of Array.isArray(prs) ? prs : []) addTrackedPr(item);
  addTrackedPr(pr);
  addTrackedPr(thread?.pr);
  for (const ref of Array.isArray(thread?.prRefs) ? thread.prRefs : []) addTrackedPr(ref);
  const trackedPrs = [...trackedPrMap.values()];
  const openPrEntries = trackedPrs
    .filter((p) => String(p?.state ?? "").toUpperCase() === "OPEN")
    .map((p) => ({ pr: p, readiness: prReadiness(p) }));
  const unknownPr = trackedPrs.find((p) => {
    const s = String(p?.state ?? "").toUpperCase();
    return !s || s === "UNKNOWN";
  }) ?? null;
  const readyPrEntry = openPrEntries.find(({ pr: p, readiness: r }) =>
    !p.isDraft && p._persistedPartial !== true && Boolean(r && (r.ready || r.onlyHumanLeft))
  ) ?? null;
  const openPrEntry = readyPrEntry ?? openPrEntries[0] ?? null;
  const terminalPr = trackedPrs.find((p) => ["MERGED", "CLOSED"].includes(String(p?.state ?? "").toUpperCase())) ?? null;
  const effectivePr = openPrEntry?.pr ?? unknownPr ?? terminalPr ?? null;
  const prState = String(effectivePr?.state ?? "").toUpperCase();
  const prIsDraft = Boolean(effectivePr?.isDraft);
  const prBlockers = Array.isArray(thread?.blockers) ? thread.blockers : [];
  const readiness = openPrEntry?.readiness ?? (effectivePr && prState !== "UNKNOWN" ? prReadiness(effectivePr) : null);
  if (
    (threadState === "ready-needs-human" && (!openPrEntry || Boolean(readyPrEntry)) && !unknownPr)
    || (
      Boolean(readyPrEntry)
      && prBlockers.length === 0
    )
  ) {
    const targetRef = readyPrEntry?.pr?.ref ?? effectivePr?.ref ?? null;
    return {
      status: "ready_to_merge",
      reason: targetRef ? `${targetRef} is green and ready for review/merge` : "open PR ready for review/merge",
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
      && (q.meta?.paseoPermissionId === pendingPermId || q.meta?.codingApprovalId === pendingPermId)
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

  // Paseo marks a session closed after its turn is over. Once its timeline is
  // known and there is no open PR, goal, or owner decision, classify it as a
  // close-out candidate instead of manufacturing a "stuck" state.
  if (thread?.excluded === "closed" && !openPrEntry && !unknownPr && !goalOpen) {
    return { status: "ready_to_archive", reason: "Paseo session is closed with no open work", recommendedAction: "closeout_and_archive" };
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
    || openPrEntries.length > 0
    || Boolean(unknownPr)
    || (goalOpen && !activeGoal.outcomeVerified)
  ) {
    const reason = thread?.meta?.interruptedTool || agentStatus === "aborted"
      ? "turn interrupted mid-work"
      : threadState === "pr-not-ready"
        ? clampText(thread?.reason || "open PR has blockers/CI failures", 120)
        : agentStatus === "error"
          ? clampText(thread?.error?.kind ? `stopped on ${thread.error.kind}` : "stopped on error", 120)
          : openPrEntries.length > 0
            ? `${prIsDraft ? "open draft PR" : "open PR"} ${effectivePr?.ref ?? ""} ${readiness?.blockers?.length ? `(${readiness.blockers.slice(0, 2).join("; ")})` : "still in progress"}`.trim()
            : unknownPr
              ? `tracked PR ${unknownPr.ref ?? ""} state unknown — verify before archiving`.trim()
              : "active unverified goal idle";
    return {
      status: "stalled_needs_nudge",
      reason,
      recommendedAction: "nudge_or_resume"
    };
  }

  if (thread.unverifiedIndexLink) {
    return { status: "stalled_needs_nudge", reason: "verify historical PR association before closing", recommendedAction: "review_or_tag" };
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
    repo = null,
    query = null,
    includeArchived = false,
    offset = 0,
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

  // Enrich discovered threads (especially sessions beyond maxThreads=150) with
  // persisted SQLite session-index metadata (repo, branch, prRefs, goal) without
  // overwriting fresher live fields.
  const indexedRows = typeof supervisor?.sessionIndex?.listSessionsSync === "function"
    ? supervisor.sessionIndex.listSessionsSync({ includeArchived })
    : [];
  for (const idx of indexedRows) {
    if (!idx?.key || !byKey.has(idx.key)) continue;
    const existing = byKey.get(idx.key);
    const indexed = indexedPrEvidence(idx, supervisor?.allDiscoveredThreads?.get(idx.key));
    const mergedRefs = [...new Set([
      ...(Array.isArray(existing.prRefs) ? existing.prRefs : []),
      ...indexed.refs
    ].filter(Boolean))];
    byKey.set(idx.key, {
      ...existing,
      unverifiedIndexLink: indexed.uncertain,
      repo: existing.repo || idx.repo || null,
      branch: existing.branch || idx.branch || null,
      workspace: existing.workspace || idx.workspace || null,
      goal: existing.goal || idx.goal || null,
      transcriptExcerpt: existing.transcriptExcerpt || `${idx.title ?? ""} ${idx.goal ?? ""} ${idx.transcriptExcerpt ?? ""}`.slice(0, 1200),
      prRefs: mergedRefs
    });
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
  // Inspect all tracked Active Work items from backing state (up to 400) rather
  // than the presentation-capped `getActiveWork()` query (200), falling back to
  // `getActiveWork({ includeSnoozed: true, limit: 200 })` for mock providers.
  const activeWorkItems = Array.isArray(supervisor?.activeWork?.state?.items)
    ? supervisor.activeWork.state.items
    : (supervisor?.activeWork?.getActiveWork?.({ includeSnoozed: true, limit: 200 })?.items ?? []);
  const goalByThread = new Map();
  for (const item of activeWorkItems) {
    const tk = item?.owner?.threadKey ?? item?.threadKey ?? null;
    if (!tk || item?.archivedAt) continue;
    const itemState = String(item?.state ?? item?.status ?? "").trim().toLowerCase();
    if (itemState === "done" && item?.outcomeVerified) continue;
    const prev = goalByThread.get(tk);
    if (!prev || (item.kind === "standing" && prev.kind !== "standing")) {
      goalByThread.set(tk, item);
    }
  }
  const toEpochMs = (value) => {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const ms = Date.parse(String(value ?? ""));
    return Number.isFinite(ms) ? ms : null;
  };
  const prObservationMs = (pr, { ref = null, prReadAt = null } = {}) => {
    if (!pr || typeof pr !== "object") return null;
    const times = [
      toEpochMs(pr.fetchedAt),
      toEpochMs(pr.readAt),
      toEpochMs(pr.checkedAt),
      toEpochMs(pr.reconciledAt),
      toEpochMs(pr.at),
      toEpochMs(pr.mergedAt),
      toEpochMs(pr.closedAt),
      toEpochMs(pr.updatedAt),
      toEpochMs(pr.createdAt)
    ];
    if (ref && typeof prReadAt?.get === "function") {
      times.push(toEpochMs(prReadAt.get(ref) ?? prReadAt.get(pr.ref)));
    }
    const valid = times.filter((t) => t !== null);
    return valid.length ? Math.max(...valid) : null;
  };
  const mergeSameStateHead = (fresher, older) => {
    const fresherCiState = fresher.ci?.state ?? fresher.ciState ?? null;
    const olderCiState = older.ci?.state ?? older.ciState ?? null;
    const fresherThreadsTruncated = Boolean(fresher.threadsTruncated || fresher.hasUninspectedThreads);
    const olderThreadsTruncated = Boolean(older.threadsTruncated || older.hasUninspectedThreads);
    const fresherCodexReviewedHead = fresher.codexReview?.reviewedHead ?? null;
    const olderCodexReviewedHead = older.codexReview?.reviewedHead ?? null;
    const readinessChanged = Boolean(
      (fresherCiState !== null && fresherCiState !== olderCiState)
      || (fresher.mergeState && older.mergeState && fresher.mergeState !== older.mergeState)
      || (fresher.mergeable && older.mergeable && fresher.mergeable !== older.mergeable)
      || (fresher.reviewDecision && older.reviewDecision && fresher.reviewDecision !== older.reviewDecision)
      || (Number.isInteger(fresher.unresolvedThreads) && Number.isInteger(older.unresolvedThreads) && fresher.unresolvedThreads !== older.unresolvedThreads)
      || (fresherThreadsTruncated !== olderThreadsTruncated)
      || (fresherCodexReviewedHead !== null && olderCodexReviewedHead !== null && fresherCodexReviewedHead !== olderCodexReviewedHead)
    );
    const canonicalFresherCi = fresher.ci ?? (fresherCiState ? { state: fresherCiState } : null);
    if (readinessChanged && fresher._persistedPartial) {
      return {
        ...fresher,
        ...(canonicalFresherCi ? { ci: canonicalFresherCi } : {}),
        ...(fresherThreadsTruncated ? { threadsTruncated: true } : {}),
        _persistedPartial: true
      };
    }
    const mergedThreadsTruncated = fresher._persistedPartial
      ? (fresherThreadsTruncated || olderThreadsTruncated)
      : fresherThreadsTruncated;
    const mergedPartial = Boolean(
      (fresher._persistedPartial && older._persistedPartial)
      || (fresher._persistedPartial && fresherThreadsTruncated)
    );
    const merged = {
      ...older,
      ...fresher,
      ci: canonicalFresherCi ?? older.ci,
      gates: Array.isArray(fresher.gates) && fresher.gates.length > 0 ? fresher.gates : older.gates,
      threadsTruncated: mergedThreadsTruncated,
      hasUninspectedThreads: mergedThreadsTruncated,
      _persistedPartial: mergedPartial
    };
    if (!merged._persistedPartial) delete merged._persistedPartial;
    return merged;
  };
  const prEntriesByKey = new Map();
  const upsertPrRecord = (mapKey, candidate, { ref = null, partial = false, prReadAt = null } = {}) => {
    if (!mapKey || !candidate || typeof candidate !== "object") return;
    const cand = {
      ...candidate,
      ...(ref && !candidate.ref ? { ref } : {}),
      ...(candidate.hasUninspectedThreads ? { threadsTruncated: true } : {}),
      ...(partial ? { _persistedPartial: true } : {})
    };
    const candMs = prObservationMs(cand, { ref: cand.ref ?? ref, prReadAt });
    const prevEntry = prEntriesByKey.get(mapKey);
    if (!prevEntry) {
      prEntriesByKey.set(mapKey, { pr: cand, obsMs: candMs });
      return;
    }
    const { pr: prev, obsMs: prevMs } = prevEntry;
    const prevState = String(prev.state ?? "").toUpperCase();
    const candState = String(cand.state ?? "").toUpperCase();
    const sameState = Boolean(prevState && candState && prevState === candState);
    const sameHead = !prev.headOid || !cand.headOid || prev.headOid === cand.headOid;

    if (prevMs !== null && candMs !== null) {
      if (candMs > prevMs) {
        prEntriesByKey.set(mapKey, {
          pr: sameState && sameHead ? mergeSameStateHead(cand, prev) : cand,
          obsMs: candMs
        });
      } else if (prevMs > candMs) {
        if (sameState && sameHead) {
          prEntriesByKey.set(mapKey, { pr: mergeSameStateHead(prev, cand), obsMs: prevMs });
        }
      } else if (sameState && sameHead) {
        const merged = cand._persistedPartial && !prev._persistedPartial
          ? mergeSameStateHead(prev, cand)
          : mergeSameStateHead(cand, prev);
        prEntriesByKey.set(mapKey, { pr: merged, obsMs: candMs });
      } else if (!cand._persistedPartial && prev._persistedPartial) {
        prEntriesByKey.set(mapKey, { pr: cand, obsMs: candMs });
      }
      return;
    }
    if (candMs !== null && prevMs === null) {
      prEntriesByKey.set(mapKey, {
        pr: sameState && sameHead ? mergeSameStateHead(cand, prev) : cand,
        obsMs: candMs
      });
      return;
    }
    if (prevMs !== null && candMs === null) {
      if (sameState && sameHead) {
        prEntriesByKey.set(mapKey, { pr: mergeSameStateHead(prev, cand), obsMs: prevMs });
      }
      return;
    }
    if (!cand._persistedPartial || prev._persistedPartial) {
      prEntriesByKey.set(mapKey, {
        pr: sameState && sameHead ? mergeSameStateHead(cand, prev) : cand,
        obsMs: null
      });
    }
  };

  for (const [ref, pr] of Object.entries(supervisor?.store?.state?.terminalPrs ?? {})) {
    if (ref && pr && typeof pr === "object") {
      upsertPrRecord(String(ref).toLowerCase(), pr, { ref, partial: true });
    }
  }
  for (const [ref, pr] of Object.entries(supervisor?.store?.state?.lastPrReads ?? {})) {
    if (ref && pr && typeof pr === "object") {
      upsertPrRecord(String(ref).toLowerCase(), pr, { ref, partial: true });
    }
  }
  for (const [ref, pr] of supervisor?.lastPrAuditByRef ?? []) {
    if (!ref || !pr) continue;
    upsertPrRecord(String(ref).toLowerCase(), pr, { ref, partial: true });
  }
  for (const [ref, pr] of supervisor?.lastPrAuditClosedAt ?? []) {
    if (!ref || !pr) continue;
    upsertPrRecord(String(ref).toLowerCase(), pr, { ref: pr.ref ?? ref, partial: true });
  }
  for (const [ref, pr] of supervisor?.lastPrReads ?? []) {
    if (ref && pr) {
      upsertPrRecord(String(ref).toLowerCase(), pr, { ref, partial: false, prReadAt: supervisor?.prReadAt });
    }
  }
  for (const [key, pr] of supervisor?.lastPrs ?? []) {
    if (pr?.ref) {
      upsertPrRecord(String(pr.ref).toLowerCase(), pr, { ref: pr.ref, partial: false, prReadAt: supervisor?.prReadAt });
    }
    if (key && pr) {
      upsertPrRecord(key, pr, { ref: pr.ref ?? null, partial: false, prReadAt: supervisor?.prReadAt });
    }
  }

  const prsByRef = new Map();
  const openPrsByRepoBranch = new Map();
  const openPrsByRepoNum = new Map();
  const seenOpenRef = new Set();
  for (const [mapKey, entry] of prEntriesByKey.entries()) {
    const rawPr = entry.pr;
    const refLow = String(rawPr?.ref ?? "").trim().toLowerCase();
    // Resolve thread-key aliases through the canonical by-ref winner so a stale
    // OPEN alias in `lastPrs` can never override a newer CLOSED/MERGED by-ref read.
    const pr = (refLow && prEntriesByKey.get(refLow)?.pr) || rawPr;
    prsByRef.set(mapKey, pr);
    const repoLow = String(pr?.repo ?? (refLow.includes("#") ? refLow.split("#")[0] : "")).trim().toLowerCase();
    const prNum = Number.isInteger(pr?.number) ? pr.number : Number(/#(\d+)$/.exec(refLow)?.[1] ?? 0);
    const headRef = String(pr?.headRef ?? "").trim();
    if (
      String(pr?.state ?? "").toUpperCase() === "OPEN"
      && repoLow
      && (!refLow || !seenOpenRef.has(refLow))
    ) {
      if (refLow) seenOpenRef.add(refLow);
      if (headRef && !GENERIC_BRANCHES.has(headRef.toLowerCase())) {
        const rbKey = `${repoLow}|${headRef}`;
        if (!openPrsByRepoBranch.has(rbKey)) openPrsByRepoBranch.set(rbKey, []);
        openPrsByRepoBranch.get(rbKey).push(pr);
      }
      if (prNum >= 10) {
        openPrsByRepoNum.set(`${repoLow}|${prNum}`, pr);
      }
    }
  }

  const counts = Object.fromEntries(SESSION_LIFECYCLE_STATUSES.map((s) => [s, 0]));
  const countsByHostMap = new Map();
  const countsByRepoMap = new Map();
  const countsByReasonMap = new Map();
  const rows = [];
  const hostNeedle = typeof host === "string" && host.trim() ? host.trim().toLowerCase() : null;
  const repoNeedle = typeof repo === "string" && repo.trim() ? repo.trim().toLowerCase() : null;
  const queryNeedle = typeof query === "string" && query.trim() ? query.trim().toLowerCase() : null;
  const statusFilter = typeof status === "string" && SESSION_LIFECYCLE_STATUSES.includes(status.trim())
    ? status.trim()
    : null;

  for (const [key, thread] of byKey.entries()) {
    if (thread?.excluded === "paseo-migrated") continue;
    const serverId = thread?.meta?.serverId ?? thread?.openChat?.serverId ?? null;
    if (hostNeedle && !String(serverId ?? "").toLowerCase().includes(hostNeedle) && !key.toLowerCase().includes(hostNeedle)) {
      continue;
    }
    const threadRepo = typeof thread?.repo === "string" && thread.repo.trim() ? thread.repo.trim() : null;
    const threadBranch = typeof thread?.branch === "string" && thread.branch.trim() ? thread.branch.trim() : null;
    if (repoNeedle) {
      const hayRepo = `${threadRepo ?? ""} ${thread?.workspace ?? ""}`.toLowerCase();
      if (!hayRepo.includes(repoNeedle)) continue;
    }
    const allRefs = [...new Set([thread?.pr?.ref, ...(Array.isArray(thread?.prRefs) ? thread.prRefs : [])].filter(Boolean))];
    const resolvedPrs = allRefs.map((ref) => {
      const found = prsByRef.get(String(ref).toLowerCase()) ?? (thread?.pr?.ref === ref ? thread.pr : null);
      return found ? { ...found, ref: found.ref ?? ref } : { ref, state: "UNKNOWN" };
    });
    const rawKeyPr = prsByRef.get(key) ?? null;
    const keyPr = rawKeyPr?.ref
      ? (prsByRef.get(String(rawKeyPr.ref).toLowerCase()) ?? rawKeyPr)
      : rawKeyPr;
    if (keyPr && !resolvedPrs.some((p) => p.ref && keyPr.ref && p.ref.toLowerCase() === keyPr.ref.toLowerCase())) {
      resolvedPrs.push(keyPr);
    }
    if (threadRepo && threadBranch && !GENERIC_BRANCHES.has(threadBranch.toLowerCase())) {
      for (const auditPr of openPrsByRepoBranch.get(`${threadRepo.toLowerCase()}|${threadBranch}`) ?? []) {
        if (auditPr?.ref && !resolvedPrs.some((p) => p.ref && p.ref.toLowerCase() === auditPr.ref.toLowerCase())) {
          resolvedPrs.push(auditPr);
        }
      }
    }
    const auditSessionRefs = supervisor?.lastPrAuditBySession?.get?.(key);
    if (auditSessionRefs) {
      for (const refKey of auditSessionRefs.keys()) {
        const auditPr = prsByRef.get(refKey) ?? null;
        if (auditPr && String(auditPr.state ?? "").toUpperCase() === "OPEN" && !resolvedPrs.some((p) => p.ref && auditPr.ref && p.ref.toLowerCase() === auditPr.ref.toLowerCase())) {
          resolvedPrs.push(auditPr);
        }
      }
    }
    if (threadRepo && thread?.transcriptExcerpt) {
      const repoLow = threadRepo.toLowerCase();
      const mentionRe = /(?:\bpr\s*#?|(?<![A-Za-z0-9_])#)(\d{2,6})\b/gi;
      let m;
      while ((m = mentionRe.exec(thread.transcriptExcerpt)) !== null) {
        const mentionedPr = openPrsByRepoNum.get(`${repoLow}|${m[1]}`) ?? null;
        if (mentionedPr?.ref && !resolvedPrs.some((p) => p.ref && mentionedPr.ref && p.ref.toLowerCase() === mentionedPr.ref.toLowerCase())) {
          resolvedPrs.push(mentionedPr);
        }
      }
    }
    const primaryPr = resolvedPrs.find((p) => String(p.state ?? "").toUpperCase() === "OPEN")
      ?? resolvedPrs.find((p) => !p.state || String(p.state).toUpperCase() === "UNKNOWN")
      ?? resolvedPrs[0]
      ?? thread?.pr
      ?? null;
    const prRef = primaryPr?.ref ?? allRefs[0] ?? null;
    const pr = primaryPr;
    const failover = supervisor?.store?.providerFailoverFor?.(key) ?? null;
    const livePrStates = resolvedPrs.map((p) => ({
      ref: p.ref ?? null,
      state: p?.state ? String(p.state).toUpperCase() : "UNKNOWN"
    }));
    const closeout = readOnlyCloseoutStore
      ? evaluateCloseoutForThread(thread, readOnlyCloseoutStore, { livePrStates, requiredChecklist, nowMs: now })
      : null;
    const ownerTag = sessionTags[key] ?? null;
    const activeGoal = goalByThread.get(key) ?? null;

    const classification = classifySessionLifecycle(thread, {
      openQuestions,
      allQuestions,
      pr,
      prs: resolvedPrs,
      activeGoal,
      failover,
      closeout,
      ownerTag,
      config: supervisor?.config ?? null,
      now
    });

    if (classification.status === "archived" && !includeArchived) continue;
    counts[classification.status] = (counts[classification.status] || 0) + 1;

    const hostKey = serverId || "unknown";
    let hostCounts = countsByHostMap.get(hostKey);
    if (!hostCounts) {
      hostCounts = { host: hostKey, total: 0 };
      countsByHostMap.set(hostKey, hostCounts);
    }
    hostCounts.total += 1;
    hostCounts[classification.status] = (hostCounts[classification.status] || 0) + 1;

    const repoKey = (threadRepo || "unmapped").toLowerCase();
    let repoCounts = countsByRepoMap.get(repoKey);
    if (!repoCounts) {
      repoCounts = { repo: threadRepo || "unmapped", total: 0 };
      countsByRepoMap.set(repoKey, repoCounts);
    }
    repoCounts.total += 1;
    repoCounts[classification.status] = (repoCounts[classification.status] || 0) + 1;

    if (statusFilter && classification.status !== statusFilter) continue;

    const titleText = clampText(redactSecrets(thread?.title || thread?.workspace || key), 100);
    const goalText = thread?.goal ? clampText(redactSecrets(String(thread.goal)), 120) : null;
    if (queryNeedle) {
      const hay = `${key} ${titleText} ${threadRepo ?? ""} ${threadBranch ?? ""} ${prRef ?? ""} ${classification.reason} ${goalText ?? ""}`.toLowerCase();
      if (!hay.includes(queryNeedle)) continue;
    }

    countsByReasonMap.set(classification.reason, (countsByReasonMap.get(classification.reason) || 0) + 1);

    const lastActivityAt = thread?.lastActivityAt ?? thread?.lastAgentAt ?? thread?.meta?.updatedAt ?? null;
    const lastMs = toMs(lastActivityAt);
    rows.push({
      key,
      title: titleText,
      host: serverId,
      repo: threadRepo,
      branch: threadBranch,
      goal: goalText,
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
    ["audit_pending", 5],
    ["ready_to_archive", 6],
    ["archived", 7]
  ]);
  rows.sort((a, b) =>
    ((order.get(a.lifecycleStatus) ?? 9) - (order.get(b.lifecycleStatus) ?? 9))
    || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? ""))
    || String(a.key).localeCompare(String(b.key))
  );

  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : (Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0));
  const safeLimit = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : (Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 60)));
  const pageRows = rows.slice(safeOffset, safeOffset + safeLimit);
  const hasMore = safeOffset + pageRows.length < rows.length;
  const totalUnarchived = Object.entries(counts)
    .filter(([k]) => k !== "archived")
    .reduce((sum, [, n]) => sum + n, 0);

  const countsByHost = [...countsByHostMap.values()].sort((a, b) => b.total - a.total);
  const countsByRepo = [...countsByRepoMap.values()].sort((a, b) => b.total - a.total).slice(0, 25);
  const countsByReason = [...countsByReasonMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([reason, count]) => ({ reason, count }));

  return {
    at: new Date(now).toISOString(),
    total: includeArchived ? totalUnarchived + (counts.archived ?? 0) : totalUnarchived,
    totalUnarchived,
    totalMatching: rows.length,
    purgatory: 0,
    counts,
    countsByHost,
    countsByRepo,
    countsByReason,
    filter: { status: statusFilter, host: hostNeedle, repo: repoNeedle, query: queryNeedle, includeArchived },
    offset: safeOffset,
    limit: safeLimit,
    hasMore,
    nextOffset: hasMore ? safeOffset + pageRows.length : null,
    sessions: pageRows,
    truncated: hasMore
  };
}
