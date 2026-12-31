// How current each part of the Supervisor's picture is, source by source,
// so Needs You never shows old evidence as live:
// - every source keeps its last successful check, its last attempt, and
//   when it is next tried;
// - a source that is not live says why, and the reasons stay distinct:
//   github-quota (GitHub's GraphQL budget is used up or low; PR reads paused
//   until its reset), model-budget (OpenAGI's daily model budget is spent;
//   model-backed review/judging paused until it resets), host-offline (a
//   Paseo host is not reachable; its chats keep their last read), and
//   source-error (a read failed or timed out);
// - one source pausing never stops the others: each is recorded on its own.
// Nothing here calls a model or an API: it reads what the scan saw.

export const FRESHNESS_REASONS = Object.freeze({
  GITHUB_QUOTA: "github-quota",
  MODEL_BUDGET: "model-budget",
  HOST_OFFLINE: "host-offline",
  SOURCE_ERROR: "source-error",
  SCAN_STALE: "scan-stale"
});

const LABELS = {
  codex: "Codex chats",
  claude: "Claude chats",
  conductor: "Conductor chats",
  antigravity: "Antigravity chats",
  paseo: "Paseo chats",
  workbench: "Workbench chats",
  github: "GitHub PRs",
  models: "Supervisor models",
  bb3: "BuildBot3",
  lb: "codex-lb",
  storage: "Storage",
  supervisor: "Supervisor scan",
  "fleet-computer": "Fleet computer"
};

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toMs(value) {
  const ms = Date.parse(String(value ?? ""));
  return Number.isFinite(ms) ? ms : null;
}

function hhmm(value) {
  const ms = toMs(value);
  return ms === null ? null : `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

const OPAQUE_SERVER_ID_RE = /^(?:paseo[- ]host[:\s]+)?srv_[A-Za-z0-9_-]+$/i;

function cleanHostLabel(raw) {
  const value = String(raw ?? "").trim();
  if (!value || OPAQUE_SERVER_ID_RE.test(value)) return null;
  return value.slice(0, 80);
}

export function labelFor(source, entry = null) {
  if (LABELS[source]) return LABELS[source];
  if (String(source).startsWith("paseo-host:")) {
    const stored = cleanHostLabel(entry?.label);
    if (stored) return stored;
    const detail = String(entry?.detail ?? "").trim();
    const match = /^([^(:]+?)\s*\(srv_[^)]+\)/i.exec(detail);
    if (match?.[1]) {
      const extracted = cleanHostLabel(match[1]);
      if (extracted) return extracted;
    }
    if (detail) {
      const prefix = /^([^:]+):\s*(?:host status|not reachable)/i.exec(detail);
      if (prefix?.[1]) {
        const extracted = cleanHostLabel(prefix[1]);
        if (extracted && extracted.toLowerCase() !== "coding host") return extracted;
      }
    }
    return "A coding host";
  }
  return String(source);
}

// The per-source record, kept in the fleet store between scans.
export class SourceHealth {
  constructor({ state = {}, now = () => Date.now() } = {}) {
    this.state = state;
    this.now = now;
  }

  entry(source) {
    this.state[source] ??= { lastSuccessAt: null, lastAttemptAt: null, status: "unknown", reason: null, detail: null, nextRetryAt: null, failures: 0, consecutiveNotLive: 0, since: null };
    return this.state[source];
  }

  // staleAfterMs: this source's own window when its policy reads less often
  // than every scan (GitHub PRs behind the PR read cache); never shorter
  // than the scan's.
  ok(source, { at = this.now(), nextRetryAt = null, detail = null, label = null, staleAfterMs = null } = {}) {
    const entry = this.entry(source);
    const cleanLabel = cleanHostLabel(label);
    if (cleanLabel) entry.label = cleanLabel;
    entry.staleAfterMs = Number.isFinite(staleAfterMs) && staleAfterMs > 0 ? staleAfterMs : null;
    entry.lastAttemptAt = iso(at);
    entry.lastSuccessAt = iso(at);
    entry.status = "live";
    entry.reason = null;
    entry.detail = detail;
    entry.nextRetryAt = nextRetryAt;
    entry.failures = 0;
    entry.consecutiveNotLive = 0;
    entry.since = null;
    return entry;
  }

  // paused / offline / error. A pause is not a failure: its streak is kept
  // apart so a quota hold never reads as a broken source.
  notLive(source, { status, reason, detail = null, label = null, nextRetryAt = null, at = this.now() }) {
    const entry = this.entry(source);
    const cleanLabel = cleanHostLabel(label);
    if (cleanLabel) entry.label = cleanLabel;
    const changed = entry.status !== status || entry.reason !== reason;
    entry.lastAttemptAt = iso(at);
    entry.status = status;
    entry.reason = reason;
    entry.detail = detail ? String(detail).slice(0, 240) : null;
    entry.nextRetryAt = nextRetryAt;
    entry.consecutiveNotLive = (entry.consecutiveNotLive ?? 0) + 1;
    if (status === "error") entry.failures = (entry.failures ?? 0) + 1;
    if (changed || !entry.since) entry.since = iso(at);
    return entry;
  }

  paused(source, reason, opts = {}) { return this.notLive(source, { ...opts, status: "paused", reason }); }
  offline(source, opts = {}) { return this.notLive(source, { ...opts, status: "offline", reason: FRESHNESS_REASONS.HOST_OFFLINE }); }
  error(source, opts = {}) { return this.notLive(source, { ...opts, status: "error", reason: FRESHNESS_REASONS.SOURCE_ERROR }); }

  // A host that is back (or no longer configured) leaves the list.
  forget(source) {
    delete this.state[source];
  }

  keys() {
    return Object.keys(this.state);
  }
}

// The view for the state route, the portfolio and every UI. staleAfterMs:
// how old a "live" source's last success may be before it reads stale (the
// scan stopped, or the source was not asked).
export function buildFreshness(health, { now = Date.now(), lastTickAt = null, scanIntervalMs = 60_000, enabled = true, running = false, freshSources = null } = {}) {
  const staleAfterMs = Math.max(3 * scanIntervalMs, 5 * 60_000);
  const tickMs = toMs(lastTickAt);
  const sources = [];
  for (const [id, entry] of Object.entries(health ?? {})) {
    if (!entry) continue;
    let status = entry.status ?? "unknown";
    let reason = entry.reason ?? null;
    const successMs = toMs(entry.lastSuccessAt);
    const limit = Number.isFinite(entry.staleAfterMs) ? Math.max(staleAfterMs, entry.staleAfterMs) : staleAfterMs;
    // Source probes are timestamped when a scan starts. A large scan can
    // finish after that timestamp, so a successful live source must inherit
    // the completed scan's evidence time or the UI immediately re-ages it as
    // stale even though the scan just finished.
    const sourceLagMs = successMs !== null && tickMs !== null ? tickMs - successMs : 0;
    // A completed scan may finish long after a source answered. Rebase that
    // source's evidence only when the scan lag itself exceeds the source's
    // freshness window; ordinary cached reads must keep aging from the last
    // real source answer.
    const rebaseToCompletedScan = status === "live" && !running && tickMs !== null
      && (!freshSources || freshSources.has(id))
      && !Number.isFinite(entry.staleAfterMs)
      && successMs !== null && tickMs >= successMs && sourceLagMs > limit;
    const evidenceMs = rebaseToCompletedScan ? tickMs : successMs;
    if (status === "live" && !running && (evidenceMs === null || now - evidenceMs > limit)) {
      status = "stale";
      reason = FRESHNESS_REASONS.SCAN_STALE;
    }
    sources.push({
      id,
      label: labelFor(id, entry),
      status,
      reason,
      live: status === "live",
      lastSuccessAt: entry.lastSuccessAt ?? null,
      lastAttemptAt: entry.lastAttemptAt ?? null,
      nextRetryAt: entry.nextRetryAt ?? null,
      // Its own window, so a mirror that re-ages these rows (ageFreshness)
      // judges it the same way.
      ...(Number.isFinite(entry.staleAfterMs) ? { staleAfterMs: entry.staleAfterMs } : {}),
      consecutiveNotLive: Number.isFinite(entry.consecutiveNotLive) ? entry.consecutiveNotLive : (status === "live" ? 0 : 1),
      since: status === "live" ? null : entry.since ?? null,
      detail: status === "live" ? null : entry.detail ?? null
    });
  }
  // A full scan can exceed the normal freshness window when the Paseo
  // inventory is large. While that scan is still running, the last completed
  // snapshot is the current working snapshot; showing a stale banner here
  // makes a healthy, in-progress scan look like an outage. The independent
  // watchdog still reports a stalled scan when the running pulse stops.
  const scanStale = enabled && !running && (tickMs === null || now - tickMs > staleAfterMs);
  if (enabled) {
    sources.push({
      id: "supervisor",
      label: labelFor("supervisor"),
      status: scanStale ? "stale" : "live",
      reason: scanStale ? FRESHNESS_REASONS.SCAN_STALE : null,
      live: !scanStale,
      lastSuccessAt: lastTickAt ?? null,
      lastAttemptAt: lastTickAt ?? null,
      nextRetryAt: tickMs === null ? null : iso(tickMs + scanIntervalMs),
      since: null,
      detail: scanStale ? (tickMs === null ? "No scan has finished yet." : `Last scan finished ${hhmm(lastTickAt)}.`) : (running ? "Scan in progress." : null)
    });
  }
  const order = { paused: 0, offline: 1, error: 2, stale: 3, unknown: 4, live: 5 };
  sources.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.id.localeCompare(b.id));
  const notLive = sources.filter((s) => !s.live && s.status !== "unknown");
  const debouncedDegraded = notLive.filter((s) =>
    s.id === "supervisor"
    || s.id === "fleet-computer"
    || s.status === "paused"
    || (s.consecutiveNotLive ?? 1) >= 2
  );
  const status = notLive.length === 0 ? "live" : scanStale ? "stale" : "degraded";
  return {
    at: iso(now),
    status,
    live: status === "live",
    evidenceAsOf: lastTickAt ?? null,
    staleAfterMs,
    sources,
    banner: notLive.length ? bannerFor(notLive, { scanStale, lastTickAt }) : null,
    health: {
      state: scanStale ? "stopped" : (debouncedDegraded.length > 0 ? "degraded" : "ok"),
      stoppedScanning: scanStale,
      stoppedHeadline: scanStale
        ? `List may be out of date · last checked ${hhmm(lastTickAt) ?? "never"}`
        : null,
      degradedSources: debouncedDegraded
        .filter((s) => s.id !== "supervisor")
        .map((s) => ({
          id: s.id,
          label: s.label,
          status: s.status,
          reason: s.reason,
          line: sourceLine(s),
          lastSuccessAt: s.lastSuccessAt,
          nextRetryAt: s.nextRetryAt,
          since: s.since
        }))
    }
  };
}

// One line per source that is not live; the reasons never merge.
export function sourceLine(source) {
  const asOf = source.lastSuccessAt ? `last good check ${hhmm(source.lastSuccessAt)}` : "no successful check yet";
  const retry = source.nextRetryAt ? `; next try ${hhmm(source.nextRetryAt)}` : "";
  switch (source.reason) {
    case FRESHNESS_REASONS.GITHUB_QUOTA:
      return `${source.label} paused: GitHub API quota${source.detail ? ` (${source.detail})` : ""}. PR states are from the ${asOf}${retry}.`;
    case FRESHNESS_REASONS.MODEL_BUDGET:
      return `${source.label} paused: OpenAGI model budget is spent for today. Cards are not re-reviewed by a model until it resets${retry}; ${asOf}.`;
    case FRESHNESS_REASONS.HOST_OFFLINE:
      return `${source.label} offline: its chats show their ${asOf}${retry}.`;
    case FRESHNESS_REASONS.SCAN_STALE:
      return `${source.label} stale: ${asOf}${retry}.`;
    default:
      return `${source.label} failed to read${source.detail ? ` (${source.detail})` : ""}; ${asOf}${retry}.`;
  }
}

function bannerFor(notLive, { scanStale, lastTickAt }) {
  const headline = scanStale
    ? `Needs You may be out of date: the Supervisor has not scanned since ${hhmm(lastTickAt) ?? "it started"}.`
    : notLive.length === 1
      ? `${notLive[0].label} is ${notLive[0].status === "error" ? "unavailable" : notLive[0].status}. Other sources are live.`
      : `${notLive.length} sources are not live. Others keep updating.`;
  return {
    tone: scanStale || notLive.some((s) => s.status === "error" || s.status === "offline") ? "warning" : "notice",
    headline,
    lines: notLive.map(sourceLine),
    reasons: [...new Set(notLive.map((s) => s.reason).filter(Boolean))]
  };
}

// The PR evidence behind a card, when GitHub is not live: the card says it
// was last verified then, never that it is ready now.
export function prEvidence(freshness) {
  const github = (freshness?.sources ?? []).find((s) => s.id === "github");
  if (!github || github.live) return null;
  return {
    live: false,
    source: "github",
    status: github.status,
    reason: github.reason,
    asOf: github.lastSuccessAt,
    nextRetryAt: github.nextRetryAt,
    line: sourceLine(github)
  };
}

// A merge card while its PR evidence is old: labelled as last verified,
// and never counted as ready now.
export function markCardEvidence(card, evidence) {
  if (!card || !evidence || !card.prRef) return card;
  const prCard = card.kind === "merge_ready" || card.kind === "ci_failed";
  if (!prCard) return card;
  const asOf = hhmm(evidence.asOf);
  return {
    ...card,
    evidence,
    readyLive: false,
    ...(card.kind === "merge_ready" && card.kindLabel === "PR Ready"
      ? { kindLabel: asOf ? `Ready as of ${asOf}` : "Ready (not rechecked)" }
      : {})
  };
}

// The main shows the fleet computer's freshness as of its last answer. Re-
// aged at read time: a source that was live then reads stale once its last
// success is old, and an unreachable fleet computer is its own line.
export function ageFreshness(freshness, { now = Date.now(), unreachable = null } = {}) {
  if (!freshness || !Array.isArray(freshness.sources)) return freshness ?? null;
  const health = {};
  let lastTickAt = null;
  for (const source of freshness.sources) {
    if (source.id === "supervisor") { lastTickAt = source.lastSuccessAt ?? null; continue; }
    health[source.id] = {
      status: source.status === "stale" && source.reason === FRESHNESS_REASONS.SCAN_STALE ? "live" : source.status,
      reason: source.status === "stale" && source.reason === FRESHNESS_REASONS.SCAN_STALE ? null : source.reason,
      label: cleanHostLabel(source.label),
      lastSuccessAt: source.lastSuccessAt ?? null,
      lastAttemptAt: source.lastAttemptAt ?? null,
      nextRetryAt: source.nextRetryAt ?? null,
      since: source.since ?? null,
      detail: source.detail ?? null,
      consecutiveNotLive: Number.isFinite(source.consecutiveNotLive) ? source.consecutiveNotLive : (source.status === "live" ? 0 : 1),
      staleAfterMs: Number.isFinite(source.staleAfterMs) ? source.staleAfterMs : null
    };
  }
  if (unreachable) {
    health["fleet-computer"] = { status: "offline", reason: FRESHNESS_REASONS.HOST_OFFLINE, lastSuccessAt: lastTickAt, lastAttemptAt: new Date(now).toISOString(), nextRetryAt: null, since: null, consecutiveNotLive: 2, detail: String(unreachable).slice(0, 200) };
  }
  const intervalMs = Math.max(60_000, Math.round((freshness.staleAfterMs ?? 300_000) / 3));
  return buildFreshness(health, { now, lastTickAt, scanIntervalMs: intervalMs, enabled: freshness.sources.some((s) => s.id === "supervisor") });
}
