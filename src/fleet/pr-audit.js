// Cross-repo Open-PR Audit & Session Association Engine for the Fleet Supervisor.
//
// Discovers ALL open GitHub PRs across the owner's scope (author/personal repos,
// specific repo, or org) using paginated GraphQL under githubThrottle, joins every
// PR against ALL discovered Paseo/indexed sessions (by exact PR ref, non-default
// head branch + repo, Active Work link, or transcript PR mention), and classifies
// every open PR into one mutually-exclusive actionable bucket so the Supervisor
// agent can audit hundreds of PRs accurately in 1-2 tool calls without truncation.

import { clampText, redactSecrets, runCommand } from "./contracts.js";
import { githubThrottle, throttledGh } from "./github-throttle.js";
import { indexedPrEvidence } from "./session-index.js";
import { DEFAULT_UI_PATH_PREFIXES, codexReviewFor, requiredChecksFor } from "./sources/github.js";

export const PR_AUDIT_STATUSES = Object.freeze([
  "ready_to_merge",
  "needs_agent_fix",
  "orphaned_no_agent",
  "close_candidate",
  "waiting_ci",
  "draft_wip",
  "needs_review_or_decision"
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 5 * 60_000;
const STALE_SERVE_MAX_MS = 30 * 60_000;
const MAX_CACHE_ENTRIES = 8;
const GH_TIMEOUT_MS = 9_000;
const DEFAULT_STALE_DAYS = 30;
const GENERIC_BRANCHES = new Set(["main", "master", "develop", "dev", "head", "staging", "stage", "prod", "production"]);
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SAFE_SLUG_RE = /^[A-Za-z0-9_-]{1,80}$/;
const PREVIEW_URL_RE = /https:\/\/[A-Za-z0-9._~:/?#[\]@!$&*+,;=%-]+/g;
const PREVIEW_HOST_RE = /(?:^|\.)(?:vercel\.app|netlify\.app|pages\.dev|onrender\.com|fly\.dev)$/i;
const MAX_PREVIEW_URLS = 4;

/**
 * Extracts deduplicated preview deployment URLs from PR comments (newest comment first),
 * ignoring dashboard/non-preview URLs like vercel.com.
 */
export function extractPreviewUrls(commentNodes, { max = MAX_PREVIEW_URLS } = {}) {
  if (!Array.isArray(commentNodes) || commentNodes.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (let i = commentNodes.length - 1; i >= 0; i -= 1) {
    const body = typeof commentNodes[i]?.body === "string" ? commentNodes[i].body : "";
    if (!body) continue;
    const matches = body.match(PREVIEW_URL_RE);
    if (!matches) continue;
    for (const raw of matches) {
      const cleaned = raw.replace(/[).,;>`\]"']+$/g, "");
      let parsed;
      try { parsed = new URL(cleaned); } catch { continue; }
      if (parsed.protocol !== "https:" || !PREVIEW_HOST_RE.test(parsed.hostname)) continue;
      const normalized = parsed.href;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= max) return out;
    }
  }
  return out;
}

const OPEN_PRS_SEARCH_QUERY = `
query($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 25, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number
        title
        url
        isDraft
        createdAt
        updatedAt
        headRefName
        baseRefName
        mergeable
        mergeStateStatus
        reviewDecision
        changedFiles
        additions
        deletions
        author { login }
        repository { nameWithOwner isArchived }
        reviewThreads(first: 20) {
          totalCount
          nodes { isResolved }
        }
        comments(last: 25) {
          pageInfo { hasPreviousPage }
          nodes { body }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                state
                contexts(first: 40) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun { name status conclusion completedAt startedAt }
                    ... on StatusContext { context state createdAt }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

function toMs(iso) {
  const ms = Date.parse(String(iso ?? ""));
  return Number.isFinite(ms) ? ms : null;
}

function normalizeTitleKey(title) {
  return String(title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function isSpecificBranch(branch) {
  const clean = String(branch ?? "").trim();
  if (!clean || clean.length < 2) return false;
  return !GENERIC_BRANCHES.has(clean.toLowerCase());
}

function auditCheckState(node) {
  if (!node) return null;
  if (node.__typename === "StatusContext" || (!node.status && node.state)) {
    const s = String(node.state ?? "").toUpperCase();
    return s || null;
  }
  const status = String(node.status ?? "").toUpperCase();
  if (status && status !== "COMPLETED") return "PENDING";
  const conclusion = String(node.conclusion ?? "").toUpperCase();
  return conclusion || null;
}

function uiPrefixesForRepo(repo, config) {
  const prefixes = config?.uiPathPrefixes?.[repo]
    ?? config?.repoProfiles?.[repo]?.uiPathPrefixes
    ?? DEFAULT_UI_PATH_PREFIXES[repo]
    ?? null;
  return Array.isArray(prefixes) && prefixes.length > 0 ? prefixes : null;
}

function auditCheckTime(node) {
  return toMs(node?.completedAt ?? node?.startedAt ?? node?.createdAt) ?? 0;
}

function computeAuditGates(repo, commitNode, { config = null, precomputedGates = null } = {}) {
  if (Array.isArray(precomputedGates)) return precomputedGates;
  const required = requiredChecksFor(repo, config);
  if (!required.length) return [];
  const rollup = commitNode?.statusCheckRollup ?? null;
  const contexts = rollup?.contexts ?? null;
  const contextNodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
  const contextsTruncated = Boolean(contexts?.pageInfo?.hasNextPage) || (Boolean(rollup) && !contexts);
  const latestByName = new Map();
  for (const ctx of contextNodes) {
    const name = ctx?.name ?? ctx?.context ?? null;
    if (!name) continue;
    const prev = latestByName.get(name);
    if (!prev || auditCheckTime(ctx) >= auditCheckTime(prev)) {
      latestByName.set(name, ctx);
    }
  }
  return required.map(({ name, label, how }) => {
    const node = latestByName.get(name) ?? null;
    const state = auditCheckState(node);
    const unread = state === null && contextsTruncated;
    return {
      name,
      label: label || name,
      ...(typeof how === "string" && how ? { how } : {}),
      state,
      ...(unread ? { unread: true } : {})
    };
  });
}

/**
 * Normalizes a raw GraphQL PullRequest node into a compact canonical audit record.
 */
export function normalizeAuditPrNode(node, { now = Date.now(), config = null } = {}) {
  if (!node || typeof node !== "object") return null;
  const repo = String(node.repository?.nameWithOwner ?? node.repo ?? "").trim();
  const number = Number(node.number);
  if (!repo || !Number.isInteger(number) || number <= 0) return null;
  const ref = `${repo}#${number}`;
  const commitNode = node.commits?.nodes?.[0]?.commit ?? null;
  const ciStateRaw = commitNode?.statusCheckRollup?.state ?? node.ci?.state ?? node.ciState ?? null;
  const ciState = ciStateRaw ? String(ciStateRaw).toUpperCase() : null;
  const gates = computeAuditGates(repo, commitNode, { config, precomputedGates: node.gates });
  const uiQaPolicyConfigured = Boolean(uiPrefixesForRepo(repo, config));
  const qa = node.qa && typeof node.qa === "object" ? node.qa : null;
  const headOid = commitNode?.oid ?? node.headOid ?? null;
  const commentsTruncated = node.comments?.pageInfo?.hasPreviousPage === true;
  const commentNodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : null;
  const fixturePreviewUrls = Array.isArray(node.previewUrls)
    ? node.previewUrls.filter((u) => typeof u === "string" && u.trim())
    : (typeof node.previewUrl === "string" && node.previewUrl.trim() ? [node.previewUrl.trim()] : []);
  const previewUrls = fixturePreviewUrls.length > 0 ? fixturePreviewUrls.slice(0, MAX_PREVIEW_URLS) : extractPreviewUrls(commentNodes);
  const codexReview = node.codexReview && typeof node.codexReview === "object"
    ? node.codexReview
    : (commentNodes
      ? {
          ...codexReviewFor(commentNodes, headOid, commentsTruncated),
          ...(commentsTruncated ? { truncated: true } : {})
        }
      : null);
  const threadNodes = Array.isArray(node.reviewThreads?.nodes) ? node.reviewThreads.nodes : [];
  const threadTotal = Number(node.reviewThreads?.totalCount ?? threadNodes.length) || 0;
  const unresolvedKnown = Number.isInteger(node.unresolvedThreads)
    ? node.unresolvedThreads
    : threadNodes.filter((t) => t && t.isResolved === false).length;
  const hasUninspectedThreads = Boolean(node.hasUninspectedThreads || node.threadsTruncated || threadTotal > threadNodes.length);
  const updatedAt = node.updatedAt ?? null;
  const createdAt = node.createdAt ?? null;
  const updatedMs = toMs(updatedAt);
  const createdMs = toMs(createdAt);
  return {
    ref,
    repo,
    number,
    title: clampText(redactSecrets(String(node.title ?? "")), 160),
    url: typeof node.url === "string" ? node.url : `https://github.com/${repo}/pull/${number}`,
    author: node.author?.login ?? (typeof node.author === "string" ? node.author : null),
    state: "OPEN",
    isDraft: Boolean(node.isDraft),
    headRef: node.headRefName ?? node.headRef ?? null,
    baseRef: node.baseRefName ?? node.baseRef ?? null,
    headOid,
    mergeable: node.mergeable ? String(node.mergeable).toUpperCase() : null,
    mergeState: (node.mergeStateStatus ?? node.mergeState) ? String(node.mergeStateStatus ?? node.mergeState).toUpperCase() : null,
    reviewDecision: node.reviewDecision ? String(node.reviewDecision).toUpperCase() : null,
    ciState,
    ci: { state: ciState },
    gates,
    ...(codexReview ? { codexReview } : {}),
    ...(qa ? { qa } : {}),
    ...(uiQaPolicyConfigured ? { uiQaPolicyConfigured: true } : {}),
    previewUrl: previewUrls[0] ?? null,
    ...(previewUrls.length > 0 ? { previewUrls } : {}),
    unresolvedThreads: unresolvedKnown,
    hasUninspectedThreads,
    threadsTruncated: hasUninspectedThreads,
    changedFiles: Number.isInteger(node.changedFiles) ? node.changedFiles : null,
    additions: Number.isInteger(node.additions) ? node.additions : null,
    deletions: Number.isInteger(node.deletions) ? node.deletions : null,
    repoArchived: Boolean(node.repository?.isArchived ?? node.repoArchived),
    createdAt,
    updatedAt,
    ageDays: updatedMs !== null ? Math.round(((now - updatedMs) / DAY_MS) * 10) / 10 : null,
    createdAgeDays: createdMs !== null ? Math.round(((now - createdMs) / DAY_MS) * 10) / 10 : null
  };
}

/**
 * Builds lookup maps over ALL known & indexed fleet sessions for fast PR-to-session joins.
 */
export function buildSessionJoinMaps(supervisor, { now = Date.now() } = {}) {
  const byKey = new Map();
  const excludedKeys = new Set();
  const noteExcluded = (key, thread = null) => {
    if (key && thread?.excluded) excludedKeys.add(key);
    const aliases = Array.isArray(thread?.meta?.aliases) ? thread.meta.aliases : [];
    for (const alias of aliases) {
      if (typeof alias === "string" && alias.trim()) excludedKeys.add(alias.trim());
    }
  };
  const isExcludedSession = (key, session = null) => {
    if (!key) return true;
    if (session?.excluded || excludedKeys.has(key)) return true;
    const cid = session?.claudeSessionId ?? session?.meta?.claudeSessionId ?? null;
    return Boolean(cid && excludedKeys.has(`claude:${cid}`));
  };
  const mergeThread = (key, data, { overwrite = true } = {}) => {
    if (!key || !data) return;
    const prev = byKey.get(key) ?? {};
    const mergedPrRefs = [...new Set([
      ...(Array.isArray(prev.prRefs) ? prev.prRefs : []),
      ...(Array.isArray(data.prRefs) ? data.prRefs : []),
      ...(data.pr?.ref ? [data.pr.ref] : [])
    ].filter(Boolean))];
    const excluded = prev.excluded || data.excluded || null;
    const claudeSessionId = prev.claudeSessionId || data.claudeSessionId || null;
    const combinedExcerpt = prev.transcriptExcerpt && data.transcriptExcerpt && !prev.transcriptExcerpt.includes(data.transcriptExcerpt)
      ? `${prev.transcriptExcerpt} ${data.transcriptExcerpt}`.slice(0, 1400)
      : (prev.transcriptExcerpt || data.transcriptExcerpt || "");
    if (overwrite) {
      byKey.set(key, { ...prev, ...data, key, excluded, claudeSessionId, transcriptExcerpt: combinedExcerpt, prRefs: mergedPrRefs });
    } else {
      byKey.set(key, {
        ...data,
        ...prev,
        key,
        excluded,
        claudeSessionId,
        repo: prev.repo || data.repo || null,
        branch: prev.branch || data.branch || null,
        title: prev.title || data.title || key,
        host: prev.host || data.host || null,
        transcriptExcerpt: combinedExcerpt,
        prRefs: mergedPrRefs
      });
    }
  };

  for (const [key, thread] of supervisor?.allDiscoveredThreads ?? []) {
    noteExcluded(key, thread);
    mergeThread(key, {
      title: thread?.title || thread?.workspace || key,
      host: thread?.meta?.serverId ?? thread?.openChat?.serverId ?? null,
      repo: thread?.repo ?? null,
      branch: thread?.branch ?? null,
      agentStatus: thread?.agentStatus ?? null,
      archived: Boolean(thread?.archived || thread?.state === "archived"),
      excluded: thread?.excluded ?? null,
      claudeSessionId: thread?.claudeSessionId ?? thread?.meta?.claudeSessionId ?? null,
      lastActivityAt: thread?.lastActivityAt ?? thread?.lastAgentAt ?? thread?.meta?.updatedAt ?? null,
      transcriptExcerpt: thread?.transcriptExcerpt || thread?.lastAgentText || "",
      prRefs: thread?.prRefs ?? [],
      pr: thread?.pr ?? null
    }, { overwrite: true });
  }
  const snapThreads = supervisor?.store?.state?.snapshot?.threads
    ?? supervisor?.getState?.()?.snapshot?.threads
    ?? [];
  for (const row of Array.isArray(snapThreads) ? snapThreads : []) {
    if (row?.key) {
      noteExcluded(row.key, row);
      mergeThread(row.key, {
        title: row.title || row.workspace || row.key,
        host: row.meta?.serverId ?? row.openChat?.serverId ?? null,
        repo: row.repo ?? null,
        branch: row.branch ?? null,
        agentStatus: row.agentStatus ?? null,
        archived: Boolean(row.archived || row.state === "archived"),
        excluded: row.excluded ?? null,
        claudeSessionId: row.claudeSessionId ?? row.meta?.claudeSessionId ?? null,
        lastActivityAt: row.lastActivityAt ?? row.lastAgentAt ?? row.meta?.updatedAt ?? null,
        transcriptExcerpt: row.transcriptExcerpt || row.lastAgentText || "",
        prRefs: row.prRefs ?? [],
        pr: row.pr ?? null
      }, { overwrite: true });
    }
  }
  for (const [key, thread] of supervisor?.knownThreads ?? []) {
    noteExcluded(key, thread);
    mergeThread(key, {
      title: thread?.title || thread?.workspace || key,
      host: thread?.meta?.serverId ?? thread?.openChat?.serverId ?? null,
      repo: thread?.repo ?? null,
      branch: thread?.branch ?? null,
      agentStatus: thread?.agentStatus ?? null,
      archived: Boolean(thread?.archived || thread?.state === "archived"),
      excluded: thread?.excluded ?? null,
      claudeSessionId: thread?.claudeSessionId ?? thread?.meta?.claudeSessionId ?? null,
      lastActivityAt: thread?.lastActivityAt ?? thread?.lastAgentAt ?? thread?.meta?.updatedAt ?? null,
      transcriptExcerpt: thread?.transcriptExcerpt || thread?.lastAgentText || "",
      prRefs: thread?.prRefs ?? [],
      pr: thread?.pr ?? null
    }, { overwrite: true });
  }
  for (const [key, thread] of supervisor?.lastThreads ?? []) {
    noteExcluded(key, thread);
    mergeThread(key, {
      title: thread?.title || thread?.workspace || key,
      host: thread?.meta?.serverId ?? thread?.openChat?.serverId ?? null,
      repo: thread?.repo ?? null,
      branch: thread?.branch ?? null,
      agentStatus: thread?.agentStatus ?? null,
      archived: Boolean(thread?.archived || thread?.state === "archived"),
      excluded: thread?.excluded ?? null,
      claudeSessionId: thread?.claudeSessionId ?? thread?.meta?.claudeSessionId ?? null,
      lastActivityAt: thread?.lastActivityAt ?? thread?.lastAgentAt ?? thread?.meta?.updatedAt ?? null,
      transcriptExcerpt: thread?.transcriptExcerpt || thread?.lastAgentText || "",
      prRefs: thread?.prRefs ?? [],
      pr: thread?.pr ?? null
    }, { overwrite: true });
  }

  // Enrich from persistent SQLite session index so sessions beyond maxThreads (150)
  // retain their repo, branch, prRefs, and transcript PR mentions, while never
  // reintroducing paseo-migrated legacy identities.
  const indexedRows = typeof supervisor?.sessionIndex?.listSessionsSync === "function"
    ? supervisor.sessionIndex.listSessionsSync({ includeArchived: false })
    : [];
  for (const row of indexedRows) {
    if (row?.key) noteExcluded(row.key, row);
  }
  for (const row of indexedRows) {
    if (!row?.key || row.archived || isExcludedSession(row.key, row)) continue;
    mergeThread(row.key, {
      title: row.title || row.workspace || row.key,
      host: row.meta?.serverId ?? row.openChat?.serverId ?? null,
      repo: row.repo ?? null,
      branch: row.branch ?? null,
      agentStatus: row.status ?? null,
      archived: Boolean(row.archived),
      excluded: row.excluded ?? null,
      claudeSessionId: row.claudeSessionId ?? row.meta?.claudeSessionId ?? null,
      lastActivityAt: row.lastActivityAt ?? null,
      transcriptExcerpt: `${row.title ?? ""} ${row.goal ?? ""} ${row.transcriptExcerpt ?? ""}`.slice(0, 1200),
      prRefs: indexedPrEvidence(row, supervisor?.allDiscoveredThreads?.get(row.key)).refs
    }, { overwrite: false });
  }

  const byPrRef = new Map();
  const byRepoBranch = new Map();
  const byRepoPrNum = new Map();
  const activeWorkByPr = new Map();

  const pushMap = (map, key, value) => {
    if (!key) return;
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(value);
  };

  const activeWorkItems = Array.isArray(supervisor?.activeWork?.state?.items)
    ? supervisor.activeWork.state.items
    : [];
  for (const item of activeWorkItems) {
    if (!item || item.archivedAt) continue;
    const prKey = String(item.prRef ?? "").trim().toLowerCase();
    if (!prKey) continue;
    if (!activeWorkByPr.has(prKey)) activeWorkByPr.set(prKey, item);
    const tk = item.owner?.threadKey ?? item.threadKey ?? null;
    const ownerSession = tk ? byKey.get(tk) : null;
    if (ownerSession && !ownerSession.archived && !isExcludedSession(ownerSession.key, ownerSession)) {
      pushMap(byPrRef, prKey, { session: ownerSession, matchBy: "active_work" });
    }
  }

  for (const session of byKey.values()) {
    if (session.archived || isExcludedSession(session.key, session)) continue;
    const lastMs = toMs(session.lastActivityAt);
    session.ageDays = lastMs !== null ? Math.round(((now - lastMs) / DAY_MS) * 10) / 10 : null;
    for (const ref of session.prRefs ?? []) {
      pushMap(byPrRef, String(ref).trim().toLowerCase(), { session, matchBy: "pr_ref" });
    }
    const repoLow = String(session.repo ?? "").trim().toLowerCase();
    if (repoLow && isSpecificBranch(session.branch)) {
      pushMap(byRepoBranch, `${repoLow}|${String(session.branch).trim()}`, { session, matchBy: "branch" });
    }
    if (repoLow && session.transcriptExcerpt) {
      const seenNums = new Set();
      const re = /(?:\bpr\s*#?|(?<![A-Za-z0-9_])#)(\d{2,6})\b/gi;
      let m;
      while ((m = re.exec(session.transcriptExcerpt)) !== null) {
        if (seenNums.has(m[1])) continue;
        seenNums.add(m[1]);
        pushMap(byRepoPrNum, `${repoLow}|${m[1]}`, { session, matchBy: "pr_mention" });
      }
    }
  }

  return { byKey, byPrRef, byRepoBranch, byRepoPrNum, activeWorkByPr, excludedKeys };
}

/**
 * Matches an open PR to its associated unarchived fleet sessions.
 */
export function matchSessionsForPr(pr, maps) {
  const refLow = String(pr?.ref ?? "").toLowerCase();
  const repoLow = String(pr?.repo ?? "").toLowerCase();
  const branch = String(pr?.headRef ?? "").trim();
  const candidates = [
    ...(maps.byPrRef.get(refLow) ?? []),
    ...(repoLow && isSpecificBranch(branch) ? (maps.byRepoBranch.get(`${repoLow}|${branch}`) ?? []) : []),
    ...(repoLow && pr?.number >= 10 ? (maps.byRepoPrNum.get(`${repoLow}|${pr.number}`) ?? []) : [])
  ];
  const rank = { pr_ref: 0, active_work: 0, branch: 1, pr_mention: 2 };
  const dedup = new Map();
  for (const { session, matchBy } of candidates) {
    if (!session || session.archived || session.excluded || maps.excludedKeys?.has?.(session.key)) continue;
    const prev = dedup.get(session.key);
    if (!prev || (rank[matchBy] ?? 9) < (rank[prev.matchBy] ?? 9)) {
      dedup.set(session.key, {
        key: session.key,
        title: clampText(redactSecrets(session.title || session.key), 90),
        host: session.host ?? null,
        agentStatus: session.agentStatus ?? null,
        ageDays: session.ageDays ?? null,
        lastActivityAt: session.lastActivityAt ?? null,
        matchBy
      });
    }
  }
  return [...dedup.values()].sort((a, b) =>
    ((rank[a.matchBy] ?? 9) - (rank[b.matchBy] ?? 9))
    || ((a.ageDays ?? 9999) - (b.ageDays ?? 9999))
    || String(a.key).localeCompare(String(b.key))
  );
}

/**
 * Deterministically classifies an open PR into one mutually-exclusive audit status.
 */
export function classifyOpenPr(
  pr,
  { associatedSessions = [], duplicateOf = null, staleDays = DEFAULT_STALE_DAYS } = {}
) {
  const hasLiveAgent = associatedSessions.length > 0;
  const age = pr.ageDays;
  const isStale = age !== null && age >= staleDays;
  const hasConflict = pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY";
  const mergeabilityUnknown = !pr.mergeable || pr.mergeable === "UNKNOWN" || !pr.mergeState || pr.mergeState === "UNKNOWN";
  const ciFail = pr.ciState === "FAILURE" || pr.ciState === "ERROR";
  const ciPending = pr.ciState === "PENDING" || pr.ciState === "EXPECTED";
  const ciSuccess = pr.ciState === "SUCCESS";
  const gates = Array.isArray(pr.gates) ? pr.gates : [];
  const pendingGates = gates.filter((g) => g && (g.state === "PENDING" || g.state === "EXPECTED"));
  const missingGates = gates.filter((g) => g && g.state === null && !g.unread);
  const unreadGates = gates.filter((g) => g && g.state === null && g.unread === true);
  const failingGates = gates.filter((g) => g && g.state !== null && g.state !== "SUCCESS" && g.state !== "PENDING" && g.state !== "EXPECTED");
  const allGatesGreen = failingGates.length === 0 && pendingGates.length === 0 && missingGates.length === 0 && unreadGates.length === 0;
  const uiQaMissing = pr.qa?.required === true && pr.qa?.freshOnHead !== true;
  const uiQaUnverified = Boolean(pr.uiQaPolicyConfigured) && !uiQaMissing && !(pr.qa?.required === false || pr.qa?.freshOnHead === true);
  const codexReviewStale = pr.codexReview?.reviewedHead === false;
  const codexReviewUnverified = codexReviewStale && !pr.codexReview?.sha && pr.codexReview?.truncated === true;
  const codexReviewActionableStale = codexReviewStale && !codexReviewUnverified;
  const changesRequested = pr.reviewDecision === "CHANGES_REQUESTED";
  const hasUnresolved = (pr.unresolvedThreads ?? 0) > 0 || pr.hasUninspectedThreads === true || pr.threadsTruncated === true;

  if (pr.repoArchived) {
    return { status: "close_candidate", recommendedAction: "close_pr", reason: "repository is archived" };
  }
  if (pr.changedFiles === 0) {
    return { status: "close_candidate", recommendedAction: "close_pr", reason: "0 changed files (already merged or empty diff)" };
  }
  if (duplicateOf) {
    return { status: "close_candidate", recommendedAction: "close_pr", reason: `duplicate of newer open PR #${duplicateOf}` };
  }
  if (hasConflict && isStale) {
    return { status: "close_candidate", recommendedAction: "close_pr", reason: `stale (${age}d) with merge conflicts` };
  }
  if (pr.isDraft && isStale) {
    return { status: "close_candidate", recommendedAction: "close_pr", reason: `stale draft (${age}d inactive)` };
  }

  if (
    !pr.isDraft
    && !hasConflict
    && !mergeabilityUnknown
    && pr.mergeable === "MERGEABLE"
    && pr.mergeState !== "BEHIND"
    && pr.mergeState !== "UNSTABLE"
    && !changesRequested
    && !hasUnresolved
    && allGatesGreen
    && !codexReviewStale
    && !uiQaMissing
    && !uiQaUnverified
    && (ciSuccess || (pr.mergeState === "CLEAN" && !ciFail && !ciPending))
  ) {
    return {
      status: "ready_to_merge",
      recommendedAction: "merge",
      reason: ciSuccess
        ? `CI green, ${pr.mergeState}, 0 unresolved threads`
        : `CLEAN merge state (ci=${pr.ciState ?? "none"})`
    };
  }

  if (!pr.isDraft && (ciPending || pendingGates.length > 0) && !ciFail && failingGates.length === 0 && !hasConflict && !changesRequested) {
    return {
      status: "waiting_ci",
      recommendedAction: "wait_ci",
      reason: pendingGates.length > 0
        ? `required check pending: ${pendingGates.map((g) => g.label || g.name).join(", ")}`
        : "CI checks in progress"
    };
  }

  if (pr.isDraft) {
    return {
      status: "draft_wip",
      recommendedAction: hasLiveAgent ? "nudge_agent" : "review_draft",
      reason: `draft PR (${age ?? "?"}d old, ci=${pr.ciState ?? "none"})`
    };
  }

  const actionableBlockers = [];
  if (ciFail) actionableBlockers.push(`CI ${String(pr.ciState).toLowerCase()}`);
  for (const g of failingGates) {
    const label = g.label || g.name;
    actionableBlockers.push(g.state === "SKIPPED" || g.state === "NEUTRAL"
      ? `required check ${String(g.state).toLowerCase()}: ${label}`
      : `required check failed: ${label}`);
  }
  for (const g of missingGates) actionableBlockers.push(`required check missing: ${g.label || g.name}`);
  if (codexReviewActionableStale) actionableBlockers.push("Codex review not on head");
  if (uiQaMissing) actionableBlockers.push("Current head commit has no verified UI QA / visual preview yet");
  if (pr.mergeState === "UNSTABLE" && !ciFail) actionableBlockers.push("unstable checks");
  if (hasConflict) actionableBlockers.push("merge conflicts");
  if (pr.mergeState === "BEHIND") actionableBlockers.push("behind base branch");
  if (changesRequested) actionableBlockers.push("changes requested");
  if ((pr.unresolvedThreads ?? 0) > 0) actionableBlockers.push(`${pr.unresolvedThreads} unresolved review thread${pr.unresolvedThreads === 1 ? "" : "s"}`);
  else if (pr.hasUninspectedThreads || pr.threadsTruncated) actionableBlockers.push("20+ review threads need check");

  const passiveBlockers = [];
  if (mergeabilityUnknown) passiveBlockers.push("mergeability unknown");
  for (const g of unreadGates) passiveBlockers.push(`required check unread: ${g.label || g.name}`);
  if (codexReviewUnverified) passiveBlockers.push("Codex review unverified (25+ comments; requires full PR read)");
  if (uiQaUnverified) passiveBlockers.push("UI QA unverified (requires full PR read)");

  if (hasLiveAgent && actionableBlockers.length > 0) {
    return {
      status: "needs_agent_fix",
      recommendedAction: "nudge_agent",
      reason: actionableBlockers.join(", ")
    };
  }

  if (!hasLiveAgent) {
    const bits = ["no associated live session", ...actionableBlockers, ...passiveBlockers];
    if (isStale) bits.push(`stale ${age}d`);
    return {
      status: "orphaned_no_agent",
      recommendedAction: isStale ? "close_pr" : "spawn_or_attach_agent",
      reason: bits.join("; ")
    };
  }

  return {
    status: "needs_review_or_decision",
    recommendedAction: "decide",
    reason: passiveBlockers.length > 0
      ? `${passiveBlockers.join(", ")} (mergeable=${pr.mergeable ?? "UNKNOWN"}, mergeState=${pr.mergeState ?? "UNKNOWN"}, ci=${pr.ciState ?? "none"})`
      : `mergeState=${pr.mergeState ?? "UNKNOWN"}, ci=${pr.ciState ?? "none"}, review=${pr.reviewDecision ?? "none"}`
  };
}

async function resolveViewerLogin(supervisor, runImpl, ghBin) {
  if (typeof supervisor?._ghViewerLogin === "string" && supervisor._ghViewerLogin) {
    return supervisor._ghViewerLogin;
  }
  const res = await runImpl(ghBin, ["api", "user", "--jq", ".login"], { timeoutMs: 12_000 });
  if (res.throttled) {
    throw new Error(`GitHub not queried: ${res.cooldown?.message ?? "GitHub rate limit"}.`);
  }
  if (res.code !== 0) {
    throw new Error(`Could not resolve authenticated GitHub user: ${clampText(redactSecrets(res.stderr || res.stdout || "gh error"), 180)}`);
  }
  const login = String(res.stdout ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "");
  if (!login) throw new Error("GitHub user login was empty.");
  if (supervisor && typeof supervisor === "object") supervisor._ghViewerLogin = login;
  return login;
}

async function fetchPaginatedPrSearch(queryStr, { runImpl, ghBin, maxPages = 20, now = Date.now(), config = null }) {
  const prs = [];
  let cursor = null;
  let totalReported = null;
  let incomplete = false;
  const seenCursors = new Set();

  for (let page = 0; page < maxPages; page += 1) {
    const args = ["api", "graphql", "-f", `query=${OPEN_PRS_SEARCH_QUERY}`, "-f", `q=${queryStr}`];
    if (cursor) args.push("-f", `cursor=${cursor}`);
    const res = await runImpl(ghBin, args, { timeoutMs: GH_TIMEOUT_MS });
    if (res.throttled) {
      if (prs.length === 0) {
        throw new Error(`GitHub not queried: ${res.cooldown?.message ?? "GitHub rate limit"}.`);
      }
      incomplete = true;
      break;
    }
    if (res.code !== 0) {
      if (prs.length === 0) {
        throw new Error(`GitHub PR audit query failed: ${clampText(redactSecrets(res.stderr || res.stdout || "gh error"), 200)}`);
      }
      incomplete = true;
      break;
    }
    let parsed;
    try { parsed = JSON.parse(res.stdout || "{}"); } catch {
      incomplete = true;
      break;
    }
    const search = parsed?.data?.search;
    if (!search) {
      incomplete = true;
      break;
    }
    if (totalReported === null && Number.isInteger(search.issueCount)) {
      totalReported = search.issueCount;
    }
    for (const node of Array.isArray(search.nodes) ? search.nodes : []) {
      const normalized = normalizeAuditPrNode(node, { now, config });
      if (normalized) prs.push(normalized);
    }
    if (!search.pageInfo?.hasNextPage) break;
    const nextCursor = search.pageInfo?.endCursor ?? null;
    if (!nextCursor || seenCursors.has(nextCursor) || page === maxPages - 1) {
      incomplete = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { prs, totalReported, incomplete };
}

/**
 * Full cross-repo Open-PR Audit with session association, duplicate/stale detection,
 * 5-minute TTL cache, and stable offset/limit pagination.
 */
export async function auditOpenPrs(
  supervisor,
  {
    scope = "mine",
    repo = null,
    org = null,
    author = null,
    status = null,
    onlyOrphaned = false,
    hasAgent = null,
    query = null,
    sort = "priority",
    refresh = false,
    offset = 0,
    limit = 50,
    maxPages = 8,
    staleDays = DEFAULT_STALE_DAYS,
    run = null,
    now = typeof supervisor?.now === "function" ? supervisor.now() : Date.now()
  } = {}
) {
  const cleanScope = ["mine", "repo", "org"].includes(String(scope ?? "mine").trim().toLowerCase())
    ? String(scope ?? "mine").trim().toLowerCase()
    : "mine";
  const rawRepo = typeof repo === "string" && repo.trim() ? repo.trim() : null;
  let cleanRepo = rawRepo;
  const cleanOrg = typeof org === "string" && org.trim() ? org.trim() : null;
  const cleanAuthor = typeof author === "string" && author.trim() ? author.trim() : null;

  if (cleanRepo && !SAFE_REPO_RE.test(cleanRepo) && SAFE_SLUG_RE.test(cleanRepo) && !cleanRepo.includes("/")) {
    const suffix = `/${cleanRepo.toLowerCase()}`;
    const matches = new Map();
    const considerRepo = (value) => {
      const candidate = typeof value === "string" ? value.trim() : "";
      if (!candidate || !SAFE_REPO_RE.test(candidate)) return;
      const low = candidate.toLowerCase();
      if (low.endsWith(suffix) && !matches.has(low)) matches.set(low, candidate);
    };
    const sources = [
      supervisor?.getState?.()?.snapshot?.threads,
      supervisor?.lastThreads?.values?.(),
      supervisor?.knownThreads?.values?.()
    ];
    for (const source of sources) {
      if (!source) continue;
      for (const thread of source) {
        considerRepo(thread?.repo);
        if (Array.isArray(thread?.prRefs)) {
          for (const ref of thread.prRefs) {
            if (typeof ref === "string" && ref.includes("#")) considerRepo(ref.split("#")[0]);
          }
        }
      }
    }
    if (matches.size === 1) {
      cleanRepo = [...matches.values()][0];
    }
  }

  if (cleanRepo && !SAFE_REPO_RE.test(cleanRepo)) {
    throw new Error("Pass repo as 'owner/name'.");
  }
  if (cleanOrg && !SAFE_SLUG_RE.test(cleanOrg)) {
    throw new Error("Pass a valid GitHub organization login.");
  }
  if (cleanAuthor && !SAFE_SLUG_RE.test(cleanAuthor)) {
    throw new Error("Pass a valid GitHub author login.");
  }

  const effectiveScope = cleanRepo ? "repo" : (cleanOrg ? "org" : cleanScope);
  const cacheKey = JSON.stringify({ scope: effectiveScope, repo: cleanRepo?.toLowerCase() ?? null, org: cleanOrg?.toLowerCase() ?? null, author: cleanAuthor?.toLowerCase() ?? null });

  const rawRun = run ?? supervisor?.deps?.run ?? runCommand;
  const throttle = supervisor?.githubThrottle ?? githubThrottle;
  const ghBin = supervisor?.config?.bins?.gh ?? "gh";
  const runImpl = (bin, args, options) => throttledGh(rawRun, bin, args, options, { throttle, background: false, caller: "pr-audit" });

  let cacheMap = supervisor?._prAuditCache;
  if (!(cacheMap instanceof Map)) {
    cacheMap = new Map();
    if (supervisor && typeof supervisor === "object") supervisor._prAuditCache = cacheMap;
  }

  let cachedEntry = !refresh ? cacheMap.get(cacheKey) : null;
  const cacheAgeMs = cachedEntry ? (now - cachedEntry.fetchedAt) : Infinity;
  let fromCache = Boolean(cachedEntry && cacheAgeMs <= CACHE_TTL_MS);
  let servingStale = false;
  let usedFleetFallback = false;

  if (!fromCache && cachedEntry && cacheAgeMs <= STALE_SERVE_MAX_MS && !refresh) {
    fromCache = true;
    servingStale = true;
    const inflightMap = (supervisor?._prAuditRefreshing instanceof Map)
      ? supervisor._prAuditRefreshing
      : (supervisor && typeof supervisor === "object" ? (supervisor._prAuditRefreshing = new Map()) : null);
    if (!inflightMap?.has(cacheKey)) {
      const bg = auditOpenPrs(supervisor, {
        scope: effectiveScope, repo: cleanRepo, org: cleanOrg, author: cleanAuthor,
        refresh: true, maxPages, staleDays, run, now: Date.now()
      }).catch(() => {}).finally(() => { inflightMap?.delete(cacheKey); });
      inflightMap?.set(cacheKey, bg);
    }
  }

  if (!fromCache) {
    const held = throttle.blocking({ background: false });
    if (held) {
      if (cachedEntry) {
        fromCache = true;
        servingStale = true;
      } else {
        throw new Error(`GitHub not queried: ${held.message} This is GitHub's limit, not the fleet computer being offline.`);
      }
    }
  }

  if (!fromCache) {
    const fetchCold = async () => {
      const queries = [];
      let mineLogin = null;
      if (effectiveScope === "repo" && cleanRepo) {
        queries.push(`is:pr is:open repo:${cleanRepo}${cleanAuthor ? ` author:${cleanAuthor}` : ""} sort:updated-desc`);
      } else if (effectiveScope === "org" && cleanOrg) {
        queries.push(`is:pr is:open org:${cleanOrg}${cleanAuthor ? ` author:${cleanAuthor}` : ""} sort:updated-desc`);
      } else {
        const login = cleanAuthor || await resolveViewerLogin(supervisor, runImpl, ghBin);
        mineLogin = login.toLowerCase();
        queries.push(`is:pr is:open author:${login} sort:updated-desc`);
        if (!cleanAuthor) queries.push(`is:pr is:open user:${login} sort:updated-desc`);
      }

      const settled = await Promise.allSettled(
        queries.map((q) => fetchPaginatedPrSearch(q, { runImpl, ghBin, maxPages, now, config: supervisor?.config ?? null }))
      );

      const byRef = new Map();
      let incomplete = false;
      let coldFetchErr = null;
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          if (outcome.value.incomplete) incomplete = true;
          for (const pr of outcome.value.prs) {
            byRef.set(pr.ref.toLowerCase(), pr);
          }
        } else {
          if (!coldFetchErr) coldFetchErr = outcome.reason;
          incomplete = true;
        }
      }
      if (byRef.size > 0) {
        coldFetchErr = null;
      }

      return { byRef, incomplete, coldFetchErr, mineLogin };
    };

    const coldInflightMap = !refresh && supervisor && typeof supervisor === "object"
      ? (supervisor._prAuditColdInflight instanceof Map
        ? supervisor._prAuditColdInflight
        : (supervisor._prAuditColdInflight = new Map()))
      : null;

    let fetchPromise = coldInflightMap?.get(cacheKey) ?? null;
    if (!fetchPromise) {
      fetchPromise = fetchCold();
      if (coldInflightMap) {
        coldInflightMap.set(cacheKey, fetchPromise);
        fetchPromise.finally(() => {
          if (coldInflightMap.get(cacheKey) === fetchPromise) coldInflightMap.delete(cacheKey);
        }).catch(() => {});
      }
    }

    const { byRef, incomplete, coldFetchErr, mineLogin } = await fetchPromise;

    if (coldFetchErr) {
      const isTimeoutOrUnavailable = /timed? out|timeout|abort|ECONNRESET|ETIMEDOUT/i.test(String(coldFetchErr?.message ?? coldFetchErr));
      if (isTimeoutOrUnavailable && !refresh) {
        const fallbackPrs = [];
        const seenFallback = new Set();
        const addFallback = (pr) => {
          const ref = String(pr?.ref ?? "").trim();
          if (!ref || seenFallback.has(ref.toLowerCase())) return;
          if (pr.state && String(pr.state).toUpperCase() !== "OPEN") return;
          const [repoPart = "", numStr = ""] = ref.split("#");
          const number = Number(pr.number ?? numStr);
          if (!repoPart || !Number.isFinite(number)) return;
          seenFallback.add(ref.toLowerCase());
          fallbackPrs.push({
            ref,
            repo: pr.repo ?? repoPart,
            number,
            title: pr.title ?? ref,
            url: pr.url ?? `https://github.com/${repoPart}/pull/${number}`,
            author: pr.author ?? null,
            isDraft: Boolean(pr.isDraft),
            headRef: pr.headRef ?? pr.headRefName ?? null,
            baseRef: pr.baseRef ?? pr.baseRefName ?? null,
            headOid: pr.headOid ?? null,
            mergeable: pr.mergeable ?? null,
            mergeState: pr.mergeState ?? null,
            reviewDecision: pr.reviewDecision ?? null,
            ciState: pr.ciState ?? null,
            unresolvedThreads: Number(pr.unresolvedThreads ?? 0),
            changedFiles: Number(pr.changedFiles ?? 0),
            previewUrl: pr.previewUrl ?? null,
            ...(Array.isArray(pr.previewUrls) && pr.previewUrls.length ? { previewUrls: pr.previewUrls } : {}),
            updatedAt: pr.updatedAt ?? new Date(now).toISOString(),
            ageDays: Number.isFinite(pr.ageDays) ? pr.ageDays : 0
          });
        };
        if (supervisor?.lastPrAuditByRef instanceof Map) {
          for (const pr of supervisor.lastPrAuditByRef.values()) addFallback(pr);
        }
        if (supervisor?.lastPrs instanceof Map) {
          for (const pr of supervisor.lastPrs.values()) addFallback(pr);
        }
        if (fallbackPrs.length > 0) {
          cachedEntry = { fetchedAt: now, prs: fallbackPrs, incomplete: true };
          usedFleetFallback = true;
          fromCache = true;
        }
      }
      if (!usedFleetFallback) throw coldFetchErr;
    }

    if (!usedFleetFallback) {
    const rawPrs = [...byRef.values()];
    cachedEntry = { fetchedAt: now, prs: rawPrs, incomplete };
    cacheMap.set(cacheKey, cachedEntry);
    while (cacheMap.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cacheMap.keys().next().value;
      cacheMap.delete(oldestKey);
    }

    // Feed live cross-repo open PR truth back into supervisor so session-lifecycle
    // never misclassifies an older session that still owns an OPEN PR as ready_to_archive.
    // On a complete sweep (including author-filtered sweeps), prune previously audited
    // entries in the matching scope/author so closed or merged PRs never linger as OPEN.
    if (supervisor && typeof supervisor === "object") {
      if (!(supervisor.lastPrAuditByRef instanceof Map)) supervisor.lastPrAuditByRef = new Map();
      if (!(supervisor.lastPrAuditClosedAt instanceof Map)) supervisor.lastPrAuditClosedAt = new Map();
      const cleanAuthorLow = cleanAuthor ? cleanAuthor.toLowerCase() : null;
      const scopeTag = effectiveScope === "mine"
        ? (cleanAuthorLow ? `mine:author:${cleanAuthorLow}` : (mineLogin ? `mine:viewer:${mineLogin}` : "mine"))
        : (effectiveScope === "repo" && cleanRepo
          ? `repo:${cleanRepo.toLowerCase()}`
          : (effectiveScope === "org" && cleanOrg ? `org:${cleanOrg.toLowerCase()}` : effectiveScope));
      const newOpenRefSet = new Set(rawPrs.map((pr) => pr.ref.toLowerCase()));
      const matchesCurrentSweep = (candidatePr) => {
        if (!candidatePr || typeof candidatePr !== "object") return false;
        const existingScopes = Array.isArray(candidatePr._auditScopes)
          ? candidatePr._auditScopes
          : (candidatePr._auditScope ? [candidatePr._auditScope] : []);
        const existingAuthorLow = String(candidatePr.author ?? candidatePr._auditAuthor ?? "").toLowerCase();
        const existingRepoLow = String(candidatePr.repo ?? (String(candidatePr.ref ?? "").includes("#") ? String(candidatePr.ref).split("#")[0] : "")).toLowerCase();
        const inMineScope = effectiveScope === "mine" && (
          cleanAuthorLow
            ? (existingScopes.includes(`mine:author:${cleanAuthorLow}`) || existingAuthorLow === cleanAuthorLow)
            : (
                (mineLogin && existingScopes.includes(`mine:viewer:${mineLogin}`))
                || (mineLogin && existingAuthorLow === mineLogin)
                || (mineLogin && existingRepoLow.startsWith(`${mineLogin}/`))
              )
        );
        const sameScope = inMineScope
          || (effectiveScope === "repo" && cleanRepo && existingRepoLow === cleanRepo.toLowerCase())
          || (effectiveScope === "org" && cleanOrg && existingRepoLow.startsWith(`${cleanOrg.toLowerCase()}/`));
        const authorMatches = !cleanAuthorLow || existingAuthorLow === cleanAuthorLow;
        return sameScope && authorMatches;
      };
      const prunedByRef = new Map();
      const nowIso = new Date(now).toISOString();
      if (!incomplete) {
        for (const [existingKey, existingPr] of supervisor.lastPrAuditByRef.entries()) {
          if (matchesCurrentSweep(existingPr)) {
            supervisor.lastPrAuditByRef.delete(existingKey);
            prunedByRef.set(existingKey, existingPr);
            if (!newOpenRefSet.has(existingKey)) {
              supervisor.lastPrAuditClosedAt.set(existingKey, {
                ref: existingPr.ref ?? existingKey,
                repo: existingPr.repo ?? null,
                number: existingPr.number ?? null,
                state: "CLOSED",
                fetchedAt: nowIso,
                _closedByAuditSweep: true
              });
            }
          }
        }
        // Also record tombstones for any older OPEN records in full-read caches
        // (`lastPrReads`, `lastPrs`, persisted `store.state.lastPrReads`) within this
        // complete sweep that were absent from GitHub's live open-PR search.
        const checkCachedPr = (cand) => {
          if (!cand || typeof cand !== "object") return;
          if (String(cand.state ?? "").toUpperCase() !== "OPEN") return;
          const refStr = String(cand.ref ?? "").trim();
          if (!refStr) return;
          const refKey = refStr.toLowerCase();
          if (newOpenRefSet.has(refKey) || supervisor.lastPrAuditClosedAt.has(refKey)) return;
          if (!matchesCurrentSweep(cand)) return;
          supervisor.lastPrAuditClosedAt.set(refKey, {
            ref: refStr,
            repo: cand.repo ?? (refStr.includes("#") ? refStr.split("#")[0] : null),
            number: cand.number ?? null,
            state: "CLOSED",
            fetchedAt: nowIso,
            _closedByAuditSweep: true
          });
        };
        for (const cand of supervisor.lastPrReads?.values?.() ?? []) checkCachedPr(cand);
        for (const cand of supervisor.lastPrs?.values?.() ?? []) checkCachedPr(cand);
        for (const cand of Object.values(supervisor.store?.state?.lastPrReads ?? {})) checkCachedPr(cand);
      }
      if (supervisor.lastPrAuditBySession instanceof Map && prunedByRef.size > 0) {
        for (const [sKey, refMap] of supervisor.lastPrAuditBySession.entries()) {
          for (const refKey of prunedByRef.keys()) refMap.delete(refKey);
          if (refMap.size === 0) supervisor.lastPrAuditBySession.delete(sKey);
        }
      }
      for (const pr of rawPrs) {
        const refKey = pr.ref.toLowerCase();
        supervisor.lastPrAuditClosedAt.delete(refKey);
        const prevPr = supervisor.lastPrAuditByRef.get(refKey) ?? prunedByRef.get(refKey);
        const prevScopes = Array.isArray(prevPr?._auditScopes)
          ? prevPr._auditScopes
          : (prevPr?._auditScope ? [prevPr._auditScope] : []);
        const auditScopes = [...new Set([...prevScopes, scopeTag])];
        supervisor.lastPrAuditByRef.set(refKey, {
          ...pr,
          _fromPrAudit: true,
          _auditScope: scopeTag,
          _auditScopes: auditScopes,
          _auditAuthor: cleanAuthorLow ?? (pr.author ? String(pr.author).toLowerCase() : null),
          fetchedAt: now
        });
      }
    }
    }
  }

  const rawPrs = cachedEntry.prs;
  const sessionMaps = buildSessionJoinMaps(supervisor, { now });
  if (supervisor && typeof supervisor === "object") {
    if (!(supervisor.lastPrAuditBySession instanceof Map)) supervisor.lastPrAuditBySession = new Map();
  }

  // Detect duplicate open PR titles within the same repository.
  const maxNumByRepoTitle = new Map();
  for (const pr of rawPrs) {
    const normTitle = normalizeTitleKey(pr.title);
    if (normTitle.length < 12) continue;
    const key = `${pr.repo.toLowerCase()}|${normTitle}`;
    const prev = maxNumByRepoTitle.get(key) ?? 0;
    if (pr.number > prev) maxNumByRepoTitle.set(key, pr.number);
  }

  const counts = Object.fromEntries(PR_AUDIT_STATUSES.map((s) => [s, 0]));
  const countsByRepoMap = new Map();
  let withLiveAgentCount = 0;
  let orphanedCount = 0;
  const enriched = [];

  for (const pr of rawPrs) {
    const assoc = matchSessionsForPr(pr, sessionMaps);
    if (supervisor?.lastPrAuditBySession instanceof Map) {
      const refLow = pr.ref.toLowerCase();
      for (const s of assoc) {
        if (!s?.key) continue;
        let refMap = supervisor.lastPrAuditBySession.get(s.key);
        if (!refMap) { refMap = new Map(); supervisor.lastPrAuditBySession.set(s.key, refMap); }
        refMap.set(refLow, pr.ref);
      }
    }
    const hasLiveAgent = assoc.length > 0;
    if (hasLiveAgent) withLiveAgentCount += 1;
    else orphanedCount += 1;

    const normTitle = normalizeTitleKey(pr.title);
    const newestSameTitle = normTitle.length >= 12 ? maxNumByRepoTitle.get(`${pr.repo.toLowerCase()}|${normTitle}`) : null;
    const duplicateOf = newestSameTitle && pr.number < newestSameTitle ? newestSameTitle : null;

    const fullReadCandidates = (() => {
      const refLow = pr.ref.toLowerCase();
      return [
        supervisor?.lastPrReads?.get?.(pr.ref) ?? supervisor?.lastPrReads?.get?.(refLow),
        supervisor?.lastPrs?.get?.(pr.ref) ?? supervisor?.lastPrs?.get?.(refLow)
      ].filter((cand) => cand && (pr.headOid ? (cand.headOid && cand.headOid === pr.headOid) : !cand.headOid));
    })();
    const fullReadQa = pr.qa ?? (pr.uiQaPolicyConfigured ? (fullReadCandidates.find((c) => c.qa)?.qa ?? null) : null);
    const fullReadCodex = fullReadCandidates.find((c) => c.codexReview)?.codexReview ?? null;
    const effectiveCodexReview = (() => {
      const auditCr = pr.codexReview ?? null;
      if (auditCr?.reviewedHead === true) return auditCr;
      if (auditCr?.reviewedHead === false && auditCr.sha) return auditCr;
      if (fullReadCodex?.reviewedHead === false) return fullReadCodex;
      if (fullReadCodex) return fullReadCodex;
      return auditCr;
    })();
    const prForClassification = (fullReadQa !== (pr.qa ?? null) || effectiveCodexReview !== (pr.codexReview ?? null))
      ? {
          ...pr,
          ...(fullReadQa ? { qa: fullReadQa } : {}),
          ...(effectiveCodexReview ? { codexReview: effectiveCodexReview } : {})
        }
      : pr;

    const classification = classifyOpenPr(prForClassification, {
      associatedSessions: assoc,
      duplicateOf,
      staleDays
    });
    counts[classification.status] = (counts[classification.status] || 0) + 1;

    let repoEntry = countsByRepoMap.get(pr.repo);
    if (!repoEntry) {
      repoEntry = { repo: pr.repo, total: 0, withLiveAgent: 0, orphaned: 0, ready_to_merge: 0, needs_agent_fix: 0, orphaned_no_agent: 0, close_candidate: 0, draft_wip: 0, waiting_ci: 0, needs_review_or_decision: 0 };
      countsByRepoMap.set(pr.repo, repoEntry);
    }
    repoEntry.total += 1;
    if (hasLiveAgent) repoEntry.withLiveAgent += 1;
    else repoEntry.orphaned += 1;
    repoEntry[classification.status] = (repoEntry[classification.status] || 0) + 1;

    const activeWorkItem = sessionMaps.activeWorkByPr.get(pr.ref.toLowerCase()) ?? null;

    enriched.push({
      ref: pr.ref,
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author: pr.author,
      isDraft: pr.isDraft,
      headRef: pr.headRef,
      mergeable: pr.mergeable,
      mergeState: pr.mergeState,
      reviewDecision: pr.reviewDecision,
      ciState: pr.ciState,
      unresolvedThreads: pr.unresolvedThreads,
      changedFiles: pr.changedFiles,
      previewUrl: pr.previewUrl ?? null,
      ...(Array.isArray(pr.previewUrls) && pr.previewUrls.length ? { previewUrls: pr.previewUrls } : {}),
      updatedAt: pr.updatedAt,
      ageDays: pr.ageDays,
      hasLiveAgent,
      associatedSessions: assoc.slice(0, 3),
      activeWorkId: activeWorkItem?.id ?? null,
      auditStatus: classification.status,
      recommendedAction: classification.recommendedAction,
      reason: classification.reason
    });
  }

  const statusFilter = typeof status === "string" && PR_AUDIT_STATUSES.includes(status.trim())
    ? status.trim()
    : null;
  const repoNeedle = cleanRepo ? cleanRepo.toLowerCase() : null;
  const queryNeedle = typeof query === "string" && query.trim() ? query.trim().toLowerCase() : null;

  const filtered = enriched.filter((row) => {
    if (statusFilter && row.auditStatus !== statusFilter) return false;
    if (repoNeedle && row.repo.toLowerCase() !== repoNeedle) return false;
    if (onlyOrphaned === true && row.hasLiveAgent) return false;
    if (hasAgent === true && !row.hasLiveAgent) return false;
    if (hasAgent === false && row.hasLiveAgent) return false;
    if (queryNeedle) {
      const hay = `${row.ref} ${row.title} ${row.headRef ?? ""} ${row.reason} ${row.author ?? ""} ${row.associatedSessions.map((s) => `${s.key} ${s.title}`).join(" ")}`.toLowerCase();
      if (!hay.includes(queryNeedle)) return false;
    }
    return true;
  });

  const cleanSort = String(sort ?? "priority").trim().toLowerCase() === "updated" ? "updated" : "priority";
  const priorityOrder = new Map(PR_AUDIT_STATUSES.map((s, idx) => [s, idx]));
  filtered.sort((a, b) => {
    if (cleanSort === "updated") {
      return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))
        || ((Number(b.number) || 0) - (Number(a.number) || 0))
        || String(a.ref).localeCompare(String(b.ref));
    }
    const pDiff = (priorityOrder.get(a.auditStatus) ?? 9) - (priorityOrder.get(b.auditStatus) ?? 9);
    if (pDiff !== 0) return pDiff;
    if (a.auditStatus === "close_candidate") {
      return ((b.ageDays ?? -1) - (a.ageDays ?? -1)) || String(a.ref).localeCompare(String(b.ref));
    }
    return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")) || String(a.ref).localeCompare(String(b.ref));
  });

  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : (Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0));
  const safeLimit = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : (Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50)));
  const pageRows = filtered.slice(safeOffset, safeOffset + safeLimit);
  const hasMore = safeOffset + pageRows.length < filtered.length;
  const countsByRepo = [...countsByRepoMap.values()]
    .sort((a, b) => (b.total - a.total) || a.repo.localeCompare(b.repo))
    .slice(0, 30);

  return {
    at: new Date(cachedEntry.fetchedAt).toISOString(),
    cached: fromCache,
    ...(servingStale ? { stale: true } : {}),
    ...(usedFleetFallback ? { partial: true, source: "fleet-cache" } : {}),
    incomplete: Boolean(cachedEntry.incomplete),
    scope: effectiveScope,
    filter: {
      repo: cleanRepo,
      org: cleanOrg,
      author: cleanAuthor,
      status: statusFilter,
      onlyOrphaned: onlyOrphaned === true,
      hasAgent: typeof hasAgent === "boolean" ? hasAgent : null,
      query: queryNeedle
    },
    total: rawPrs.length,
    totalMatching: filtered.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore,
    nextOffset: hasMore ? safeOffset + pageRows.length : null,
    counts,
    agentCoverage: {
      withLiveAgent: withLiveAgentCount,
      orphaned: orphanedCount,
      total: rawPrs.length
    },
    countsByRepo,
    prs: pageRows
  };
}
