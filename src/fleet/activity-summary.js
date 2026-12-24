import { deriveCardProject, needsOwnerDecision } from "./cards.js";
import { clampText, parsePrRef, redactSecrets, THREAD_KINDS } from "./contracts.js";
import { AUTO_APPROVE_CATEGORIES } from "./preferences.js";
import { isQuestionSnoozed } from "./store.js";
import { TERMINAL_PR_MAX, TERMINAL_PR_TTL_MS, terminalKey } from "./terminal-prs.js";

const DAY = 86_400_000;
const MESSAGE_TOOLS = new Set(["fleet_send_message", "reply_to_coding_agent"]);
const BLOCKED_STATES = new Set(["needs-human", "infra-blocked", "ready-needs-human"]);
const iso = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
const time = (value) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
const text = (value, limit = 120) => clampText(redactSecrets(String(value ?? "")), limit);
const byOwner = (actor) => actor === "user" || actor === "owner" || /^owner:[^:]+(?::decisions)?$/.test(actor ?? "");
const windowContains = (at, since, now) => at !== null && at >= since && at <= now;

function approvalKind(receipt) {
  if (receipt.status === "denied") return byOwner(receipt.decidedBy) ? "denied" : null;
  if (receipt.status !== "approved") return null;
  if (receipt.approvalSource === "automatic") return "automatic";
  if (receipt.approvalSource === "owner" || (receipt.mode !== "owner" && byOwner(receipt.decidedBy))) return "manual";
  // Old category-specific authority receipts explicitly recorded what
  // allowed the call. A category label alone also covered owner assent.
  if (/^owner:[^:]+:category:[a-z_]+$/.test(receipt.decidedBy ?? "")) return "automatic";
  return "unknown";
}

function approvalCategory(receipt) {
  const category = receipt.autoApproveCategory ?? receipt.decidedBy?.match(/:category:([a-z_]+)$/)?.[1];
  return Object.hasOwn(AUTO_APPROVE_CATEGORIES, category) ? category : "other";
}

// Exactly two direct message tools. Dispatches, launches, card resolution,
// provider permission clicks, and background nudges are different actions.
function messageDelivery(receipt) {
  const result = receipt.result;
  if (result?.status === "queued") return "queued";
  if (result?.status === "sent" && !result.unconfirmed
    && (result.turnId || result.verifiedAt || result.providerMessageId)) return "confirmed";
  return "unconfirmed";
}

export function projectIndex(snapshot, organization) {
  const names = new Map();
  const byThread = new Map();
  const byRef = new Map();
  const byRepo = new Map();
  const assignments = organization?.threadAssignments ?? {};
  const aliases = organization?.projectAliases ?? {};
  const register = (label) => {
    const name = text(label, 80);
    const id = name.toLowerCase();
    if (!id || id === "general") return null;
    if (!names.has(id)) names.set(id, name);
    return id;
  };
  const collect = (map, key, id) => {
    if (key && id) {
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(id);
    }
  };
  const unique = (set) => set?.size === 1 ? set.values().next().value : null;
  const repoFor = (ref, repo) => parsePrRef(ref)?.repo ?? (typeof repo === "string" ? repo.toLowerCase() : null);
  for (const row of snapshot?.threads ?? []) {
    if (!row?.key) continue;
    const ref = terminalKey(row.pr?.ref);
    const repo = repoFor(ref, row.repo);
    const id = register(deriveCardProject(row, row, { ...assignments[row.key], projectAliases: aliases }));
    if (id) byThread.set(row.key, id);
    collect(byRef, ref, id);
    collect(byRepo, repo, id);
  }
  const resolve = ({ key, ref, repo, project, workspace } = {}) => {
    const canonicalRef = terminalKey(ref);
    const canonicalRepo = repoFor(canonicalRef, repo);
    // Project attribution uses the current organization, plus target and PR
    // evidence where available. A many-project repo falls back to its slug.
    const label = deriveCardProject({ project, repo: canonicalRepo, workspace }, null, { ...assignments[key], projectAliases: aliases });
    return byThread.get(key) ?? unique(byRef.get(canonicalRef))
      ?? (project ? register(label) : null) ?? unique(byRepo.get(canonicalRepo)) ?? register(label);
  };
  return { names, resolve };
}

function oldestOf(current, candidate) {
  return !current || candidate.since < current.since
    || (candidate.since === current.since && candidate.id < current.id) ? candidate : current;
}

function waitCandidate(kind, item, projectId, at, label) {
  return { kind, id: item.id, title: text(label), projectId, since: iso(at) };
}

export function approvalSummary(receipts, { since, now, project, projects }) {
  const messages = { automatic: 0, manual: 0, denied: 0, unknown: 0 };
  // Every gated tool call, messages included.
  const totals = { automatic: 0, manual: 0, denied: 0, unknown: 0 };
  const delivery = { confirmed: 0, queued: 0, unconfirmed: 0 };
  const categories = new Map();
  const samples = [];
  const seen = new Set();
  let oldestReceiptAt = null;
  let oldestWait = null;
  let unattributed = 0;
  let unattributedWait = 0;
  let unattributedMessages = 0;
  let unknownCategories = 0;
  let undated = 0;
  let undatedMessages = 0;
  for (const receipt of receipts ?? []) {
    if (!receipt?.id || seen.has(receipt.id)) continue;
    seen.add(receipt.id);
    const created = time(receipt.createdAt);
    if (created !== null && created <= now) oldestReceiptAt = Math.min(oldestReceiptAt ?? created, created);
    const expires = time(receipt.expiresAt);
    const pending = receipt.status === "pending" && receipt.mode !== "owner"
      && created !== null && created <= now && (expires === null || expires > now);
    const kind = approvalKind(receipt);
    const isMessage = MESSAGE_TOOLS.has(receipt.toolName);
    // Claim time is when approval occurred; decidedAt can include a slow send.
    const at = (receipt.status === "approved" ? time(receipt.claimedAt) : null) ?? time(receipt.decidedAt);
    if (!pending && (!kind || (at !== null && !windowContains(at, since, now)))) continue;
    const args = receipt.args ?? {};
    const projectId = projects.resolve({ key: args.key ?? args.threadKey ?? args.targetKey, ref: args.prRef,
      repo: args.repo, project: args.project, workspace: args.workspace });
    if (!projectId) {
      if (pending) unattributedWait += 1;
      if (isMessage && kind) unattributedMessages += 1;
      if (pending || isMessage || kind === "automatic" || kind === "unknown") unattributed += 1;
    }
    if (project && projectId !== project) continue;
    if (pending) {
      const label = String(receipt.summary ?? "").split("\n")[0] || String(receipt.toolName ?? "Approval").replaceAll("_", " ");
      oldestWait = oldestOf(oldestWait, waitCandidate("approval", receipt, projectId, created, label));
      continue;
    }
    if (at === null) {
      undated += 1;
      if (isMessage) undatedMessages += 1;
      continue;
    }
    totals[kind] += 1;
    if (isMessage) {
      messages[kind] += 1;
      if (kind !== "denied") delivery[messageDelivery(receipt)] += 1;
    }
    if (kind === "automatic") {
      const category = approvalCategory(receipt);
      categories.set(category, (categories.get(category) ?? 0) + 1);
    } else if (kind === "unknown") {
      unknownCategories += 1;
    }
    if (receipt.mode !== "owner" && (kind === "manual" || kind === "denied") && created !== null && at >= created) {
      samples.push(at - created);
    }
  }
  const resolved = Object.values(messages).reduce((sum, count) => sum + count, 0);
  const partial = messages.unknown > 0 || undatedMessages > 0 || Boolean(project && unattributedMessages);
  const rate = resolved && (!messages.unknown || messages.automatic > 0)
    ? 100 * messages.automatic / resolved : null;
  samples.sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  return {
    messages: {
      status: receipts == null ? "unavailable" : partial ? "partial" : "recorded",
      ...messages, resolved, rate, lowerBound: messages.unknown > 0, delivery
    },
    categories: [...categories].map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
    latency: {
      samples: samples.length,
      medianMs: samples.length ? (samples[mid] + samples[Math.floor((samples.length - 1) / 2)]) / 2 : null,
      p95Ms: samples.length ? samples[Math.ceil(0.95 * samples.length) - 1] : null
    },
    totals, oldestWait, unattributedWait, oldestReceiptAt: iso(oldestReceiptAt), unattributed, unknownCategories, undated
  };
}

function waitingSummary(questions, { oldestWait, unattributedWait, now, project, projects, receiptsAvailable, questionsAuthoritative = true }) {
  let item = oldestWait;
  let unknown = 0;
  const blocked = new Set();
  for (const q of questions ?? []) {
    if (!q?.id || q.status !== "open" || q.needsYou === false || !needsOwnerDecision(q)
      || isQuestionSnoozed(q, now)
      || (q.kind !== "work-blocker" && (time(q.expiresAt) ?? Infinity) <= now)) continue;
    for (const key of [q.threadKey, ...(q.threadKeys ?? [])]) if (key) blocked.add(key);
    const projectId = projects.resolve({ key: q.threadKey, ref: q.prRef, project: q.project,
      repo: q.contextSnapshot?.repo, workspace: q.contextSnapshot?.workspace });
    if (!projectId && project) unknown += 1;
    if (project && projectId !== project) continue;
    // `liveSince` is the current ask's lifetime. A question can retain its
    // original createdAt after being reopened or handed back following an
    // undelivered answer, so using only reopenedAt/createdAt would include
    // time spent on the previous decision.
    const created = time(q.liveSince) ?? time(q.reopenedAt) ?? time(q.createdAt);
    if (created === null || created > now) { unknown += 1; continue; }
    const at = Math.max(created, time(q.snoozedUntil) ?? created);
    item = oldestOf(item, waitCandidate("question", q, projectId, at, q.title || "Supervisor decision"));
  }
  const missing = !questionsAuthoritative || !Array.isArray(questions) || !receiptsAvailable || unknown > 0
    || Boolean(project && unattributedWait);
  return { blocked, wait: {
    status: missing ? (receiptsAvailable || Array.isArray(questions) ? "partial" : "unavailable") : "current",
    item: item ? { ...item, project: projects.names.get(item.projectId) ?? null, ageMs: now - time(item.since) } : null
  } };
}

function agentSummary(evidence, blocked, { now, project, projects }) {
  const { snapshot, freshness, enabled, unreachable } = evidence;
  const at = time(snapshot?.at);
  const asOf = iso(at);
  if (at === null || at > now || !Array.isArray(snapshot.threads) || enabled === false) {
    return { status: "unavailable", asOf, counts: null };
  }
  const ttl = freshness?.staleAfterMs ?? 5 * 60_000;
  if (unreachable || now - at > ttl) return { status: "stale", asOf, counts: null };

  const errors = new Set(Object.keys(snapshot.sourceErrors ?? {}).filter((source) => THREAD_KINDS.includes(source)));
  const prefixes = [...(snapshot.unknownPrefixes ?? [])];
  for (const source of freshness?.sources ?? []) {
    if (source.status === "live" || source.status === "unknown") continue;
    if (THREAD_KINDS.includes(source.id)) errors.add(source.id);
    else if (source.id.startsWith("paseo-host:")) prefixes.push(`paseo:${source.id.slice(11)}.`);
  }
  let partial = errors.size > 0 || prefixes.length > 0 || snapshot.counts?.deferred > 0 || snapshot.paseo?.historyPending > 0;
  const counts = { running: 0, blocked: 0, idle: 0, other: 0 };
  const seen = new Set();
  for (const row of snapshot.threads) {
    if (!row?.key || seen.has(row.key) || errors.has(row.kind) || prefixes.some((prefix) => row.key.startsWith(prefix))) continue;
    seen.add(row.key);
    const projectId = projects.resolve({ key: row.key });
    if (project && !projectId) partial = true;
    if (project && projectId !== project) continue;
    // Paseo's native rows have no live peer signal (`live` is null and the
    // snapshot may normalize it to false). Their freshness-checked
    // agentStatus is the authoritative running signal.
    if (row.agentStatus === "running" && (row.live === true || row.kind === "paseo")) counts.running += 1;
    else if (blocked.has(row.key) || BLOCKED_STATES.has(row.state) || ["error", "stalled"].includes(row.agentStatus)) counts.blocked += 1;
    else if (row.agentStatus === "idle" && row.state !== "waiting-ci" && row.state !== "local-verify") counts.idle += 1;
    else counts.other += 1;
  }
  const hasCounts = Object.values(counts).some((n) => n > 0);
  return { status: partial ? "partial" : "current", asOf, counts: partial && !hasCounts ? null : counts };
}

export function periodStart(at, group) {
  const date = new Date(at);
  date.setUTCHours(0, 0, 0, 0);
  if (group === "week") date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function mergeSummary(evidence, { since, now, project, group, projects }) {
  const { terminalPrs, freshness, remote } = evidence;
  const github = freshness?.sources?.find((source) => source.id === "github");
  const lastCheckAt = github?.lastSuccessAt ?? null;
  const merges = new Map();
  const unverified = new Set();
  for (const [rawRef, entry] of Object.entries(terminalPrs ?? {})) {
    if (entry?.state !== "MERGED") continue;
    const ref = terminalKey(rawRef);
    const pr = parsePrRef(ref);
    if (!pr || !Number.isSafeInteger(pr.number) || pr.repo.split("/").some((part) => !/^[a-z0-9][a-z0-9_.-]*$/i.test(part))) continue;
    const verifiedAt = time(entry.verifiedAt);
    if (verifiedAt === null || verifiedAt < now - TERMINAL_PR_TTL_MS || verifiedAt > now) continue;
    const projectId = projects.resolve({ ref });
    if (project && projectId !== project) continue;
    const at = time(entry.mergedAt);
    if (entry.mergedAtInferred || at === null || at > now) {
      unverified.add(ref);
      continue;
    }
    const previous = merges.get(ref);
    if (!previous || previous.verifiedAt < verifiedAt) {
      merges.set(ref, { ...pr, ref, projectId, at, verifiedAt });
    }
  }
  const buckets = new Map();
  const counts = new Map();
  let total = 0;
  let missingTime = 0;
  for (const ref of unverified) if (!merges.has(ref)) missingTime += 1;
  for (const { ref, repo, number, projectId, at } of [...merges.values()].sort((a, b) => b.at - a.at || a.ref.localeCompare(b.ref))) {
    if (!windowContains(at, since, now)) continue;
    const period = periodStart(at, group);
    const name = projects.names.get(projectId) ?? repo;
    const bucket = buckets.get(period) ?? { period, count: 0, projects: new Map() };
    const items = bucket.projects.get(name) ?? [];
    items.push({ ref, mergedAt: iso(at), href: `https://github.com/${repo}/pull/${number}` });
    bucket.projects.set(name, items);
    bucket.count += 1;
    buckets.set(period, bucket);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    total += 1;
  }
  const fresh = terminalPrs != null && github?.status === "live" && !evidence.unreachable && !evidence.snapshot?.sourceErrors?.github;
  const capped = Object.keys(terminalPrs ?? {}).length >= TERMINAL_PR_MAX;
  return {
    status: (total || fresh || missingTime) ? (fresh && !remote && !missingTime && !capped ? "recorded" : "partial") : "unavailable",
    asOf: lastCheckAt, sourceStatus: github?.status ?? "unknown",
    total: total || (fresh && !missingTime && !remote && !capped ? 0 : null),
    missingTime, retentionDays: TERMINAL_PR_TTL_MS / DAY, retentionLimit: TERMINAL_PR_MAX, remote: Boolean(remote),
    projects: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    buckets: [...buckets.values()].map(({ period, count, projects: groups }) => ({
      period, count, projects: [...groups].map(([name, items]) => ({ name, items }))
        .sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name))
    }))
  };
}

// One pass over in-memory, canonical approval receipts and the bounded
// fleet snapshot/PR ledger. No state refresh, journal replay, model, or API.
export function summarizeSupervisorActivity({ receipts = null, evidence = {}, days = 7, group = "day", project = "", now = Date.now() } = {}) {
  const since = now - days * DAY;
  const projects = projectIndex(evidence.snapshot, evidence.organization);
  const { oldestWait, unattributedWait, totals: _totals, ...approvals } = approvalSummary(receipts, { since, now, project, projects });
  const { blocked, wait } = waitingSummary(evidence.questions, {
    oldestWait, unattributedWait, now, project, projects, receiptsAvailable: receipts != null,
    questionsAuthoritative: evidence.questionsAuthoritative ?? !evidence.unreachable
  });
  const merges = mergeSummary(evidence, { since, now, project, group, projects });
  const agents = agentSummary(evidence, blocked, { now, project, projects });
  return {
    at: iso(now), since: iso(since), days, group, project,
    projects: [...projects.names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    approvals, wait, agents, merges
  };
}
