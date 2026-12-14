// The Supervisor's PR reads, kept between scans so a scan every 30-60 s does
// not re-read every linked PR in full from GitHub's shared GraphQL budget.
// On 2026-12-02 two hosts doing exactly that (about 55-150 points a scan,
// 60-120 scans an hour each) used the account's 5,000 points 20-35 minutes
// into each window, and the owner's own merges then waited for the reset.
//
// Per open PR this keeps its last full read, when that read and the last
// cheap probe ran, and the probe fingerprint (sources/github.js
// prFingerprint) the full read was taken at. A scan asks plan() what to do:
// - serve: refs whose cached read stands (not due for a probe);
// - probe: refs due for a cheap change check;
// - full: refs with no usable read (new to the cache).
// After the probe, changed() says which probed refs moved (full read again)
// and sparse() adds a bounded catch-up of the oldest full reads. Merged PRs
// are final: served from their last read, never probed again. Closed ones
// are probed at the idle cadence, since they can be reopened.
// Nothing here calls GitHub; the Supervisor does, and tells this what came
// back.

// Merged is final. Closed is not: a closed PR can be reopened, so it is
// still probed (at the idle cadence) and the reopen reaches the terminal
// ledger as a newer OPEN read.
const FINAL_STATES = new Set(["MERGED"]);
const SETTLED_STATES = new Set(["MERGED", "CLOSED"]);
const WAIT_ROLLUPS = new Set(["PENDING", "EXPECTED"]);
const FAILED_ROLLUPS = new Set(["FAILURE", "ERROR"]);
const WAIT_MERGE_STATES = new Set(["UNKNOWN", "DIRTY", "BEHIND"]);
const MAX_ENTRIES = 1000;

// Whether something unresolved is waiting on this PR: CI running or failed,
// a merge state not computed or in conflict, review not settled (Codex not
// on the head, open threads, changes requested), or an explicit wait (an
// open question about it, which every merge card is). A waiting PR is
// probed every pollMs; once cleared (green, mergeable, reviewed, nobody
// asking), every idleProbeMs.
export function prIsWaiting(pr, { explicit = false } = {}) {
  if (!pr || SETTLED_STATES.has(pr.state)) return false;
  if (explicit || pr.stackParent) return true;
  // CI running, or failed and waiting for the fix push.
  if (WAIT_ROLLUPS.has(pr.ci?.state) || FAILED_ROLLUPS.has(pr.ci?.state) || (pr.ci?.pending?.length ?? 0) > 0) return true;
  // Merge state not computed yet, or a conflict / out-of-date branch to resolve.
  if (pr.mergeable === "UNKNOWN" || pr.mergeable === "CONFLICTING" || WAIT_MERGE_STATES.has(pr.mergeState)) return true;
  // Review not settled: Codex not on the head, threads open, changes requested.
  if (pr.codexReview?.reviewedHead === false || (pr.unresolvedThreads ?? 0) > 0 || pr.reviewDecision === "CHANGES_REQUESTED") return true;
  return false;
}

const ACTIVE_QUESTION_POLL_MS = 90_000;

export class PrReadCache {
  constructor({ now = () => Date.now(), pollMs = ACTIVE_QUESTION_POLL_MS, idleProbeMs = 15 * 60_000, activeQuestionPollMs = ACTIVE_QUESTION_POLL_MS, sparseMs = 2 * 60 * 60_000, sparseMax = 5, maxEntries = MAX_ENTRIES } = {}) {
    this.now = now;
    this.pollMs = pollMs;
    this.activeQuestionPollMs = Math.min(pollMs, activeQuestionPollMs);
    this.idleProbeMs = Math.max(pollMs, idleProbeMs);
    this.sparseMs = sparseMs;
    this.sparseMax = sparseMax;
    this.maxEntries = maxEntries;
    // ref -> { pr, fullAt, checkedAt, fingerprint, waiting }
    this.entries = new Map();
    // ref -> { state, at }: state-only reads of PRs this does not read in full.
    this.lite = new Map();
    // When GitHub last answered a probe or full read here (ms), for the
    // source's freshness on scans that served everything from the cache.
    this.lastCheckAt = null;
  }

  get(ref) {
    return this.entries.get(ref) ?? null;
  }

  // The cached state of a ref, for callers that only need OPEN/MERGED/
  // CLOSED (choosing among a thread's PRs): a merged or closed one always, an
  // open one checked within maxAgeMs. undefined: not known, ask GitHub;
  // null: GitHub said the number is no PR.
  recentState(ref, maxAgeMs = this.pollMs) {
    const at = this.now();
    const entry = this.entries.get(ref);
    if (entry?.pr && (FINAL_STATES.has(entry.pr.state) || at - entry.checkedAt <= maxAgeMs)) {
      const pr = entry.pr;
      return { state: pr.state ?? null, mergedAt: pr.mergedAt ?? null, closedAt: pr.closedAt ?? null, updatedAt: pr.updatedAt ?? null };
    }
    const lite = this.lite.get(ref);
    if (lite && (lite.state === null || FINAL_STATES.has(lite.state?.state) || at - lite.at <= maxAgeMs)) return lite.state;
    return undefined;
  }

  // A state-only read (fetchPrStateLite) GitHub answered: value is
  // { state, ... } or null for "no such PR".
  noteState(ref, value) {
    this.lite.delete(ref);
    this.lite.set(ref, { state: value ?? null, at: this.now() });
    while (this.lite.size > this.maxEntries) this.lite.delete(this.lite.keys().next().value);
  }

  // waiting: refs with an explicit wait. force: an owner's Scan now probes
  // every open ref now.
  plan(refs, { waiting = new Set(), force = false } = {}) {
    const at = this.now();
    const serve = new Map();
    const probe = [];
    const full = [];
    let waitingCount = 0;
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (!entry?.pr) { full.push(ref); continue; }
      const explicitWait = waiting.has(ref);
      entry.waiting = prIsWaiting(entry.pr, { explicit: explicitWait });
      if (entry.waiting) waitingCount += 1;
      if (FINAL_STATES.has(entry.pr.state)) { serve.set(ref, entry.pr); continue; }
      // A full read taken without a fingerprint cannot be compared: read again.
      if (!entry.fingerprint) { full.push(ref); continue; }
      const every = explicitWait
        ? this.activeQuestionPollMs
        : (entry.waiting ? this.pollMs : this.idleProbeMs);
      if (force || at - entry.checkedAt >= every) probe.push(ref);
      else serve.set(ref, entry.pr);
    }
    return { serve, probe, full, waitingCount };
  }

  // probes: ref -> probe ({ state, fingerprint, ... } | null for "no such
  // PR"). Returns the probed refs whose full read no longer stands; the rest
  // are marked checked now.
  changed(probes) {
    const at = this.now();
    const moved = [];
    for (const [ref, probe] of probes) {
      const entry = this.entries.get(ref);
      if (!entry) continue;
      this.lastCheckAt = at;
      if (!probe || !probe.fingerprint || probe.fingerprint !== entry.fingerprint) { moved.push(ref); continue; }
      entry.checkedAt = at;
    }
    return moved;
  }

  // Up to sparseMax open refs among candidates whose full read is older than
  // sparseMs, oldest first: a bounded catch-up for anything the fingerprint
  // cannot see (an edited comment, a gate status past the rollup's page).
  sparse(candidates, exclude = new Set()) {
    if (!(this.sparseMax > 0)) return [];
    const at = this.now();
    return [...new Set(candidates)]
      .filter((ref) => !exclude.has(ref))
      .map((ref) => [ref, this.entries.get(ref)])
      .filter(([, entry]) => entry?.pr && !FINAL_STATES.has(entry.pr.state) && at - entry.fullAt >= this.sparseMs)
      .sort((a, b) => a[1].fullAt - b[1].fullAt)
      .slice(0, this.sparseMax)
      .map(([ref]) => ref);
  }

  // A full read GitHub answered for ref.
  store(ref, pr) {
    const at = this.now();
    this.entries.delete(ref);
    this.entries.set(ref, { pr, fullAt: at, checkedAt: at, fingerprint: pr?.fingerprint ?? null, waiting: false });
    this.lastCheckAt = at;
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }

  // A ref GitHub says is no PR, or one no scan links any more.
  forget(ref) {
    this.entries.delete(ref);
  }

  // Counts for the state route and the PR's description of the policy.
  stats() {
    let waiting = 0;
    let final = 0;
    for (const entry of this.entries.values()) {
      if (FINAL_STATES.has(entry.pr?.state)) final += 1;
      else if (entry.waiting) waiting += 1;
    }
    return { cached: this.entries.size, waiting, final, pollMs: this.pollMs, idleProbeMs: this.idleProbeMs, sparseMs: this.sparseMs, sparseMax: this.sparseMax };
  }
}
