import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { PrReadCache, prIsWaiting } from "../src/fleet/pr-read-cache.js";
import { buildPrProbeQuery, buildPrQuery, fetchPrProbes, prFingerprint } from "../src/fleet/sources/github.js";
import { GithubThrottle, throttledGh } from "../src/fleet/github-throttle.js";
import { UsageMeter } from "../src/fleet/usage-meter.js";

const MIN = 60_000;
const A = "Spshulem/openAGI#1";
const B = "Spshulem/openAGI#2";
const C = "buildbetter-app/buildbetter#3";

function pr(ref, { state = "OPEN", ci = "SUCCESS", pending = [], mergeable = "MERGEABLE", mergeState = "CLEAN", reviewedHead = true, unresolvedThreads = 0, reviewDecision = null, fp = "1" } = {}) {
  return { ref, state, isDraft: false, ci: { state: ci, failing: [], pending }, mergeable, mergeState, reviewDecision, unresolvedThreads, codexReview: { reviewedHead, sha: null }, fingerprint: `${ref}:${fp}` };
}

// ---- PrReadCache policy -------------------------------------------------

test("PR read cache: a new PR is read in full, then served until its probe is due", () => {
  const now = { value: 0 };
  const cache = new PrReadCache({ now: () => now.value, pollMs: 5 * MIN, idleProbeMs: 15 * MIN });
  assert.deepEqual(cache.plan([A]).full, [A]);
  cache.store(A, pr(A));
  now.value = 4 * MIN;
  let plan = cache.plan([A]);
  assert.deepEqual([...plan.serve.keys()], [A]);
  assert.deepEqual(plan.probe, []);
  // A cleared PR (CI green, mergeable, Codex on head) waits for the idle probe.
  now.value = 6 * MIN;
  plan = cache.plan([A]);
  assert.deepEqual(plan.probe, [], "cleared PR is not probed at the 5-minute poll");
  now.value = 15 * MIN;
  assert.deepEqual(cache.plan([A]).probe, [A]);
});

test("PR read cache: waiting PRs are probed every poll; the cadence relaxes when the wait clears", () => {
  const now = { value: 0 };
  const cache = new PrReadCache({ now: () => now.value, pollMs: 5 * MIN, idleProbeMs: 15 * MIN });
  cache.store(A, pr(A, { ci: "PENDING", pending: ["test"] }));
  cache.store(B, pr(B, { mergeable: "UNKNOWN" }));
  cache.store(C, pr(C));
  now.value = 5 * MIN;
  // C has an explicit wait (an open question about it).
  const plan = cache.plan([A, B, C], { waiting: new Set([C]) });
  assert.deepEqual(plan.probe.sort(), [A, B, C].sort());
  // The probe saw A move (CI finished): full read, now cleared.
  assert.deepEqual(cache.changed(new Map([[A, { fingerprint: `${A}:2` }], [B, { fingerprint: `${B}:1` }], [C, { fingerprint: `${C}:1` }]])), [A]);
  cache.store(A, pr(A, { fp: "2" }));
  now.value = 10 * MIN;
  const next = cache.plan([A, B, C]);
  assert.deepEqual(next.probe, [B], "A cleared and C's question closed: only B still waits");
  assert.equal(cache.stats().waiting, 1);
});

test("PR read cache: merged and closed PRs are final; force probes every open PR; sparse catch-up is bounded", () => {
  const now = { value: 0 };
  const cache = new PrReadCache({ now: () => now.value, pollMs: 5 * MIN, idleProbeMs: 15 * MIN, sparseMs: 2 * 60 * MIN, sparseMax: 2 });
  cache.store(A, pr(A, { state: "MERGED" }));
  for (const ref of [B, C, "o/r#4"]) { now.value += MIN; cache.store(ref, pr(ref)); }
  now.value = 10 * 60 * MIN;
  const forced = cache.plan([A, B, C, "o/r#4"], { force: true });
  assert.ok(forced.serve.has(A), "merged PR served, never probed");
  assert.deepEqual(forced.probe.sort(), [B, C, "o/r#4"].sort());
  // Oldest two full reads first, none already being read.
  assert.deepEqual(cache.sparse([A, B, C, "o/r#4"], new Set()), [B, C]);
  assert.deepEqual(cache.sparse([A, B, C, "o/r#4"], new Set([B])), [C, "o/r#4"]);
});

test("prIsWaiting covers CI, merge state, Codex and explicit waits", () => {
  assert.equal(prIsWaiting(pr(A)), false, "green, mergeable, reviewed, nobody asking: cleared");
  assert.equal(prIsWaiting(pr(A, { ci: "FAILURE" })), true, "unresolved CI");
  assert.equal(prIsWaiting(pr(A, { mergeable: "CONFLICTING", mergeState: "DIRTY" })), true, "conflict");
  assert.equal(prIsWaiting(pr(A, { unresolvedThreads: 2 })), true, "open review threads");
  assert.equal(prIsWaiting(pr(A, { reviewDecision: "CHANGES_REQUESTED" })), true);
  assert.equal(prIsWaiting(pr(A, { ci: "PENDING" })), true);
  assert.equal(prIsWaiting(pr(A, { ci: "SUCCESS", pending: ["x"] })), true);
  assert.equal(prIsWaiting(pr(A, { mergeState: "UNKNOWN" })), true);
  assert.equal(prIsWaiting(pr(A, { reviewedHead: false })), true);
  assert.equal(prIsWaiting(pr(A), { explicit: true }), true);
  assert.equal(prIsWaiting(pr(A, { state: "MERGED", ci: "PENDING" }), { explicit: true }), false);
});

// ---- Probe query --------------------------------------------------------

test("the probe fingerprint matches the full read's and the probe query has no nested connections", () => {
  const node = {
    number: 1, state: "OPEN", isDraft: false, headRefOid: "abc", updatedAt: "2026-12-02T00:00:00Z", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null,
    commits: { nodes: [{ commit: { oid: "abc", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
    reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true, comments: { nodes: [] } }, { isResolved: false, comments: { nodes: [] } }] },
    comments: { totalCount: 7, pageInfo: { hasPreviousPage: true }, nodes: [] }, files: { pageInfo: { hasNextPage: false }, nodes: [] }
  };
  const probeNode = {
    number: 1, state: "OPEN", isDraft: false, headRefOid: "abc", updatedAt: "2026-12-02T00:00:00Z", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }, { isResolved: false }] }, comments: { totalCount: 7 }
  };
  assert.equal(prFingerprint(node), prFingerprint(probeNode));
  assert.notEqual(prFingerprint(node), prFingerprint({ ...probeNode, commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } }));
  assert.notEqual(prFingerprint(node), prFingerprint({ ...probeNode, comments: { totalCount: 8 } }), "a new comment (Codex) is a change");
  const probe = buildPrProbeQuery([{ repo: "Spshulem/openAGI", number: 1 }]);
  assert.match(probe, /rateLimit\{cost/);
  assert.doesNotMatch(probe, /comments\(last|files\(|contexts\(first:100|nodes\{__typename/, "no per-PR comment/file/check pages in the probe");
  assert.match(probe, /contexts\(first:1\)\{checkRunCountsByState\{state count\} statusContextCountsByState\{state count\}\}/);
  assert.match(buildPrQuery([{ repo: "Spshulem/openAGI", number: 1 }]), /comments\(last:30\)\{totalCount/);
});

test("fetchPrProbes reads one cheap query per 50 PRs and leaves unanswered refs unread", async () => {
  const calls = [];
  const run = async (bin, args) => {
    calls.push(args.join(" "));
    return { code: 0, stdout: JSON.stringify({ data: { rateLimit: { cost: 2, remaining: 4000, resetAt: "2026-12-02T23:00:00Z" }, r0: { p1: { number: 1, state: "OPEN", headRefOid: "abc", updatedAt: "t", commits: { nodes: [] }, reviewThreads: { nodes: [] }, comments: { totalCount: 0 } }, p2: null } } }) };
  };
  const unread = new Set();
  const out = await fetchPrProbes([A, B], { bins: { gh: "gh" } }, { run, unread, throttle: new GithubThrottle() });
  assert.equal(calls.length, 1);
  assert.equal(out.get(A).headOid, "abc");
  assert.ok(out.get(A).fingerprint);
  assert.equal(out.get(B), null, "GitHub answered no such PR");
  assert.equal(unread.size, 0);
});

// ---- Telemetry ------------------------------------------------------------

test("GitHub calls are metered per caller, with cached reads counted apart", async () => {
  const meter = new UsageMeter({ now: () => Date.parse("2026-12-02T12:00:00Z"), autoFlushMs: 0 });
  const throttle = new GithubThrottle();
  throttle.meter = (record) => meter.api("github", record);
  const run = async () => ({ code: 0, stdout: JSON.stringify({ data: { rateLimit: { cost: 3, remaining: 4000, resetAt: "2026-12-02T13:00:00Z" } } }) });
  await throttledGh(run, "gh", ["api", "graphql", "-f", "query=x"], {}, { throttle, caller: "scan:probe" });
  await throttledGh(run, "gh", ["api", "graphql", "-f", "query=y"], {}, { throttle, caller: "merge:preflight", background: false, coalesce: false });
  meter.api("github", { cached: 40, caller: "scan:cached" });
  const row = meter.summary().today.apis.github;
  assert.equal(row.points, 6);
  assert.equal(row.cached, 40);
  assert.deepEqual(row.byCaller["scan:probe"], { calls: 1, points: 3, held: 0, cached: 0 });
  assert.equal(row.byCaller["merge:preflight"].calls, 1);
  assert.equal(meter.summary().totals.githubCached, 40);
});

test("config: GitHub polls default to 5 minutes, apart from the scan, and are clamped", () => {
  const base = resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_PASEO_POLL_MS: "30000" }, { home: os.tmpdir() });
  assert.equal(base.paseo.pollMs, 30_000);
  assert.deepEqual({ ...base.github }, { prCache: true, pollMs: 5 * MIN, idleProbeMs: 15 * MIN, sparseMs: 120 * MIN, sparseMax: 5 });
  const tuned = resolveFleetConfig({ OPENAGI_FLEET_GITHUB_POLL_MS: "1000", OPENAGI_FLEET_GITHUB_PR_CACHE: "0" }, { home: os.tmpdir() });
  assert.equal(tuned.github.pollMs, MIN, "never faster than a minute");
  assert.equal(tuned.github.prCache, false);
});

// ---- Supervisor scans -------------------------------------------------------

function harness({ prCache = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-prcache-"));
  const now = { value: Date.parse("2026-12-02T12:00:00Z") };
  const github = new Map([[A, pr(A, { ci: "PENDING", pending: ["test"] })], [B, pr(B)]]);
  const calls = { full: [], probe: [], lite: [] };
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: "0", OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_FLEET_GITHUB_PR_CACHE: prCache ? "1" : "0" }, { home: dir, mode: "observe", limits: { ...DEFAULTS }, managerRef: "none" });
  const supervisor = new FleetSupervisor({ dataDir: dir, config, deps: {
    now: () => now.value,
    findPrForBranch: async () => null,
    fetchPrStates: async (refs) => { calls.full.push([...refs].sort()); return new Map(refs.filter((r) => github.has(r)).map((r) => [r, { ...github.get(r) }])); },
    fetchPrProbes: async (refs) => { calls.probe.push([...refs].sort()); return new Map(refs.map((r) => [r, github.has(r) ? { state: github.get(r).state, fingerprint: github.get(r).fingerprint } : null])); },
    fetchPrStateLite: async (refs) => { calls.lite.push([...refs].sort()); return new Map(refs.map((r) => [r, github.has(r) ? { state: github.get(r).state } : null])); }
  } });
  const scan = async ({ waiting = new Set(), force = false } = {}) => {
    supervisor.forcePrProbe = force;
    const unread = new Set();
    const prs = await supervisor.fetchPrs([{ key: "t1", prRefs: [A] }, { key: "t2", prRefs: [B] }], supervisor.config, async () => ({ code: 0, stdout: "" }), {}, unread, [], { waiting });
    return { prs, unread };
  };
  return { supervisor, now, github, calls, scan };
}

test("Supervisor: unchanged and cleared PRs are not re-read every scan", async () => {
  const h = harness();
  let { prs } = await h.scan();
  assert.deepEqual(h.calls.full, [[A, B]]);
  assert.equal(prs.size, 2);
  // Ten 30-second scans later: no GitHub call, same reads served.
  for (let i = 0; i < 9; i += 1) { h.now.value += 30_000; ({ prs } = await h.scan()); }
  assert.equal(h.calls.full.length, 1);
  assert.equal(h.calls.probe.length, 0);
  assert.equal(prs.get(B).ref, B);
  // At 5 minutes only the waiting PR (CI running) is probed; it has not moved.
  h.now.value += 30_000;
  await h.scan();
  assert.deepEqual(h.calls.probe, [[A]]);
  assert.equal(h.calls.full.length, 1, "unchanged probe: no full read");
  const usage = h.supervisor.usage.summary().today.apis.github;
  assert.ok(usage.cached >= 19, `cached reads counted (${usage.cached})`);
});

test("Supervisor: a probed change refreshes that PR in full, and the waiter stops once CI clears", async () => {
  const h = harness();
  await h.scan();
  h.github.set(A, pr(A, { ci: "SUCCESS", fp: "2" }));
  h.now.value += 5 * MIN;
  const { prs } = await h.scan();
  assert.deepEqual(h.calls.probe, [[A]]);
  assert.deepEqual(h.calls.full.at(-1), [A], "only the changed PR is read in full");
  assert.equal(prs.get(A).ci.state, "SUCCESS");
  // Cleared: the next 5-minute poll leaves A alone; the 15-minute idle probe checks both.
  h.now.value += 5 * MIN;
  await h.scan();
  assert.equal(h.calls.probe.length, 1);
  h.now.value += 10 * MIN;
  await h.scan();
  assert.deepEqual(h.calls.probe.at(-1), [A, B]);
  assert.equal(h.calls.full.length, 2, "nothing moved: no full read");
});

test("Supervisor: an open question makes its PR a waiter; owner's Scan now probes all; a merge is final", async () => {
  const h = harness();
  await h.scan();
  h.now.value += 5 * MIN;
  await h.scan({ waiting: new Set([B]) });
  assert.deepEqual(h.calls.probe.at(-1), [A, B]);
  h.github.set(B, pr(B, { state: "MERGED", fp: "m" }));
  h.now.value += 30_000;
  await h.scan({ force: true });
  assert.deepEqual(h.calls.probe.at(-1), [A, B], "Scan now probes every open PR at once");
  assert.deepEqual(h.calls.full.at(-1), [B]);
  const probes = h.calls.probe.length;
  h.now.value += 60 * MIN;
  await h.scan({ force: true });
  assert.deepEqual(h.calls.probe.at(-1), [A], "a merged PR is never probed again");
  assert.equal(h.calls.probe.length, probes + 1);
});

test("Supervisor: a probe GitHub could not answer leaves the PR unread, as before", async () => {
  const h = harness();
  await h.scan();
  h.supervisor.deps.fetchPrProbes = async (refs, config, { unread }) => { for (const r of refs) unread.add(r); return new Map(); };
  h.now.value += 5 * MIN;
  const { prs, unread } = await h.scan();
  assert.ok(unread.has(A));
  assert.equal(prs.has(A), false);
  assert.ok(prs.has(B), "B was not due and is still served");
});

test("Supervisor: with the cache off, or only a full reader injected, every scan reads every PR in full", async () => {
  const h = harness({ prCache: false });
  await h.scan();
  h.now.value += 30_000;
  await h.scan();
  assert.equal(h.calls.full.length, 2);
  const legacy = harness();
  delete legacy.supervisor.deps.fetchPrProbes;
  legacy.supervisor._prReadCache = null;
  await legacy.scan();
  legacy.now.value += 30_000;
  await legacy.scan();
  assert.equal(legacy.calls.full.length, 2);
});

test("Supervisor: choosing among a thread's PRs reuses states checked this poll", async () => {
  const h = harness();
  await h.scan();
  const thread = { key: "t3", kind: "codex", prRefs: [A, B] };
  await h.supervisor.preferOpenPrs([thread], h.supervisor.config, async () => ({ code: 0 }));
  assert.equal(h.calls.lite.length, 0, "both states came from the cache");
  const other = { key: "t4", kind: "codex", prRefs: [A, "o/r#9"] };
  await h.supervisor.preferOpenPrs([other], h.supervisor.config, async () => ({ code: 0 }));
  assert.deepEqual(h.calls.lite, [["o/r#9"]]);
  await h.supervisor.preferOpenPrs([other], h.supervisor.config, async () => ({ code: 0 }));
  assert.equal(h.calls.lite.length, 1, "a no-such-PR answer is remembered");
});

// ---- #413 freshness contracts --------------------------------------------

test("Supervisor: a cache hit keeps each PR's read time and the same PR view; a probe that confirms it refreshes it", async () => {
  const h = harness();
  const first = (await h.scan()).prs;
  const readAt = h.supervisor.prReadAt.get(B);
  h.now.value += 60_000;
  const second = (await h.scan()).prs;
  assert.equal(h.supervisor.prReadAt.get(B), readAt, "served from cache: read time unchanged");
  assert.equal(second.get(B), first.get(B), "the exact same PR view, so its review fingerprint cannot drift");
  h.now.value += 15 * MIN;
  await h.scan();
  assert.equal(h.supervisor.prReadAt.get(B), h.now.value, "the probe re-verified every field the card shows");
});

test("Supervisor: a throttled poll leaves due PRs unread, the source paused, and read times untouched", async () => {
  const h = harness();
  await h.scan();
  const readAt = h.supervisor.prReadAt.get(A);
  h.supervisor._githubThrottle = { inflight: new Map(), blocking: () => ({ kind: "primary", message: "GitHub's GraphQL rate limit for this account is used up until 23:07 UTC.", until: "2026-12-02T23:07:59Z" }) };
  h.now.value += 5 * MIN;
  const { prs, unread } = await h.scan();
  assert.ok(unread.has(A), "A was due and could not be read");
  assert.equal(prs.has(A), false);
  assert.ok(prs.has(B), "B was not due: still served");
  assert.equal(h.supervisor.prReadAt.get(A), readAt);
  assert.equal(h.supervisor.sourceHealth.entry("github").status, "paused");
  assert.equal(h.calls.probe.length, 0);
});

test("Supervisor: a scan served from the cache dates GitHub as of its last real answer, live only within the policy", async () => {
  const { buildFreshness } = await import("../src/fleet/freshness.js");
  const h = harness();
  await h.scan();
  const checkedAt = h.now.value;
  h.now.value += 3 * MIN;
  await h.scan();
  const entry = h.supervisor.sourceHealth.entry("github");
  assert.equal(Date.parse(entry.lastSuccessAt), checkedAt, "never stamped now");
  const view = (now) => buildFreshness(h.supervisor.store.sourceHealthState(), { now, lastTickAt: new Date(now).toISOString(), scanIntervalMs: h.supervisor.scanIntervalMs }).sources.find((src) => src.id === "github");
  assert.equal(view(h.now.value).status, "live");
  // A waits (CI running): live up to pollMs + two scans, then stale ("as of").
  assert.equal(view(checkedAt + 5 * MIN + 30_000).status, "live");
  assert.equal(view(checkedAt + 7 * MIN).status, "stale");
});

test("freshness: a mirror re-aging the rows (main, phone) keeps GitHub's own window", async () => {
  const { SourceHealth, buildFreshness, ageFreshness } = await import("../src/fleet/freshness.js");
  const at = Date.parse("2026-12-02T12:00:00Z");
  const health = new SourceHealth({ now: () => at });
  health.ok("supervisor", { at });
  health.ok("github", { at, staleAfterMs: 17 * MIN });
  const built = buildFreshness(health.state, { now: at, lastTickAt: new Date(at).toISOString(), scanIntervalMs: 30_000 });
  const github = (view) => view.sources.find((src) => src.id === "github");
  assert.equal(github(built).staleAfterMs, 17 * MIN);
  assert.equal(github(ageFreshness(built, { now: at + 8 * MIN })).status, "live", "inside its window on the mirror too");
  assert.equal(github(ageFreshness(built, { now: at + 18 * MIN })).status, "stale");
});

test("fingerprint: a new failing check moves it even while the raw rollup stays red (cancelled duplicate replaced)", () => {
  const base = (runs) => ({
    number: 1, state: "OPEN", isDraft: false, headRefOid: "abc", updatedAt: "t", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { checkRunCountsByState: runs, statusContextCountsByState: [] } } } }] },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] }, comments: { totalCount: 3 }
  });
  const before = prFingerprint(base([{ state: "SUCCESS", count: 4 }, { state: "CANCELLED", count: 1 }]));
  const after = prFingerprint(base([{ state: "SUCCESS", count: 4 }, { state: "CANCELLED", count: 1 }, { state: "FAILURE", count: 1 }]));
  assert.notEqual(before, after);
  assert.equal(before, prFingerprint(base([{ state: "CANCELLED", count: 1 }, { state: "SUCCESS", count: 4 }])), "order does not matter");
});

test("PR read cache: a closed PR is still probed (idle cadence) so a reopen is seen; only a merge is final", () => {
  const now = { value: 0 };
  const cache = new PrReadCache({ now: () => now.value, pollMs: 5 * MIN, idleProbeMs: 15 * MIN });
  cache.store(A, pr(A, { state: "CLOSED" }));
  cache.store(B, pr(B, { state: "MERGED" }));
  now.value = 5 * MIN;
  assert.deepEqual(cache.plan([A, B]).probe, [], "a closed PR is not a waiter");
  now.value = 15 * MIN;
  const plan = cache.plan([A, B]);
  assert.deepEqual(plan.probe, [A]);
  assert.ok(plan.serve.has(B));
  assert.deepEqual(cache.plan([A, B], { force: true }).probe, [A], "Scan now rechecks a closed PR too");
  assert.equal(cache.recentState(A, 5 * MIN), undefined, "a closed state goes stale like an open one");
  assert.equal(cache.recentState(B, 5 * MIN).state, "MERGED");
});
