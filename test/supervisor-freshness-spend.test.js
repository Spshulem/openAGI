// Needs You freshness and low-cost portfolio refresh:
// - GitHub quota pause and recovery, with other sources still updating;
// - OpenAGI model budget exhaustion pauses model stages (zero calls), with
//   its own reason, distinct from GitHub quota, offline hosts and errors;
// - unchanged scans (and scans while GitHub is paused) make no model calls;
// - verified terminal PR outcomes survive late or out-of-order reads, a
//   restart, and the main's mirror.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { GithubThrottle, throttledGh } from "../src/fleet/github-throttle.js";
import { FRESHNESS_REASONS, SourceHealth, ageFreshness, buildFreshness, markCardEvidence, prEvidence } from "../src/fleet/freshness.js";
import { foldTerminalOutcome, mergeCardBlocked, terminalPrView } from "../src/fleet/terminal-prs.js";
import { UsageMeter } from "../src/fleet/usage-meter.js";
import { createDecisionsKeepAliveGate } from "../src/fleet/decisions-gate.js";
import { FleetStore } from "../src/fleet/store.js";
import { createHubProactiveGuard } from "../src/fleet/proactive-gate.js";
import { OwnerPrecedentStore } from "../src/fleet/precedent-memory.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { localDay } from "../src/fleet/diagnose.js";
import { reviewFingerprint } from "../src/fleet/review.js";

const MIN = 60_000;
const NOW = Date.parse("2026-09-26T12:00:00.000Z");
const HEAD = "b".repeat(40);
const REF = "acme/app#7";

function makeThread(overrides = {}) {
  const { meta = {}, ...rest } = overrides;
  return {
    key: "codex:t1", kind: "codex", id: "t1", title: "Fix billing", cwd: "/work/t1", repo: "acme/app",
    branch: "spencer/fix", workspace: null, claudeSessionId: null, agentStatus: "idle",
    lastActivityAt: new Date(NOW - 60 * MIN).toISOString(), lastAgentText: "Pushed.", lastAgentAt: new Date(NOW - 60 * MIN).toISOString(),
    lastUserText: "continue", lastUserAt: new Date(NOW - 120 * MIN).toISOString(), error: null, openTasks: [], prRefs: [REF],
    live: null, writerLocked: false, archived: false, excluded: null, ...rest,
    meta: { source: "cli", ...meta }
  };
}

// Green, approved, clean: the thread is ready and its card is a merge card.
function readyPr(overrides = {}) {
  return {
    ref: REF, repo: "acme/app", number: 7, url: "https://github.com/acme/app/pull/7", title: "Fix",
    state: "OPEN", isDraft: false, headRef: "spencer/fix", headOid: HEAD, baseRef: "main", mergeState: "CLEAN",
    mergeable: "MERGEABLE", reviewDecision: "APPROVED", ci: { state: "SUCCESS", failing: [], pending: [] },
    unresolvedThreads: 0, codexReview: { reviewedHead: true, sha: "bbbbbbb" }, qa: { required: false, freshOnHead: null, sha: null },
    createdAt: new Date(NOW - 24 * 60 * MIN).toISOString(), updatedAt: new Date(NOW - 30 * MIN).toISOString(), ...overrides
  };
}

function fixture(t, { threads = [makeThread()], read, clock, review = undefined, deps = {}, dataDir = null } = {}) {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "fleet-fresh-"));
  if (!dataDir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: "0" }, { home: dir, mode: "observe", limits: { ...DEFAULTS }, managerRef: "none", ...(review ? { review } : {}) });
  config.enabled = true;
  const prCalls = [];
  const throttle = new GithubThrottle({ now: clock });
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config,
    deps: {
      now: clock,
      githubThrottle: throttle,
      executor: { deliver: async () => ({ status: "sent" }), inFlight: () => [], whenIdle: async () => {} },
      notifier: { notifyQuestion: async () => ({ outreachId: null, pushed: false, skipped: "push-off" }) },
      readLivePeers: () => new Map(),
      listCodexThreads: async () => threads.filter((th) => th.kind === "codex"),
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      readLocalGit: async () => ({ head: HEAD, branch: "spencer/fix", upstream: "origin/spencer/fix", ahead: 0, remote: "acme/app" }),
      findPrForBranch: async () => null,
      fetchPrStates: async (refs) => { prCalls.push(refs); return read(); },
      fetchPrStateLite: async (refs) => new Map(refs.filter((ref) => read().get(ref)).map((ref) => [ref, { state: read().get(ref).state }])),
      probeBuildBot3: async () => ({ reachable: true, checkedAt: new Date(clock()).toISOString(), gate: { state: "ok", reason: null, since: null }, fullQueue: 0, quickQueue: 0, load: [1, 1, 1], runs: [], timersDead: [], error: null }),
      checkLb: async () => ({ healthy: true, detail: "200", watchLine: null }),
      findManagerSession: () => null,
      ...deps
    }
  });
  return { supervisor, prCalls, throttle, dataDir: dir };
}

const source = (state, id) => state.freshness.sources.find((s) => s.id === id);

test("GitHub quota pause: PR reads stop with reason github-quota, other sources keep updating, recovery is live again", async (t) => {
  let now = NOW;
  const clock = () => now;
  const { supervisor, prCalls, throttle } = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock });
  await supervisor.tick();
  let state = supervisor.getState();
  const firstGood = source(state, "github").lastSuccessAt;
  assert.equal(source(state, "github").status, "live");
  assert.equal(state.freshness.banner, null);
  const readyCard = state.cards.find((card) => card.prRef === REF);
  assert.equal(readyCard?.kind, "merge_ready");
  assert.notEqual(readyCard.readyLive, false);

  // GitHub says the GraphQL budget is used up until 12:35.
  const reset = new Date(NOW + 35 * MIN).toISOString();
  throttle.enter("primary", { resetAt: reset, remaining: 0 });
  now += 5 * MIN;
  const calls = prCalls.length;
  await supervisor.tick();
  assert.equal(prCalls.length, calls, "no GitHub read while the quota is paused");
  state = supervisor.getState();
  const gh = source(state, "github");
  assert.equal(gh.status, "paused");
  assert.equal(gh.reason, FRESHNESS_REASONS.GITHUB_QUOTA);
  assert.equal(gh.lastSuccessAt, firstGood, "last good check is the one before the pause");
  assert.equal(Date.parse(gh.nextRetryAt), Date.parse(reset) + 5_000);
  // Codex chats kept updating during the pause.
  assert.equal(source(state, "codex").status, "live");
  assert.equal(source(state, "codex").lastSuccessAt, new Date(now).toISOString());
  assert.equal(state.freshness.status, "degraded");
  assert.match(state.freshness.banner.lines.join("\n"), /GitHub API quota/);
  assert.deepEqual(state.freshness.banner.reasons, [FRESHNESS_REASONS.GITHUB_QUOTA]);
  // The merge card says when it was last verified, never that it is ready now.
  const pausedCard = state.cards.find((card) => card.prRef === REF);
  assert.equal(pausedCard.readyLive, false);
  assert.equal(pausedCard.evidence.reason, FRESHNESS_REASONS.GITHUB_QUOTA);
  assert.match(pausedCard.kindLabel, /^Ready as of \d\d:\d\d UTC$/);
  assert.equal(state.usage.today.apis.github.held >= 1, true);

  // Past the reset: GitHub is read again and the banner is gone.
  now = NOW + 40 * MIN;
  await supervisor.tick();
  state = supervisor.getState();
  assert.equal(prCalls.length, calls + 1);
  assert.equal(source(state, "github").status, "live");
  assert.equal(state.freshness.banner, null);
  assert.notEqual(state.cards.find((card) => card.prRef === REF).readyLive, false);
});

test("model budget exhaustion pauses the review with zero model calls and its own reason; GitHub stays live", async (t) => {
  let now = NOW;
  let exceeded = true;
  const modelCalls = [];
  const runModel = async (request) => {
    modelCalls.push(request);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString(), prRefs: [] })];
  const { supervisor } = fixture(t, {
    threads, read: () => new Map(), clock: () => now, review: { enabled: true },
    deps: { runModel, modelBudget: () => ({ exceeded, spentUsd: 5, effectiveLimitUsd: 5, resetsAt: new Date(NOW + 12 * 60 * MIN).toISOString() }) }
  });
  await supervisor.tick();
  assert.equal(modelCalls.length, 0, "no review call while the budget is spent");
  let state = supervisor.getState();
  assert.equal(state.questions.length, 1, "the question still reaches the owner (fail open)");
  const models = source(state, "models");
  assert.equal(models.status, "paused");
  assert.equal(models.reason, FRESHNESS_REASONS.MODEL_BUDGET);
  assert.equal(models.nextRetryAt, new Date(NOW + 12 * 60 * MIN).toISOString());
  assert.notEqual(models.reason, FRESHNESS_REASONS.GITHUB_QUOTA);
  assert.equal(source(state, "github").status, "live");
  assert.match(state.freshness.banner.lines.join("\n"), /OpenAGI model budget is spent/);
  assert.equal(state.usage.today.models.review.skipped.budget >= 1, true);
  assert.equal(state.usage.today.models.review.calls, 0);

  // The budget resets: the review runs once, then stays quiet while nothing changes.
  exceeded = false;
  now += 5 * MIN;
  await supervisor.tick();
  assert.equal(modelCalls.length, 1);
  state = supervisor.getState();
  assert.equal(source(state, "models").status, "live");
  now += 5 * MIN;
  await supervisor.tick();
  assert.equal(modelCalls.length, 1, "an unchanged question is not reviewed again");
});

test("no-op scans and a GitHub pause make zero model calls; spend is metered by stage", async (t) => {
  let now = NOW;
  const modelCalls = [];
  const runModel = async (request) => {
    modelCalls.push(request);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  // An agent ask about its open PR: the review fingerprint includes the PR.
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString() })];
  // The timed recheck is on here (opt-in), so its paused-evidence hold is exercised too.
  const { supervisor, throttle } = fixture(t, { threads, read: () => new Map([[REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" })]]), clock: () => now, review: { enabled: true, recheckUnchanged: true }, deps: { runModel } });
  await supervisor.tick();
  assert.equal(modelCalls.length, 1, "a new question is reviewed once");
  // Same inputs: a no-op scan.
  now += 5 * MIN;
  const quiet = await supervisor.tick();
  assert.equal(modelCalls.length, 1);
  assert.equal(quiet.usage.modelCalls, 0);
  assert.equal(quiet.usage.noop, true);
  // GitHub paused: the PR is unread, which is not a change worth a model call.
  throttle.enter("primary", { resetAt: new Date(now + 30 * MIN).toISOString(), remaining: 0 });
  now += 5 * MIN;
  const paused = await supervisor.tick();
  assert.equal(modelCalls.length, 1, "an unread PR does not change the fingerprint");
  assert.equal(paused.usage.modelCalls, 0);
  // Past the 30-minute recheck while still paused: the due recheck waits for live evidence.
  now += 26 * MIN;
  throttle.enter("primary", { resetAt: new Date(now + 30 * MIN).toISOString(), remaining: 0 });
  await supervisor.tick();
  assert.equal(modelCalls.length, 1, "a due recheck on paused PR evidence waits");
  // GitHub back with the same PR: still unchanged.
  now += 31 * MIN;
  await supervisor.tick();
  const usage = supervisor.getState().usage;
  assert.equal(usage.today.models.review.calls, modelCalls.length);
  assert.equal(usage.today.models.review.skipped["evidence-paused"] >= 1, true);
  assert.equal(usage.today.models.review.skipped.unchanged >= 1, true);
  assert.equal(usage.totals.noopScans >= 1, true);
  assert.equal(usage.today.apis.github.held >= 1, true, "quota holds are API accounting, not model spend");
});

test("by default an unchanged question is never re-reviewed on a timer; a real change or Scan now is", async (t) => {
  let now = NOW;
  const modelCalls = [];
  const runModel = async (request) => {
    modelCalls.push(request);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString(), prRefs: [] })];
  const { supervisor } = fixture(t, { threads, read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  assert.equal(modelCalls.length, 1);
  for (let i = 0; i < 36; i += 1) { now += 5 * MIN; await supervisor.tick(); }
  assert.equal(modelCalls.length, 1, "three quiet hours, no second review");
  await supervisor.tick({ reason: "owner-scan" });
  assert.equal(modelCalls.length, 2, "the owner's Scan now still rechecks");
  threads[0].lastActivityAt = threads[0].lastAgentAt = new Date(now).toISOString();
  now += 5 * MIN;
  await supervisor.tick();
  assert.equal(modelCalls.length, 3, "new activity on the thread is a change");
});

test("a late OPEN read after a live merge never recreates the merge card, before or after a restart", async (t) => {
  let now = NOW;
  const { supervisor, dataDir } = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock: () => now });
  await supervisor.tick();
  const open = supervisor.getState().questions.find((q) => q.prRef === REF && q.kind === "ready");
  assert.ok(open, "a ready card is open");
  // The owner's merge: GitHub's own answer, recorded as a live action.
  const mergedAt = new Date(now + MIN).toISOString();
  supervisor.recordPrOutcome(REF, { state: "MERGED", mergedAt, headOid: HEAD }, { via: "live-action" });
  // A poll fetched before the merge arrives after it, still OPEN.
  now += 5 * MIN;
  const snapshot = await supervisor.tick();
  assert.equal(snapshot.threads[0].state, "done");
  assert.equal(supervisor.store.question(open.id).status, "resolved");
  assert.equal(supervisor.getState().cards.filter((card) => card.prRef === REF && card.kind === "merge_ready").length, 0);
  // The store refuses a new merge card for it from any path.
  const blocked = supervisor.store.upsertQuestion({ dedupeKey: `ready:${REF}:late`, kind: "ready", prRef: REF, title: "app #7 ready", options: ["merge"] });
  assert.equal(blocked.suppressed, true);
  assert.equal(blocked.terminal.state, "MERGED");
  // A restart: a new supervisor on the same data, GitHub still answering OPEN.
  const again = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock: () => now + 5 * MIN, dataDir });
  await again.supervisor.tick();
  const state = again.supervisor.getState();
  assert.equal(state.questions.filter((q) => q.prRef === REF && q.kind === "ready").length, 0);
  assert.equal(again.supervisor.store.terminalPr(REF).state, "MERGED");
  assert.equal(again.supervisor.store.terminalPr(REF).via, "live-action");
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("terminal outcomes are monotonic: MERGED is final; CLOSED lifts only for a read made after the close", () => {
  const T = NOW;
  let ledger = {};
  ({ ledger } = foldTerminalOutcome(ledger, REF, { state: "MERGED", mergedAt: new Date(T).toISOString(), via: "event" }, { now: T }));
  let r = foldTerminalOutcome(ledger, REF, { state: "OPEN", updatedAt: new Date(T + 60 * MIN).toISOString() }, { now: T });
  assert.equal(r.entry.state, "MERGED");
  r = foldTerminalOutcome(ledger, REF, { state: "CLOSED", closedAt: new Date(T).toISOString() }, { now: T });
  assert.equal(r.entry.state, "MERGED");
  assert.equal(terminalPrView(REF, ledger["acme/app#7"], { state: "OPEN", updatedAt: new Date(T + MIN).toISOString() }).state, "MERGED");
  // Case-insensitive repo names share one entry.
  assert.equal(mergeCardBlocked(ledger, { prRef: "Acme/App#7", kind: "ready" }).state, "MERGED");
  assert.equal(mergeCardBlocked(ledger, { prRef: REF, kind: "agent-ask" }), null, "only merge cards are refused");

  let closed = {};
  ({ ledger: closed } = foldTerminalOutcome(closed, REF, { state: "CLOSED", closedAt: new Date(T).toISOString() }, { now: T }));
  // A read GitHub made before the close (out of order) does not reopen it.
  r = foldTerminalOutcome(closed, REF, { state: "OPEN", updatedAt: new Date(T - MIN).toISOString() }, { now: T });
  assert.equal(r.entry.state, "CLOSED");
  assert.equal(terminalPrView(REF, closed["acme/app#7"], { state: "OPEN", updatedAt: new Date(T - MIN).toISOString() }).state, "CLOSED");
  // A read after the close is a real reopen.
  r = foldTerminalOutcome(closed, REF, { state: "OPEN", updatedAt: new Date(T + MIN).toISOString() }, { now: T });
  assert.equal(r.entry, null);
  assert.equal(r.changed, true);
});

test("the store keeps terminal outcomes across a reload", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-terminal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FleetStore({ dir, now: () => NOW });
  store.recordTerminalPr(REF, { state: "MERGED", mergedAt: new Date(NOW).toISOString(), via: "poll" });
  const reloaded = new FleetStore({ dir, now: () => NOW + MIN });
  assert.equal(reloaded.terminalPr(REF).state, "MERGED");
});

test("the main's mirror drops a merge card a late fleet state still shows, once the merge is verified", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mirror-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let terminalPrs = {};
  const card = { id: "question:fq_1", questionId: "fq_1", kind: "merge_ready", kindLabel: "PR Ready", prRef: REF, title: "app #7 ready" };
  const question = { id: "fq_1", kind: "ready", prRef: REF, title: "app #7 ready", status: "open", options: ["merge"] };
  const runtime = {
    nodeCapabilities: {
      dispatch: async () => ({ state: { questions: [question], cards: [card], actions: [], snapshot: null, terminalPrs }, response: { status: 200, body: {} } })
    },
    events: { emit: () => {} }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1", dataDir: dir });
  await remote.request("GET", "/fleet/api/state");
  assert.equal(remote.getState().cards.filter((c) => c.prRef === REF).length, 1);
  // The fleet computer verified the merge; a later answer from an older
  // state (or another copy) still carries the card.
  terminalPrs = { [REF]: { state: "MERGED", mergedAt: new Date(NOW).toISOString(), verifiedAt: new Date(NOW).toISOString(), via: "live-action" } };
  await remote.request("GET", "/fleet/api/state");
  terminalPrs = {};
  await remote.request("GET", "/fleet/api/state");
  const state = remote.getState();
  assert.equal(state.cards.filter((c) => c.prRef === REF).length, 0);
  assert.equal(state.questions.filter((q) => q.prRef === REF).length, 0);
  // Kept across a restart of the main.
  const restarted = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1", dataDir: dir });
  await restarted.request("GET", "/fleet/api/state");
  assert.equal(restarted.getState().cards.filter((c) => c.prRef === REF).length, 0);
});

test("each pause reason stays distinct, and one source pausing never marks another stale", () => {
  let now = NOW;
  const state = {};
  const health = new SourceHealth({ state, now: () => now });
  health.ok("codex");
  health.ok("github");
  health.ok("models");
  now += 2 * MIN;
  health.paused("github", FRESHNESS_REASONS.GITHUB_QUOTA, { detail: "GraphQL budget used up", nextRetryAt: new Date(now + 20 * MIN).toISOString() });
  health.paused("models", FRESHNESS_REASONS.MODEL_BUDGET, { nextRetryAt: new Date(now + 600 * MIN).toISOString() });
  health.offline("paseo-host:srv_b", { detail: "mac-mini: host status offline" });
  health.error("claude", { detail: "Paseo request timed out" });
  health.ok("codex");
  const fresh = buildFreshness(state, { now, lastTickAt: new Date(now).toISOString(), scanIntervalMs: MIN });
  const by = Object.fromEntries(fresh.sources.map((s) => [s.id, s]));
  assert.equal(by.github.reason, "github-quota");
  assert.equal(by.models.reason, "model-budget");
  assert.equal(by["paseo-host:srv_b"].reason, "host-offline");
  assert.equal(by.claude.reason, "source-error");
  assert.equal(by.codex.status, "live");
  assert.equal(by.supervisor.status, "live");
  assert.equal(new Set(fresh.banner.lines).size, 4);
  assert.deepEqual(fresh.banner.reasons.sort(), ["github-quota", "host-offline", "model-budget", "source-error"]);
  assert.match(fresh.banner.lines.find((l) => /mac-mini/.test(l)), /offline/);
  // Old evidence is not live: with no scan for a while, every source reads stale.
  const later = buildFreshness(state, { now: now + 30 * MIN, lastTickAt: new Date(now).toISOString(), scanIntervalMs: MIN });
  assert.equal(later.status, "stale");
  assert.equal(later.sources.find((s) => s.id === "codex").status, "stale");
  // The main re-ages a mirrored view and names an unreachable fleet computer.
  const aged = ageFreshness(fresh, { now: now + 30 * MIN, unreachable: "Fleet computer unreachable" });
  assert.equal(aged.sources.find((s) => s.id === "fleet-computer").status, "offline");
  assert.equal(aged.sources.find((s) => s.id === "codex").status, "stale");
  // A merge card on paused evidence says so; other cards are untouched.
  const evidence = prEvidence(fresh);
  assert.equal(markCardEvidence({ kind: "merge_ready", kindLabel: "PR Ready", prRef: REF }, evidence).readyLive, false);
  assert.equal(markCardEvidence({ kind: "blocker", kindLabel: "Owner blocker", prRef: REF }, evidence).readyLive, undefined);
});

test("an in-progress long scan does not present its last snapshot as an outage", () => {
  const now = NOW + 10 * MIN;
  const lastTickAt = new Date(NOW).toISOString();
  const health = { codex: { status: "live", lastSuccessAt: lastTickAt, lastAttemptAt: lastTickAt } };
  const running = buildFreshness(health, { now, lastTickAt, scanIntervalMs: MIN, running: true });
  assert.equal(running.status, "live");
  assert.equal(running.sources.find((source) => source.id === "supervisor").status, "live");
  assert.equal(running.sources.find((source) => source.id === "supervisor").detail, "Scan in progress.");

  const stopped = buildFreshness(health, { now, lastTickAt, scanIntervalMs: MIN, running: false });
  assert.equal(stopped.status, "stale");
  assert.equal(stopped.sources.find((source) => source.id === "supervisor").status, "stale");
});

test("a completed long scan keeps live sources current from its completion evidence", () => {
  const now = NOW + 7 * MIN;
  const sourceReadAt = new Date(NOW).toISOString();
  const scanFinishedAt = new Date(now - 30_000).toISOString();
  const health = { codex: { status: "live", lastSuccessAt: sourceReadAt, lastAttemptAt: sourceReadAt } };
  const freshness = buildFreshness(health, { now, lastTickAt: scanFinishedAt, scanIntervalMs: MIN, running: false });
  assert.equal(freshness.status, "live");
  assert.equal(freshness.sources.find((source) => source.id === "codex").status, "live");
});

test("supervisor marks an offline Paseo host and forgets it once it answers again", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.config.paseo = { enabled: true };
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: ["paseo:srv_b."], offlineHosts: [{ serverId: "srv_b", label: "mac-mini", status: "offline" }], at: NOW });
  let fresh = supervisor.getState().freshness;
  const host = fresh.sources.find((s) => s.id === "paseo-host:srv_b");
  assert.equal(host.reason, FRESHNESS_REASONS.HOST_OFFLINE);
  assert.match(host.detail, /mac-mini/);
  assert.equal(fresh.sources.find((s) => s.id === "paseo").status, "live", "the local Paseo source stays live");
  // It answers again: live, with its own last good check.
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: [], readHosts: [{ serverId: "srv_b", label: "mac-mini" }], at: NOW + MIN });
  fresh = supervisor.getState().freshness;
  assert.equal(fresh.sources.find((s) => s.id === "paseo-host:srv_b")?.status, "live");
  // No longer configured (neither read nor offline): it leaves the list.
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: [], readHosts: [], at: NOW + 2 * MIN });
  fresh = supervisor.getState().freshness;
  assert.equal(fresh.sources.some((s) => s.id === "paseo-host:srv_b"), false);
});

test("the Decisions gate keys an unread PR on its last good read: a GitHub pause costs no call", async () => {
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return { ok: true, json: async () => ({ answers: [{ name: "c0_keep_alive", probability: 0.1 }, { name: "c0_needs_owner", probability: 0.1 }], usage: { input_tokens: 300 }, model: "gpt-6-luna" }) };
  };
  const metered = [];
  const gate = createDecisionsKeepAliveGate({ config: { decisions: { enabled: true, apiKey: "sk-test-xxxxxxxxxxxxxxxxxxxx" } }, fetchImpl, now: () => NOW, meter: (r) => metered.push(r) });
  const thread = makeThread();
  const decision = { playbook: "idle-report", message: "Status?" };
  const pr = readyPr();
  await gate.evaluateBatch([{ thread, decision, pr, classified: { state: "idle-no-pr" } }], { started: NOW });
  assert.equal(fetches, 1);
  const again = await gate.evaluateBatch([{ thread, decision, pr: null, keyPr: pr, classified: { state: "idle-no-pr" } }], { started: NOW + MIN });
  assert.equal(fetches, 1, "same evidence, no second call");
  assert.equal(again.get(thread.key).cached, true);
  assert.deepEqual(metered.map((r) => r.skipped ?? "call"), ["call", "cached"]);
  assert.equal(metered[0].inputTokens, 300);
  assert.equal(metered[0].model, "gpt-6-luna");
});

test("GitHub calls are metered as API quota: points, holds and shared reads, never model spend", async () => {
  let now = NOW;
  const throttle = new GithubThrottle({ now: () => now });
  const records = [];
  throttle.meter = (r) => records.push(r);
  const run = async () => ({ code: 0, stdout: JSON.stringify({ data: { rateLimit: { cost: 3, remaining: 4000, resetAt: new Date(now + 30 * MIN).toISOString() } } }), stderr: "" });
  await Promise.all([throttledGh(run, "gh", ["api", "graphql", "-f", "query=x"], {}, { throttle }), throttledGh(run, "gh", ["api", "graphql", "-f", "query=x"], {}, { throttle })]);
  throttle.enter("primary", { resetAt: new Date(now + 30 * MIN).toISOString(), remaining: 0 });
  await throttledGh(run, "gh", ["api", "graphql", "-f", "query=y"], {}, { throttle });
  const meter = new UsageMeter({ now: () => now });
  for (const r of records) meter.api("github", r);
  const summary = meter.summary();
  assert.equal(summary.today.apis.github.calls, 1);
  assert.equal(summary.today.apis.github.points, 3);
  assert.equal(summary.today.apis.github.coalesced, 1);
  assert.equal(summary.today.apis.github.held, 1);
  assert.equal(summary.totals.modelCalls, 0);
});

// ─── Codex review of #413 ───────────────────────────────────────────────────

const REF2 = "acme/app#8";
const twoThreads = () => [
  makeThread(),
  makeThread({ key: "codex:t2", id: "t2", cwd: "/work/t2", branch: "spencer/other", prRefs: [REF2] })
];

test("a partial GitHub read: the unread PR's card says its last read, the GitHub row is not live, the catch-up line counts only live ready PRs", async (t) => {
  let now = NOW;
  let dropSecond = false;
  const prs = () => new Map([[REF, readyPr()], [REF2, readyPr({ ref: REF2, number: 8, headRef: "spencer/other" })]]);
  const { supervisor } = fixture(t, {
    threads: twoThreads(), read: prs, clock: () => now,
    deps: {
      readLocalGit: async (cwd) => ({ head: HEAD, branch: cwd.endsWith("t2") ? "spencer/other" : "spencer/fix", upstream: "x", ahead: 0, remote: "acme/app" }),
      fetchPrStates: async (refs, _config, { unread }) => {
        const all = prs();
        if (dropSecond) { unread.add(REF2); all.delete(REF2); }
        return new Map(refs.filter((ref) => all.has(ref)).map((ref) => [ref, all.get(ref)]));
      }
    }
  });
  await supervisor.tick();
  let state = supervisor.getState();
  assert.equal(state.cards.filter((card) => card.kind === "merge_ready" && card.readyLive !== false).length, 2);
  assert.match(state.catchUpSummary, /^2 PRs ready to merge/);
  const firstRead = new Date(now).toISOString();

  dropSecond = true;
  now += 5 * MIN;
  await supervisor.tick();
  state = supervisor.getState();
  const github = source(state, "github");
  assert.equal(github.status, "error");
  assert.match(github.detail, /1 of 2 PRs unread/);
  assert.equal(github.lastSuccessAt, new Date(now).toISOString(), "the PR GitHub did answer is current");
  const live = state.cards.find((card) => card.prRef === REF);
  const unread = state.cards.find((card) => card.prRef === REF2);
  assert.notEqual(live.readyLive, false);
  assert.equal(unread.readyLive, false);
  assert.equal(unread.evidence.asOf, firstRead);
  assert.match(unread.kindLabel, /^Ready as of /);
  assert.match(state.catchUpSummary, /1 PR ready to merge/);
  assert.match(state.catchUpSummary, /1 PR last seen ready, not rechecked/);

  // No scan for an hour: the PR read in the partial scan is old evidence too.
  now += 60 * MIN;
  state = supervisor.getState();
  assert.equal(state.cards.find((card) => card.prRef === REF).readyLive, false);
  assert.doesNotMatch(state.catchUpSummary, /ready to merge/);
});

test("with no scan for a while, a merge card is not shown as ready now", async (t) => {
  let now = NOW;
  const { supervisor } = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock: () => now });
  await supervisor.tick();
  assert.notEqual(supervisor.getState().cards.find((card) => card.prRef === REF).readyLive, false);
  now += 60 * MIN;
  const state = supervisor.getState();
  assert.equal(state.freshness.status, "stale");
  assert.equal(state.cards.find((card) => card.prRef === REF).readyLive, false);
  assert.doesNotMatch(state.catchUpSummary, /ready to merge/);
});

test("during a GitHub pause the catch-up line never says PRs are ready to merge", async (t) => {
  let now = NOW;
  const { supervisor, throttle } = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock: () => now });
  await supervisor.tick();
  assert.match(supervisor.getState().catchUpSummary, /1 PR ready to merge/);
  throttle.enter("primary", { resetAt: new Date(now + 30 * MIN).toISOString(), remaining: 0 });
  now += 5 * MIN;
  await supervisor.tick();
  const summary = supervisor.getState().catchUpSummary;
  assert.doesNotMatch(summary, /ready to merge/);
  assert.match(summary, /1 PR last seen ready, not rechecked/);
});

test("a closely related session speaking again re-reviews a kept question; unrelated repo activity does not", async (t) => {
  let now = NOW;
  const calls = [];
  const runModel = async (request) => {
    calls.push(request);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const asker = makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString(), prRefs: [], workspace: "billing" });
  const sibling = makeThread({ key: "codex:t2", id: "t2", cwd: "/work/t2", workspace: "billing", prRefs: [], lastAgentText: "Working.", lastAgentAt: new Date(NOW - 50 * MIN).toISOString() });
  const elsewhere = makeThread({ key: "codex:t3", id: "t3", cwd: "/work/t3", workspace: "search", prRefs: [], lastAgentText: "Working.", lastAgentAt: new Date(NOW - 50 * MIN).toISOString() });
  const threads = [asker, sibling, elsewhere];
  const { supervisor } = fixture(t, { threads, read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  assert.equal(calls.length, 1);
  // Same repo, other workspace: not a change for this question.
  elsewhere.lastAgentAt = elsewhere.lastActivityAt = new Date(now).toISOString();
  elsewhere.lastAgentText = "Shipped the search fix.";
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(calls.length, 1);
  // Same workspace: its new words may settle the ask.
  sibling.lastAgentAt = sibling.lastActivityAt = new Date(now).toISOString();
  sibling.lastAgentText = "Emailed the customer about the outage; done.";
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(calls.length, 2);
});

test("a scan's own usage is never negative across midnight UTC", () => {
  let now = Date.parse("2026-09-26T23:59:00.000Z");
  const meter = new UsageMeter({ now: () => now });
  for (let i = 0; i < 7; i += 1) meter.model("review", { calls: 1, items: 1 });
  for (let i = 0; i < 9; i += 1) meter.api("github", { calls: 1, points: 1 });
  const before = meter.counters();
  now = Date.parse("2026-09-27T00:01:00.000Z");
  meter.model("review", { calls: 1, items: 1 });
  meter.api("github", { calls: 1, points: 2 });
  const after = meter.counters();
  assert.deepEqual({ modelCalls: after.modelCalls - before.modelCalls, githubCalls: after.githubCalls - before.githubCalls, githubPoints: after.githubPoints - before.githubPoints }, { modelCalls: 1, githubCalls: 1, githubPoints: 2 });
  assert.equal(meter.summary().totals.modelCalls, 1, "the day bucket still starts at midnight");
});

test("a merge's recorded time is GitHub's, never the time the card was acted on", async (t) => {
  let now = NOW;
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => now });
  // Already merged, GitHub gave its time: that time is kept.
  assert.deepEqual(supervisor.mergeOutcomeRecord({ status: "already_merged", mergedAt: "2026-09-26T10:00:00.000Z" }, HEAD), { state: "MERGED", mergedAt: "2026-09-26T10:00:00.000Z", headOid: HEAD });
  // Already merged with no time: none is invented, and the ledger does not
  // stand in for a read (a post-merge ask is not closed on a guessed time).
  supervisor.recordPrOutcome(REF, supervisor.mergeOutcomeRecord({ status: "already_merged" }, HEAD), { via: "live-action" });
  assert.equal(supervisor.store.terminalPr(REF).mergedAt, null);
  const out = supervisor.withSettledPrs(new Map(), new Set([REF]));
  assert.equal(out.has(REF), false);
  // Merged just now: the observed time, marked inferred, and a later poll's real time replaces it.
  const REF3 = "acme/app#9";
  supervisor.recordPrOutcome(REF3, supervisor.mergeOutcomeRecord({ status: "merged" }, HEAD), { via: "live-action" });
  assert.equal(supervisor.store.terminalPr(REF3).mergedAtInferred, true);
  supervisor.recordPrOutcome(REF3, { state: "MERGED", mergedAt: "2026-09-26T11:59:30.000Z" }, { via: "poll" });
  assert.equal(supervisor.store.terminalPr(REF3).mergedAt, "2026-09-26T11:59:30.000Z");
  assert.equal(supervisor.store.terminalPr(REF3).mergedAtInferred, false);
  // A merge card for either PR is still refused.
  assert.equal(supervisor.store.upsertQuestion({ dedupeKey: "ready:x", kind: "ready", prRef: REF, title: "ready", options: ["merge"] }).suppressed, true);
});

test("the main's mirror: once the fleet computer's evidence goes stale, its merge cards and catch-up line stop saying ready", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mirror-age-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = new Date(Date.now() - 2 * 60 * MIN).toISOString();
  const freshness = buildFreshness({ github: { status: "live", lastSuccessAt: at, lastAttemptAt: at }, codex: { status: "live", lastSuccessAt: at, lastAttemptAt: at } },
    { now: Date.parse(at), lastTickAt: at, scanIntervalMs: MIN });
  assert.equal(freshness.status, "live", "live when the fleet computer answered");
  const card = { id: "question:fq_1", questionId: "fq_1", kind: "merge_ready", kindLabel: "PR Ready", prRef: REF, title: "app #7 ready" };
  const runtime = {
    nodeCapabilities: { dispatch: async () => ({ state: { questions: [], cards: [card], actions: [], snapshot: null, freshness, lastTickAt: at, catchUpSummary: "1 PR ready to merge." }, response: { status: 200, body: {} } }) },
    events: { emit: () => {} }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1", dataDir: dir });
  await remote.request("GET", "/fleet/api/state");
  const state = remote.getState();
  assert.equal(state.freshness.status, "stale");
  assert.equal(state.cards[0].readyLive, false);
  assert.notEqual(state.cards[0].kindLabel, "PR Ready");
  assert.doesNotMatch(state.catchUpSummary, /ready to merge/);
});

test("a source this configuration no longer reads leaves the freshness list", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: true, sourceErrors: {}, unknownPrefixes: [], at: NOW });
  assert.ok(supervisor.store.sourceHealthState().storage, "storage was read");
  // Restarted with storage off and Paseo-only.
  supervisor.config.paseo = { enabled: true, only: true };
  supervisor.noteSourceHealth({ paseoOnly: true, storageOn: false, sourceErrors: {}, unknownPrefixes: [], at: NOW + MIN });
  const ids = Object.keys(supervisor.store.sourceHealthState());
  for (const gone of ["storage", "codex", "claude", "conductor", "antigravity", "bb3", "lb"]) assert.equal(ids.includes(gone), false, gone);
  assert.ok(ids.includes("paseo"));
  // Hours later nothing reads stale on account of the removed sources.
  const fresh = buildFreshness(supervisor.store.sourceHealthState(), { now: NOW + MIN, lastTickAt: new Date(NOW + MIN).toISOString(), scanIntervalMs: MIN });
  assert.equal(fresh.banner, null);
});

test("a proactive review through the hosted hub guard is metered as model spend", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  let evaluated = 0;
  supervisor.runtime = {
    hubProactiveGuard: { evaluate: async () => { evaluated += 1; return { send: false, agentReviewed: true, reason: "suppressed_by_agent" }; } }
  };
  const result = await supervisor.postSupervisorChatUpdate("Two PRs merged overnight.", { proactive: true, metadata: { kind: "proactive_supervisor_delta" } });
  assert.equal(evaluated, 1, "the hub guard ran");
  assert.equal(result.posted, false);
  assert.equal(supervisor.usage.summary().today.models.proactive.calls, 1);
});

test("a question review that fails shows on the models row after the scan, not only on the next one", async (t) => {
  let now = NOW;
  const runModel = async () => { throw new Error("codex: timed out after 180s"); };
  Object.assign(runModel, { provider: "codex", model: "gpt-6-luna", lastRun: null });
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString(), prRefs: [] })];
  const { supervisor } = fixture(t, { threads, read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  const state = supervisor.getState();
  assert.match(state.settings.review.lastError, /timed out/);
  const models = source(state, "models");
  assert.equal(models.status, "error");
  assert.equal(models.reason, FRESHNESS_REASONS.SOURCE_ERROR);
  assert.match(models.detail, /question review failed/);
  assert.ok(state.freshness.banner);
});

test("the main's mirror keeps a fresh partial read's per-card result, and marks the read card once its evidence expires", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mirror-partial-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = new Date(Date.now() - MIN).toISOString();
  let health = {
    github: { status: "error", reason: FRESHNESS_REASONS.SOURCE_ERROR, lastSuccessAt: at, lastAttemptAt: at, detail: "1 of 2 PRs unread this scan" },
    codex: { status: "live", lastSuccessAt: at, lastAttemptAt: at }
  };
  const cards = () => [
    { id: "question:fq_1", questionId: "fq_1", kind: "merge_ready", kindLabel: "PR Ready", prRef: REF, title: "app #7 ready" },
    { id: "question:fq_2", questionId: "fq_2", kind: "merge_ready", kindLabel: "Ready as of 10:00 UTC", readyLive: false, prRef: REF2, title: "app #8 ready" }
  ];
  let lastTickAt = at;
  const runtime = {
    nodeCapabilities: {
      dispatch: async () => ({ state: { questions: [], cards: cards(), actions: [], snapshot: null, lastTickAt,
        freshness: buildFreshness(health, { now: Date.parse(lastTickAt), lastTickAt, scanIntervalMs: MIN }),
        catchUpSummary: "1 PR ready to merge and 1 PR last seen ready, not rechecked." }, response: { status: 200, body: {} } })
    },
    events: { emit: () => {} }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1", dataDir: dir });
  await remote.request("GET", "/fleet/api/state");
  let state = remote.getState();
  assert.notEqual(state.cards.find((card) => card.prRef === REF).readyLive, false, "read this scan: still live");
  assert.equal(state.cards.find((card) => card.prRef === REF2).readyLive, false);
  assert.match(state.catchUpSummary, /^1 PR ready to merge/);
  // The same partial answer, but its scan and read are two hours old now.
  lastTickAt = new Date(Date.now() - 120 * MIN).toISOString();
  health = { ...health, github: { ...health.github, lastSuccessAt: lastTickAt, lastAttemptAt: lastTickAt }, codex: { ...health.codex, lastSuccessAt: lastTickAt, lastAttemptAt: lastTickAt } };
  await remote.request("GET", "/fleet/api/state");
  state = remote.getState();
  assert.equal(state.cards.find((card) => card.prRef === REF).readyLive, false);
  assert.doesNotMatch(state.catchUpSummary, /ready to merge/);
});

test("the review meter counts the questions actually sent, not the backlog", async (t) => {
  let now = NOW;
  const sentPerCall = [];
  const runModel = async (request) => {
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    sentPerCall.push(entries.length);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const asks = Array.from({ length: 20 }, (_, i) => makeThread({ key: `codex:q${i}`, id: `q${i}`, cwd: `/work/q${i}`, prRefs: [],
    lastAgentText: `Should I email customer ${i} about the outage?`, lastAgentAt: new Date(NOW - 5 * MIN).toISOString() }));
  const { supervisor } = fixture(t, { threads: asks, read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  const review = supervisor.getState().usage.today.models.review;
  assert.ok(sentPerCall.length >= 1);
  assert.ok(sentPerCall.every((n) => n <= 15), "the batch is capped");
  assert.equal(review.calls, sentPerCall.length);
  assert.equal(review.items, sentPerCall.reduce((a, b) => a + b, 0), "items = questions sent");
});

test("an infra probe that returns its own failure is a failed read, not a live source", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: [], at: NOW,
    probes: { bb3: { reachable: false, error: "ssh probe timed out" }, lb: { healthy: false, detail: "unreachable: fetch failed (ECONNREFUSED)" } } });
  let health = supervisor.store.sourceHealthState();
  assert.equal(health.bb3.status, "error");
  assert.match(health.bb3.detail, /timed out/);
  assert.equal(health.bb3.lastSuccessAt, null, "no answer is no success");
  assert.equal(health.lb.status, "error");
  // An HTTP status codex-lb did return is an observed state: live.
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: [], at: NOW + MIN,
    probes: { bb3: { reachable: true }, lb: { healthy: false, detail: "HTTP 503" } } });
  health = supervisor.store.sourceHealthState();
  assert.equal(health.bb3.status, "live");
  assert.equal(health.lb.status, "live");
  // Not configured: not listed at all.
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: [], at: NOW + 2 * MIN,
    probes: { bb3: { reachable: null, error: "not configured" }, lb: { healthy: null, detail: "not configured" } } });
  health = supervisor.store.sourceHealthState();
  assert.equal(health.bb3, undefined);
  assert.equal(health.lb, undefined);
});

test("a PR closed, reopened and closed again keeps the newest closure: a read from in between does not lift it", () => {
  let ledger = {};
  ({ ledger } = foldTerminalOutcome(ledger, REF, { state: "CLOSED", closedAt: "2026-09-26T10:00:00.000Z" }, { now: NOW }));
  ({ ledger } = foldTerminalOutcome(ledger, REF, { state: "CLOSED", closedAt: "2026-09-26T12:00:00.000Z" }, { now: NOW }));
  assert.equal(ledger["acme/app#7"].closedAt, "2026-09-26T12:00:00.000Z");
  const r = foldTerminalOutcome(ledger, REF, { state: "OPEN", updatedAt: "2026-09-26T11:00:00.000Z" }, { now: NOW });
  assert.equal(r.entry?.state, "CLOSED", "the 11:00 read is from between the closes");
  // An older close changes nothing.
  ({ ledger } = foldTerminalOutcome(ledger, REF, { state: "CLOSED", closedAt: "2026-09-26T09:00:00.000Z" }, { now: NOW }));
  assert.equal(ledger["acme/app#7"].closedAt, "2026-09-26T12:00:00.000Z");
  // A read after the newest close is a real reopen.
  assert.equal(foldTerminalOutcome(ledger, REF, { state: "OPEN", updatedAt: "2026-09-26T12:30:00.000Z" }, { now: NOW }).entry, null);
});

test("a review decision, draft or mergeable change is new evidence for the review", async (t) => {
  let now = NOW;
  let decision = "CHANGES_REQUESTED";
  const calls = [];
  const runModel = async (request) => {
    calls.push(request);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const threads = [makeThread({ lastAgentText: "Should I address the requested changes or argue them?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString() })];
  const { supervisor } = fixture(t, { threads, read: () => new Map([[REF, readyPr({ reviewDecision: decision })]]), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  assert.equal(calls.length, 1);
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(calls.length, 1, "unchanged");
  decision = "APPROVED";
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(calls.length, 2, "the review decision changed");
});

test("a CLOSED read older than the verified outcome never wins the scan's view", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  const closed = (closedAt) => ({ ref: REF, state: "CLOSED", closedAt, updatedAt: closedAt });
  supervisor.withSettledPrs(new Map([[REF, closed("2026-09-26T12:00:00.000Z")]]), new Set());
  let out = supervisor.withSettledPrs(new Map([[REF, closed("2026-09-26T10:00:00.000Z")]]), new Set());
  assert.equal(out.get(REF).closedAt, "2026-09-26T12:00:00.000Z", "the newer closure");
  out = supervisor.withSettledPrs(new Map(), new Set([REF]));
  assert.equal(out.get(REF).closedAt, "2026-09-26T12:00:00.000Z", "and it is what an unread scan keeps");
  // A verified merge beats a stale CLOSED read.
  const REF4 = "acme/app#10";
  supervisor.recordPrOutcome(REF4, { state: "MERGED", mergedAt: "2026-09-26T11:00:00.000Z" }, { via: "live-action" });
  out = supervisor.withSettledPrs(new Map([[REF4, { ref: REF4, state: "CLOSED", closedAt: "2026-09-26T10:00:00.000Z" }]]), new Set());
  assert.equal(out.get(REF4).state, "MERGED");
  assert.equal(out.get(REF4).mergedAt, "2026-09-26T11:00:00.000Z");
});

test("a merge recorded after a cached close replaces it in the scan's settled reads", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.withSettledPrs(new Map([[REF, { ref: REF, state: "CLOSED", closedAt: "2026-09-26T10:00:00.000Z", updatedAt: "2026-09-26T10:00:00.000Z" }]]), new Set());
  assert.equal(supervisor.settledPrs.get(REF).state, "CLOSED");
  supervisor.recordPrOutcome(REF, { state: "MERGED", mergedAt: "2026-09-26T12:00:00.000Z" }, { via: "live-action" });
  const out = supervisor.withSettledPrs(new Map(), new Set([REF]));
  assert.equal(out.get(REF).state, "MERGED");
  assert.equal(out.get(REF).mergedAt, "2026-09-26T12:00:00.000Z");
});

test("a proactive review whose provider answers with no valid verdict is still metered, locally and through the hub guard", async (t) => {
  let generated = 0;
  const provider = { name: "openai", isConfigured: () => true, model: "gpt-6-luna", generate: async () => { generated += 1; return { text: "not JSON" }; } };
  // Local branch.
  const local = fixture(t, { read: () => new Map(), clock: () => NOW });
  local.supervisor.runtime = { agentHost: { modelProvider: provider } };
  await local.supervisor.postSupervisorChatUpdate("PR #7 needs your approval to merge.", { proactive: true, metadata: { kind: "proactive_supervisor_delta" } });
  assert.equal(generated, 1);
  let proactive = local.supervisor.usage.summary().today.models.proactive;
  assert.equal(proactive.calls, 1);
  assert.equal(proactive.failed, 1, "no valid verdict");
  // Hosted hub branch, through the real guard.
  const hub = fixture(t, { read: () => new Map(), clock: () => NOW });
  hub.supervisor.runtime = { agentHost: { modelProvider: provider }, hubProactiveGuard: createHubProactiveGuard({ getModelProvider: () => provider, now: () => NOW }) };
  await hub.supervisor.postSupervisorChatUpdate("PR #8 needs your approval to merge.", { proactive: true, metadata: { kind: "proactive_supervisor_delta" } });
  assert.equal(generated, 2, "the hub guard called the provider");
  proactive = hub.supervisor.usage.summary().today.models.proactive;
  assert.equal(proactive.calls, 1);
});

test("a scan's usage includes the model calls of its proactive digest and follow-through", async (t) => {
  let now = NOW;
  // Diagnosis is not due (it has its own metered models, tested apart).
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => now, deps: { diagnoseModels: { explain: async () => { throw new Error("not used"); }, duplicate: async () => false } } });
  supervisor.store.saveDiagnosis({ dailyDay: localDay(NOW), hourlyAt: new Date(NOW).toISOString() });
  // The scan posts the check-in itself only with the template composer.
  supervisor.updatePreferences({ checkinComposer: "template" });
  let digests = 0;
  // The digest runs after the snapshot is first saved; its review is spend of this scan.
  supervisor.maybePostProactiveSupervisorDigest = async () => {
    digests += 1;
    if (digests === 1) supervisor.usage.model("proactive", { calls: 1, items: 1 });
    return null;
  };
  const first = await supervisor.tick();
  assert.equal(first.usage.modelCalls, 1);
  assert.equal(supervisor.store.snapshot.usage.modelCalls, 1, "the saved snapshot too");
  now += 5 * MIN;
  const second = await supervisor.tick();
  assert.equal(second.usage.modelCalls, 0, "never attributed to the next scan");
});

test("with the agent composer a scan never runs the check-in: the scheduled job does", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { diagnoseModels: { explain: async () => { throw new Error("not used"); }, duplicate: async () => false } } });
  supervisor.store.saveDiagnosis({ dailyDay: localDay(NOW), hourlyAt: new Date(NOW).toISOString() });
  assert.equal(supervisor.checkinComposer(), "agent");
  // A check-in starts by planning (which decisions, and whether anything
  // can be posted now): the scan's own entry point and the job both do.
  let digests = 0;
  supervisor.maybePostProactiveSupervisorDigest = async () => {
    digests += 1;
    return null;
  };
  let planned = 0;
  supervisor.planCheckin = () => {
    planned += 1;
    return { result: null };
  };
  const scan = await supervisor.tick();
  assert.equal(digests + planned, 0, "a scan does not wait on a review turn");
  assert.equal(scan.usage.modelCalls, 0);
  assert.deepEqual(await supervisor.runScheduledCheckin(), { skipped: true, reason: "checkins-not-enabled" });
  assert.equal(planned, 1, "the Supervisor check-in job is what runs it");
});

test("a verdict made during a GitHub pause is reconsidered once the PR reads live, then not again", async (t) => {
  let now = NOW;
  const seen = [];
  const runModel = async (request) => {
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    seen.push(entries.map((e) => (e.context?.prs ?? e.prs ?? []).length));
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const thread = makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString() });
  const { supervisor, throttle } = fixture(t, { threads: [thread], read: () => new Map([[REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" })]]), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  assert.equal(seen.length, 1, "first review, with its PR");
  // GitHub paused; the thread moves: reviewed again, without the PR.
  throttle.enter("primary", { resetAt: new Date(now + 60 * MIN).toISOString(), remaining: 0 });
  thread.lastActivityAt = thread.lastAgentAt = new Date(now).toISOString();
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(seen.length, 2, "activity during the pause");
  const [question] = supervisor.getState().questions;
  assert.equal(supervisor.store.question(question.id).reviewPrEvidenceMissing, true);
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(seen.length, 2, "still paused: no call");
  // GitHub back, same PR: that verdict is reconsidered once, with the PR.
  now += 45 * MIN;
  await supervisor.tick();
  assert.equal(seen.length, 3, "reconsidered with live PR evidence");
  assert.equal(supervisor.store.question(question.id).reviewPrEvidenceMissing, false);
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(seen.length, 3, "and not again");
});

test("a call the meter cannot price is counted as unpriced, tokens or not", () => {
  const meter = new UsageMeter({ now: () => NOW });
  meter.model("decisions:keep-alive", { calls: 1, inputTokens: 1000, model: "custom-model" });
  meter.model("review", { calls: 1, model: "gpt-6-luna" });
  meter.model("decisions:relevance", { calls: 1, inputTokens: 1000, model: "gpt-6-luna" });
  const day = meter.summary().today.models;
  assert.equal(day["decisions:keep-alive"].unpricedCalls, 1, "unknown price");
  assert.equal(day["decisions:keep-alive"].usd, 0);
  assert.equal(day.review.unpricedCalls, 1, "no tokens reported");
  assert.equal(day["decisions:relevance"].unpricedCalls, 0);
  assert.ok(day["decisions:relevance"].usd > 0);
});

test("a scan that sees a new PR commit is not a no-op", async (t) => {
  let now = NOW;
  let head = HEAD;
  const { supervisor } = fixture(t, {
    read: () => new Map([[REF, readyPr({ headOid: head })]]), clock: () => now,
    deps: { readLocalGit: async () => ({ head, branch: "spencer/fix", upstream: "origin/spencer/fix", ahead: 0, remote: "acme/app" }) }
  });
  await supervisor.tick();
  now += 5 * MIN;
  assert.equal((await supervisor.tick()).usage.noop, true, "nothing changed");
  // The PR and the checkout move together; activity, state and CI do not.
  head = "c".repeat(40);
  now += 5 * MIN;
  const moved = await supervisor.tick();
  assert.equal(moved.threads[0].pr.head, "cccccccccc");
  assert.equal(moved.usage.noop, false, "a new commit is a change");
});

test("codex-lb health is recorded while only BuildBot3 is skipped", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.skip.bb3 = true;
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: false, sourceErrors: {}, unknownPrefixes: [], at: NOW,
    probes: { bb3: null, lb: { healthy: false, detail: "unreachable: fetch failed (ECONNREFUSED)" } } });
  const health = supervisor.store.sourceHealthState();
  assert.equal(health.lb?.status, "error", "the load balancer was read and failed");
  assert.equal(health.bb3, undefined, "BuildBot3 was not read");
});

test("the main's mirror drops a merged PR's card whatever its kind says (CI failed, needs rebase)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mirror-kind-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const question = { id: "fq_9", kind: "ready", prRef: REF, title: "app #7 ready", status: "open", options: ["merge"] };
  const card = { id: "question:fq_9", questionId: "fq_9", kind: "ci_failed", kindLabel: "CI Failed", prRef: REF, title: "app #7: checks failed" };
  const other = { id: "question:fq_10", questionId: "fq_10", kind: "ci_failed", kindLabel: "CI Failed", prRef: "acme/app#11", title: "app #11: checks failed" };
  const runtime = {
    nodeCapabilities: { dispatch: async () => ({ state: { questions: [question], cards: [card, other], actions: [], snapshot: null,
      terminalPrs: { [REF]: { state: "MERGED", mergedAt: new Date(NOW).toISOString(), verifiedAt: new Date(NOW).toISOString(), via: "live-action" } } }, response: { status: 200, body: {} } }) },
    events: { emit: () => {} }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1", dataDir: dir });
  await remote.request("GET", "/fleet/api/state");
  const state = remote.getState();
  assert.equal(state.questions.length, 0);
  assert.deepEqual(state.cards.map((c) => c.id), ["question:fq_10"], "its card goes with it; an unmerged PR's stays");
});

test("a precedent evaluation's Decisions request is metered", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-precedent-meter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OwnerPrecedentStore({ dir });
  const records = [];
  let requests = 0;
  const result = await store.evaluateCandidate(
    {
      question: { id: "fq_hygiene", kind: "agent-ask", title: "buildbetter #7644: CI failed on flaky shard. Re-run?",
        body: "Only e2e-shard (3) timed out on a known transient runner flake; all code checks passed.", options: ["run CI once more", "later"] },
      thread: { key: "paseo:srv_mac.999", repo: "buildbetter-app/buildbetter" }
    },
    {
      env: { OPENAI_API_KEY: "sk-test" },
      fetchImpl: async () => { requests += 1; return { ok: true, status: 200, async json() { return { answers: [{ name: "opt_0_routine_hygiene", probability: 0.95 }, { name: "requires_owner_judgment", probability: 0.03 }], usage: { input_tokens: 420 }, model: "gpt-6-luna" }; } }; },
      meter: (record) => records.push(record)
    }
  );
  assert.equal(result.matched, true);
  assert.ok(requests >= 1);
  assert.equal(records.filter((r) => !r.skipped).length, requests, "every request went to the meter");
  assert.equal(records[0].inputTokens, 420);
  // The supervisor routes it to its own stage.
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.usage.model("decisions:precedent", records[0]);
  assert.equal(supervisor.usage.summary().today.models["decisions:precedent"].calls, 1);
});

test("an Active Work goal verification's Decisions request is metered", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-aw-meter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return { ok: true, status: 200, async json() { return { answers: [{ name: "goal_accomplished", probability: 0.2 }], usage: { input_tokens: 310 }, model: "gpt-6-luna" }; } }; };
  const usage = new UsageMeter({ now: () => NOW });
  const manager = new ActiveWorkManager({
    dir, supervisor: { usage },
    config: { decisions: { enabled: true, apiKey: "sk-test" } },
    deps: { decisionsFetch: fetchImpl, env: { OPENAI_API_KEY: "sk-test" } }
  });
  const tracked = manager.trackWork({ project: "BuildBetter", goal: "Ship the Q4 launch checklist", doneCriteria: "Every launch item verified" });
  await manager.verifyGoalProgress({ id: tracked.item.id, evidenceSummary: "First batch done." });
  assert.equal(requests, 1);
  const row = usage.summary().today.models["decisions:active-work"];
  assert.equal(row.calls, 1);
  assert.equal(row.inputTokens, 310);
});

test("customer-issue routing through the route model is metered", async (t) => {
  let routed = 0;
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { routeModel: async () => { routed += 1; return "codex:t1"; } } });
  const before = supervisor.usage.summary().today.models.route?.calls ?? 0;
  await supervisor.customerIssueRunModel()("which session?");
  assert.equal(routed, 1);
  assert.equal(supervisor.usage.summary().today.models.route.calls, before + 1);
});

test("an off-scope question is reviewed with the PR the scan fetched for it", async (t) => {
  let now = NOW;
  const prompts = [];
  const runModel = async (request) => {
    prompts.push(request.prompt);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  const question = supervisor.store.upsertQuestion({ dedupeKey: "ask:codex:t9:x", kind: "agent-ask", threadKey: "codex:t9", prRef: REF, title: "Ship the billing fix?", options: ["yes", "no"] });
  const pr = readyPr({ reviewDecision: "REVIEW_REQUIRED" });
  // The thread is outside this scan's items (capped scope); its PR was fetched through askedPrs.
  const byKey = new Map([["codex:t9", makeThread({ key: "codex:t9", id: "t9", prRefs: [REF] })]]);
  await supervisor.reviewOpenQuestions({ asked: new Set([question.dedupeKey]), byKey, items: [], unreadPrs: new Set(), fetchedPrs: new Map([[REF, pr]]) });
  assert.equal(prompts.length, 1);
  const [entry] = JSON.parse(prompts[0].split("<questions>\n")[1].split("\n</questions>")[0]);
  assert.equal(entry.prs?.length, 1, "the review's PR evidence holds the fetched PR");
  assert.equal(supervisor.store.question(question.id).reviewPrEvidenceMissing, false);
});

test("a verdict made without a PR the scan did not read is marked and reconsidered once that PR is read", async (t) => {
  let now = NOW;
  const prompts = [];
  const runModel = async (request) => {
    prompts.push(request.prompt);
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  // The fingerprint knows this PR from an earlier read; this scan did not read it.
  supervisor.lastPrReads.set(REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" }));
  const question = supervisor.store.upsertQuestion({ dedupeKey: "ask:codex:t8:x", kind: "agent-ask", threadKey: "codex:t8", title: "Ship the billing fix?", options: ["yes", "no"] });
  const byKey = new Map([["codex:t8", makeThread({ key: "codex:t8", id: "t8", prRefs: [REF] })]]);
  const review = (fetchedPrs) => supervisor.reviewOpenQuestions({ asked: new Set([question.dedupeKey]), byKey, items: [], unreadPrs: new Set(), fetchedPrs });
  await review(new Map());
  assert.equal(prompts.length, 1);
  assert.equal(supervisor.store.question(question.id).reviewPrEvidenceMissing, true);
  now += 11 * MIN;
  await review(new Map());
  assert.equal(prompts.length, 1, "still not read: no call");
  now += 11 * MIN;
  await review(new Map([[REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" })]]));
  assert.equal(prompts.length, 2, "read now: reconsidered with it");
  assert.equal(supervisor.store.question(question.id).reviewPrEvidenceMissing, false);
  now += 11 * MIN;
  await review(new Map([[REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" })]]));
  assert.equal(prompts.length, 2, "and not again");
});

test("a review that falls back is metered as both of its provider requests", async (t) => {
  let now = NOW;
  const runModel = async (request) => {
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    runModel.lastAttempts = [{ provider: "codex", model: "gpt-6-luna", ok: false }, { provider: "claude", model: "claude-sonnet-5", ok: true }];
    runModel.lastRun = { provider: "claude", model: "claude-sonnet-5", fallbackReason: "codex: output was not JSON" };
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  Object.assign(runModel, { provider: "codex", model: "gpt-6-luna", lastRun: null, lastAttempts: [] });
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString(), prRefs: [] })];
  const { supervisor } = fixture(t, { threads, read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  const review = supervisor.getState().usage.today.models.review;
  assert.equal(review.calls, 2);
  assert.equal(review.failed, 1);
  assert.deepEqual(review.models, { "gpt-6-luna": 1, "claude-sonnet-5": 1 });
});

test("a spent model budget defers proactive reviews: no provider request through the hub guard or locally", async (t) => {
  let generated = 0;
  const provider = { name: "openai", isConfigured: () => true, model: "gpt-6-luna", generate: async () => { generated += 1; return { text: JSON.stringify({ send: true, reason: "ok", message: "A real update worth sending now." }) }; } };
  const budget = () => ({ exceeded: true, spentUsd: 5, effectiveLimitUsd: 5 });
  const hub = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { modelBudget: budget } });
  hub.supervisor.runtime = { agentHost: { modelProvider: provider }, hubProactiveGuard: createHubProactiveGuard({ getModelProvider: () => provider, now: () => NOW }) };
  const viaHub = await hub.supervisor.postSupervisorChatUpdate("PR #8 needs your approval to merge.", { proactive: true, metadata: { kind: "proactive_supervisor_delta" } });
  const local = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { modelBudget: budget } });
  local.supervisor.runtime = { agentHost: { modelProvider: provider } };
  const viaLocal = await local.supervisor.postSupervisorChatUpdate("PR #7 needs your approval to merge.", { proactive: true, metadata: { kind: "proactive_supervisor_delta" } });
  assert.equal(generated, 0, "no provider request while the budget is spent");
  for (const result of [viaHub, viaLocal]) {
    assert.equal(result.posted, false);
    assert.equal(result.deferred, true);
    assert.equal(result.reason, "model_budget");
  }
  assert.equal(hub.supervisor.usage.summary().today.models.proactive.skipped.budget, 1);
});

test("a spent model budget stops every other Supervisor model stage; deterministic handling stays", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-budget-all-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return { ok: true, status: 200, async json() { return { answers: [{ name: "opt_0_routine_hygiene", probability: 0.95 }, { name: "requires_owner_judgment", probability: 0.03 }, { name: "goal_accomplished", probability: 0.99 }], usage: { input_tokens: 100 }, model: "gpt-6-luna" }; } }; };
  const paused = () => ({ detail: "$5.00 of $5.00 today", nextRetryAt: null });
  // Precedent evaluation (routine hygiene): no request while paused.
  const precedents = new OwnerPrecedentStore({ dir: path.join(dir, "precedents") });
  const flakyCi = {
    question: { id: "fq_flaky", kind: "agent-ask", title: "buildbetter #7644: CI failed on flaky shard. Re-run?",
      body: "Only e2e-shard (3) timed out on a known transient runner flake; all code checks passed.", options: ["run CI once more", "later"] },
    thread: { key: "paseo:srv_mac.999", repo: "buildbetter-app/buildbetter" }
  };
  const held = await precedents.evaluateCandidate(flakyCi, { env: { OPENAI_API_KEY: "sk-test" }, fetchImpl, modelPaused: true });
  assert.equal(requests, 0, "precedent: no request");
  assert.equal(held.matched, false);
  // Active Work goal verification: no request while its supervisor is paused.
  const manager = new ActiveWorkManager({
    dir: path.join(dir, "aw"), supervisor: { modelBudgetPause: paused, usage: new UsageMeter({ now: () => NOW }) },
    config: { decisions: { enabled: true, apiKey: "sk-test" } }, deps: { decisionsFetch: fetchImpl, env: { OPENAI_API_KEY: "sk-test" } }
  });
  const tracked = manager.trackWork({ project: "BuildBetter", goal: "Ship the Q4 launch checklist", doneCriteria: "Every launch item verified" });
  await manager.verifyGoalProgress({ id: tracked.item.id, evidenceSummary: "Launch done." });
  assert.equal(requests, 0, "Active Work verification: no request");
  // Active Work ambiguous shortlist: waits, says why.
  const shortlist = await manager._evaluateAmbiguousShortlist([{ item: tracked.item }], { nowMs: NOW, maxDailyDecisionTokens: 1e6 });
  assert.equal(shortlist.used, false);
  assert.equal(requests, 0, "Active Work shortlist: no request");
  // Customer-issue routing: ranks without a model.
  let routed = 0;
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { modelBudget: () => ({ exceeded: true }), routeModel: async () => { routed += 1; return "codex:t1"; } } });
  assert.equal(supervisor.customerIssueRunModel(), null);
  assert.equal(routed, 0);
  assert.equal(supervisor.usage.summary().today.models.route.skipped.budget, 1);
  // And with the budget back, the same precedent is answered by Decisions.
  const answered = await precedents.evaluateCandidate(flakyCi, { env: { OPENAI_API_KEY: "sk-test" }, fetchImpl, modelPaused: false });
  assert.ok(requests >= 1, "budget back: Decisions is asked");
  assert.equal(answered.matched, true);
});

test("a Paseo host that goes offline keeps its last good check, so its banner line says how old its chats are", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor.config.paseo = { enabled: true };
  const base = { paseoOnly: false, storageOn: false, sourceErrors: {} };
  supervisor.noteSourceHealth({ ...base, unknownPrefixes: [], readHosts: [{ serverId: "srv_b", label: "mac-mini" }], at: NOW });
  supervisor.noteSourceHealth({ ...base, unknownPrefixes: ["paseo:srv_b."], offlineHosts: [{ serverId: "srv_b", label: "mac-mini", status: "offline" }], readHosts: [], at: NOW + 5 * MIN });
  const fresh = supervisor.getState().freshness;
  const host = fresh.sources.find((s) => s.id === "paseo-host:srv_b");
  assert.equal(host.status, "offline");
  assert.equal(host.lastSuccessAt, new Date(NOW).toISOString(), "its last successful read");
  const line = fresh.banner.lines.find((l) => /mac-mini/.test(l));
  assert.match(line, /last good check 12:00 UTC/);
  assert.doesNotMatch(line, /no successful check yet/);
});

test("paseo host labels use human names and never leak opaque srv_ IDs", () => {
  const state = {};
  const health = new SourceHealth({ state, now: () => NOW });
  health.offline("paseo-host:srv_YPz-2GSDPtzJ", { label: "BuildBot3", detail: "BuildBot3: host status offline" });
  const named = buildFreshness(state, { now: NOW, lastTickAt: new Date(NOW).toISOString(), scanIntervalMs: MIN });
  const host = named.sources.find((s) => s.id === "paseo-host:srv_YPz-2GSDPtzJ");
  assert.equal(host.label, "BuildBot3");
  assert.equal(named.banner.headline, "BuildBot3 is offline. Other sources are live.");
  assert.doesNotMatch(JSON.stringify({ label: host.label, headline: named.banner.headline, lines: named.banner.lines }), /srv_/);

  // Subsequent offline tick without label preserves the previously learned label.
  health.offline("paseo-host:srv_YPz-2GSDPtzJ", { detail: "not reachable from this computer" });
  const kept = buildFreshness(state, { now: NOW, lastTickAt: new Date(NOW).toISOString(), scanIntervalMs: MIN });
  assert.equal(kept.sources.find((s) => s.id === "paseo-host:srv_YPz-2GSDPtzJ").label, "BuildBot3");

  // Re-aging preserves the human label too.
  const aged = ageFreshness(kept, { now: NOW + 10 * MIN });
  assert.equal(aged.sources.find((s) => s.id === "paseo-host:srv_YPz-2GSDPtzJ").label, "BuildBot3");

  // No label at all -> generic human fallback, never raw srv_ ID.
  const unknownState = {};
  const unknownHealth = new SourceHealth({ state: unknownState, now: () => NOW });
  unknownHealth.offline("paseo-host:srv_xyz123", { detail: "not reachable from this computer" });
  const unknown = buildFreshness(unknownState, { now: NOW, lastTickAt: new Date(NOW).toISOString(), scanIntervalMs: MIN });
  assert.equal(unknown.sources.find((s) => s.id === "paseo-host:srv_xyz123").label, "A coding host");
  assert.doesNotMatch(unknown.banner.headline, /srv_/);

  // Persisted legacy detail "BuildBot3 (srv_YPz-2GSDPtzJ): host status offline" still extracts the human label.
  const legacyState = {
    "paseo-host:srv_YPz-2GSDPtzJ": {
      status: "offline",
      reason: FRESHNESS_REASONS.HOST_OFFLINE,
      detail: "BuildBot3 (srv_YPz-2GSDPtzJ): host status offline",
      lastSuccessAt: new Date(NOW - 5 * MIN).toISOString()
    }
  };
  const legacy = buildFreshness(legacyState, { now: NOW, lastTickAt: new Date(NOW).toISOString(), scanIntervalMs: MIN });
  assert.equal(legacy.sources.find((s) => s.id === "paseo-host:srv_YPz-2GSDPtzJ").label, "BuildBot3");

  // Mirrored snapshot carrying legacy label "Paseo host srv_YPz-2GSDPtzJ" still resolves to "BuildBot3".
  const mirroredLegacy = {
    status: "degraded",
    staleAfterMs: 5 * MIN,
    sources: [
      { id: "supervisor", label: "Supervisor scan", status: "live", lastSuccessAt: new Date(NOW).toISOString() },
      {
        id: "paseo-host:srv_YPz-2GSDPtzJ",
        label: "Paseo host srv_YPz-2GSDPtzJ",
        status: "offline",
        reason: FRESHNESS_REASONS.HOST_OFFLINE,
        lastSuccessAt: new Date(NOW - 5 * MIN).toISOString(),
        detail: "BuildBot3 (srv_YPz-2GSDPtzJ): host status offline"
      }
    ]
  };
  const reaged = ageFreshness(mirroredLegacy, { now: NOW });
  assert.equal(reaged.sources.find((s) => s.id === "paseo-host:srv_YPz-2GSDPtzJ").label, "BuildBot3");
  assert.doesNotMatch(reaged.banner.headline, /srv_/);
});

test("diagnosis model requests are metered, failed ones too, and wait while the budget is spent", async (t) => {
  let exceeded = false;
  let explained = 0;
  const diagnoseModels = {
    explain: async () => { explained += 1; if (explained === 2) throw new Error("model timed out"); return { ok: true }; },
    duplicate: async () => false
  };
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { diagnoseModels, modelBudget: () => ({ exceeded }) } });
  const models = supervisor.suggestionManager.models;
  await models.explain({});
  await assert.rejects(models.explain({}), /timed out/);
  await models.duplicate({});
  let day = supervisor.usage.summary().today.models;
  assert.equal(day["diagnose:explain"].calls, 2);
  assert.equal(day["diagnose:explain"].failed, 1);
  assert.equal(day["diagnose:explain"].models["gpt-6.1-sol"], 2);
  assert.equal(day["diagnose:duplicate"].calls, 1);
  exceeded = true;
  await assert.rejects(models.explain({}), /budget is spent/);
  assert.equal(explained, 2, "no request while the budget is spent");
  day = supervisor.usage.summary().today.models;
  assert.equal(day["diagnose:explain"].skipped.budget, 1);
  // The daily pass is not marked done while paused, so it runs after the reset.
  const before = supervisor.store.state.diagnosis?.dailyDay ?? null;
  supervisor.store.saveDiagnosis({ dailyDay: null, hourlyAt: new Date(NOW).toISOString() });
  await supervisor.diagnoseTick();
  assert.equal(supervisor.store.state.diagnosis?.dailyDay ?? null, null, "daily pass left for after the reset");
  void before;
});

test("every close sibling is in the review fingerprint, however many there are", () => {
  const asker = makeThread({ key: "codex:ask", id: "ask", cwd: "/work/ask", workspace: "billing", prRefs: [] });
  const siblings = Array.from({ length: 9 }, (_, i) => makeThread({ key: `codex:s${i}`, id: `s${i}`, cwd: `/work/s${i}`, workspace: "billing", prRefs: [], lastAgentAt: new Date(NOW - 60 * MIN).toISOString() }));
  const question = { id: "fq_x", title: "Email the customer?", options: ["yes", "no"], threadKey: asker.key };
  const threads = () => new Map([asker, ...siblings].map((t) => [t.key, t]));
  const before = reviewFingerprint(question, { threads: threads(), prs: new Map() });
  // The ninth sibling (sorts last by key) reports the work done.
  siblings[8].lastAgentAt = new Date(NOW).toISOString();
  assert.notEqual(reviewFingerprint(question, { threads: threads(), prs: new Map() }), before);
});

test("an SD card storage could not read keeps storage's last good check and warns", async (t) => {
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW });
  supervisor._storage = { sdUnknown: false, stop() {} };
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: true, sourceErrors: {}, unknownPrefixes: [], at: NOW });
  assert.equal(supervisor.store.sourceHealthState().storage.status, "live");
  supervisor._storage.sdUnknown = true;
  supervisor.noteSourceHealth({ paseoOnly: false, storageOn: true, sourceErrors: {}, unknownPrefixes: [], at: NOW + 5 * MIN });
  const storage = supervisor.store.sourceHealthState().storage;
  assert.equal(storage.status, "error");
  assert.match(storage.detail, /SD card could not be read/);
  assert.equal(storage.lastSuccessAt, new Date(NOW).toISOString());
});

test("usage recorded outside a scan survives a restart (on stop, and on its own after a moment)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-usage-persist-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = () => fixture(t, { read: () => new Map(), clock: () => NOW, dataDir: dir, deps: { routeModel: async () => "codex:t1" } }).supervisor;
  // Saved on stop.
  const first = make();
  await first.customerIssueRunModel()("which session?");
  first.stop();
  assert.equal(make().usage.summary().today.models.route.calls, 1);
  // Saved shortly after, with no scan and no stop.
  const second = make();
  second.usage.autoFlushMs = 20;
  await second.customerIssueRunModel()("which session?");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(make().usage.summary().today.models.route.calls, 2);
});

test("a follow-through verification notice is sent unreviewed while the budget is spent, never dropped", async (t) => {
  let generated = 0;
  const provider = { name: "openai", isConfigured: () => true, model: "gpt-6-luna", generate: async () => { generated += 1; return { text: "{}" }; } };
  const appended = [];
  const sessions = { getSession: () => ({ messages: [] }), appendMessage: (...args) => { appended.push(args); return { appended: [1] }; } };
  const { supervisor } = fixture(t, { read: () => new Map(), clock: () => NOW, deps: { modelBudget: () => ({ exceeded: true, spentUsd: 5, effectiveLimitUsd: 5 }) } });
  supervisor.runtime = { agentHost: { modelProvider: provider, store: sessions }, hubProactiveGuard: createHubProactiveGuard({ getModelProvider: () => provider, now: () => NOW, failClosed: true }) };
  const notice = await supervisor.postSupervisorChatUpdate("**Post-send verification — the session hit an error**", { dedupeKey: "ftw:a", metadata: { kind: "follow_through_verification" } });
  assert.equal(notice.posted, true);
  assert.equal(notice.agentReviewed, false);
  assert.equal(generated, 0, "no model request");
  // An ordinary proactive digest still waits.
  const digest = await supervisor.postSupervisorChatUpdate("Two PRs merged overnight.", { proactive: true, metadata: { kind: "proactive_supervisor_delta" } });
  assert.equal(digest.reason, "model_budget");
});

test("a restart during a GitHub pause is not a change: the last good PR reads survive it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-prreads-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = NOW;
  const calls = [];
  const runModel = async (request) => {
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    calls.push(entries.length);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString() })];
  const read = () => new Map([[REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" })]]);
  const first = fixture(t, { threads, read, clock: () => now, review: { enabled: true }, deps: { runModel }, dataDir: dir });
  await first.supervisor.tick();
  now += 5 * MIN;
  await first.supervisor.tick();
  assert.equal(calls.length, 1);
  first.supervisor.stop();
  // Restarted while GitHub's quota is used up.
  const second = fixture(t, { threads, read, clock: () => now, review: { enabled: true }, deps: { runModel }, dataDir: dir });
  second.throttle.enter("primary", { resetAt: new Date(now + 60 * MIN).toISOString(), remaining: 0 });
  now += 5 * MIN;
  await second.supervisor.tick();
  assert.equal(calls.length, 1, "no review on the restart");
  now += 61 * MIN;
  await second.supervisor.tick();
  assert.equal(calls.length, 1, "nor when GitHub comes back with the same PR");
});

test("a thread source failing for one scan is not a change, and its question keeps its chat", async (t) => {
  let now = NOW;
  const calls = [];
  const runModel = async (request) => {
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    calls.push(entries);
    return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const threads = [makeThread({ lastAgentText: "Should I email the customer about the outage?", lastAgentAt: new Date(NOW - 5 * MIN).toISOString() })];
  let failCodex = false;
  const { supervisor } = fixture(t, { threads, read: () => new Map([[REF, readyPr({ reviewDecision: "REVIEW_REQUIRED" })]]), clock: () => now, review: { enabled: true },
    deps: { runModel, listCodexThreads: async () => { if (failCodex) throw new Error("codex sqlite busy"); return threads; } } });
  await supervisor.tick();
  assert.equal(calls.length, 1);
  failCodex = true;
  now += 11 * MIN;
  const failed = await supervisor.tick();
  assert.equal(calls.length, 1, "the carried thread is unchanged evidence");
  assert.equal(failed.usage.modelCalls, 0);
  failCodex = false;
  now += 11 * MIN;
  await supervisor.tick();
  assert.equal(calls.length, 1, "nor is its return");
  // Forced (Scan now): the review still sees the carried chat.
  failCodex = true;
  await supervisor.tick({ reason: "owner-scan" });
  assert.equal(calls.at(-1)[0].threads?.length, 1, "reviewed with its chat");
});

test("a judge read that finds no transcript is not a model call", async (t) => {
  const threads = [makeThread({ key: "codex:j1", id: "j1", cwd: "/work/j1" })];
  const judge = { enabled: true, judge: async () => ({ action: "wait", reason: "queued" }) };
  const { supervisor } = fixture(t, { threads, read: () => new Map([[REF, readyPr({ ci: { state: "FAILURE", failing: ["x"], pending: [] } })]]), clock: () => NOW, deps: { judge } });
  supervisor.forceMode = "auto";
  // Make the transcript read fail for every judged thread.
  const judgeNudges = supervisor.judgeNudges.bind(supervisor);
  supervisor.judgeNudges = async (items, opts) => {
    // Its transcript cannot be read: the read throws before any model request.
    for (const item of items) item.thread = { ...item.thread, meta: { ...item.thread.meta, get file() { throw new Error("transcript unreadable"); } } };
    return judgeNudges(items, opts);
  };
  await supervisor.tick();
  const judged = supervisor.usage.summary().today.models.judge;
  const failedReads = supervisor.getState().actions.filter((a) => a.kind === "judge" && /conversation unavailable/.test(a.reason ?? "")).length;
  assert.ok(failedReads >= 1, "the judge tried and found no transcript");
  assert.equal(judged?.calls ?? 0, 0, `no model call for ${failedReads} failed transcript read(s)`);
});

test("gh pr commands are GraphQL points; REST gh api calls are not", async () => {
  const throttle = new GithubThrottle({ now: () => NOW });
  const records = [];
  throttle.meter = (r) => records.push(r);
  const run = async () => ({ code: 0, stdout: "[]", stderr: "" });
  await throttledGh(run, "gh", ["pr", "view", "7", "--repo", "acme/app", "--json", "state"], {}, { throttle });
  await throttledGh(run, "gh", ["api", "repos/acme/app/pulls/7"], {}, { throttle });
  assert.deepEqual(records.map((r) => r.points), [1, 0]);
});

test("a SendMessage relay delivery's model request is metered", async () => {
  const { createExecutor } = await import("../src/fleet/executor.js");
  const seen = [];
  const executor = createExecutor({ config: { bins: {}, paths: {}, relayModel: "claude-haiku-4-5" }, run: async () => ({ code: 0, stdout: "DONE", stderr: "" }), onModelCall: (r) => seen.push(r) });
  assert.equal(typeof executor.deliver, "function");
  // The relay step itself, as plan() builds it for a live peer.
  const thread = { key: "claude:p1", kind: "claude", id: "p1", cwd: "/tmp", live: { peerName: "peer-1" }, meta: {} };
  await executor.deliver({ thread, message: "hello", route: "peer-relay", playbook: "owner-message" }).catch(() => null);
  if (seen.length) assert.deepEqual(seen[0], { stage: "relay", ok: true, model: "claude-haiku-4-5" });
  else assert.fail("relay route was not exercised; check route name");
});

test("rebuilding the catch-up line never counts finished notices as decisions (supervisor and mirror)", async (t) => {
  let now = NOW;
  const { supervisor, throttle } = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock: () => now });
  await supervisor.tick();
  // A finished session's notice alongside the ready PR.
  supervisor.store.upsertQuestion({ dedupeKey: "completed:codex:fin", kind: "completed", threadKey: "codex:t1", title: "Finished: docs refresh", body: "Done; nothing waits on you.", options: ["Got it"] });
  throttle.enter("primary", { resetAt: new Date(now + 30 * MIN).toISOString(), remaining: 0 });
  now += 5 * MIN;
  await supervisor.tick();
  const summary = supervisor.getState().catchUpSummary;
  assert.match(summary, /1 PR last seen ready, not rechecked/);
  assert.doesNotMatch(summary, /decision/, "the finished notice is not a decision");
  // The main's mirror, re-aging the same state.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mirror-summary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = new Date(Date.now() - 2 * 60 * MIN).toISOString();
  const freshness = buildFreshness({ github: { status: "live", lastSuccessAt: at, lastAttemptAt: at } }, { now: Date.parse(at), lastTickAt: at, scanIntervalMs: MIN });
  const cards = [
    { id: "question:fq_r", questionId: "fq_r", kind: "merge_ready", kindLabel: "PR Ready", prRef: REF, needsYou: true },
    { id: "question:fq_d", questionId: "fq_d", kind: "completed", kindLabel: "Finished", needsYou: false }
  ];
  const runtime = { nodeCapabilities: { dispatch: async () => ({ state: { questions: [], cards, actions: [], snapshot: null, freshness, lastTickAt: at, catchUpSummary: "1 PR ready to merge." }, response: { status: 200, body: {} } }) }, events: { emit: () => {} } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1", dataDir: dir });
  await remote.request("GET", "/fleet/api/state");
  const mirrored = remote.getState().catchUpSummary;
  assert.match(mirrored, /1 PR last seen ready, not rechecked/);
  assert.doesNotMatch(mirrored, /decision/);
});

test("an owner reply in a closely related session re-reviews a kept question; a Supervisor nudge there does not", () => {
  const asker = makeThread({ key: "codex:ask", id: "ask", cwd: "/work/ask", workspace: "billing", prRefs: [] });
  const sibling = makeThread({ key: "codex:sib", id: "sib", cwd: "/work/sib", workspace: "billing", prRefs: [],
    lastUserText: "[OpenAGI supervisor] Status check: anything blocking?", lastUserAt: new Date(NOW - 60 * MIN).toISOString() });
  const question = { id: "fq_x", title: "Cancel the release?", options: ["yes", "no"], threadKey: asker.key };
  const fp = () => reviewFingerprint(question, { threads: new Map([[asker.key, asker], [sibling.key, sibling]]), prs: new Map() });
  const before = fp();
  // Another Supervisor nudge there: not an answer, not a change.
  sibling.lastUserText = "[OpenAGI supervisor] Still blocked? Reply with the next step.";
  sibling.lastUserAt = new Date(NOW - 30 * MIN).toISOString();
  assert.equal(fp(), before);
  // The owner answers there.
  sibling.lastUserText = "Cancel the release of PR #7 in both threads";
  sibling.lastUserAt = new Date(NOW).toISOString();
  assert.notEqual(fp(), before, "the owner's reply is a change");
});

test("a close held back by the mass-close cap is reviewed again at the next review, though its evidence is unchanged", async (t) => {
  let now = NOW;
  let closeAll = false;
  const calls = [];
  const runModel = async (request) => {
    const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
    calls.push(entries.map((e) => e.id));
    return { reviews: entries.map((e) => (closeAll
      ? { id: e.id, decision: "close", category: "stale", reason: "settled elsewhere" }
      : { id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
  };
  const threads = Array.from({ length: 4 }, (_, i) => makeThread({ key: `codex:d${i}`, id: `d${i}`, cwd: `/work/d${i}`, prRefs: [],
    lastAgentText: `Should I email customer ${i} about the outage?`, lastAgentAt: new Date(NOW - 5 * MIN).toISOString() }));
  const { supervisor } = fixture(t, { threads, read: () => new Map(), clock: () => now, review: { enabled: true }, deps: { runModel } });
  await supervisor.tick();
  assert.equal(supervisor.getState().questions.length, 4);
  // The owner's Scan now: the review closes all four; the cap keeps one.
  closeAll = true;
  now += 11 * MIN;
  await supervisor.tick({ reason: "owner-scan" });
  const left = supervisor.getState().questions;
  assert.equal(left.length, 1, "three closed, one held back");
  assert.ok(supervisor.store.question(left[0].id).reviewDeferredAt);
  // An hour later, nothing changed: the held-back close is still reviewed.
  const before = calls.length;
  now += 60 * MIN;
  await supervisor.tick();
  assert.equal(calls.length, before + 1);
  assert.deepEqual(calls.at(-1), [left[0].id]);
  assert.equal(supervisor.store.question(left[0].id).status, "resolved");
});

test("an open merge card is settled once the ledger has its PR merged, even with no merge time", async (t) => {
  let now = NOW;
  const { supervisor } = fixture(t, { read: () => new Map([[REF, readyPr()]]), clock: () => now });
  await supervisor.tick();
  const ready = supervisor.getState().questions.find((q) => q.prRef === REF && q.kind === "ready");
  assert.ok(ready);
  // "Already merged", no time: the ledger records MERGED but stands in for no read.
  supervisor.recordPrOutcome(REF, supervisor.mergeOutcomeRecord({ status: "already_merged" }, HEAD), { via: "live-action" });
  now += 5 * MIN;
  await supervisor.tick();
  assert.equal(supervisor.store.question(ready.id).status, "resolved");
  assert.equal(supervisor.getState().cards.filter((c) => c.prRef === REF && c.kind === "merge_ready").length, 0);
});

test("the throttle's recovery probe is metered as a GraphQL request", async () => {
  const throttle = new GithubThrottle({ now: () => NOW });
  const records = [];
  throttle.meter = (r) => records.push(r);
  let call = 0;
  const run = async (_bin, args) => {
    call += 1;
    if (call === 1) return { code: 1, stdout: "", stderr: "GraphQL: API rate limit already exceeded for user ID 1." };
    return { code: 0, stdout: JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 0, resetAt: new Date(NOW + 20 * MIN).toISOString() } } }), stderr: "" };
  };
  await throttledGh(run, "gh", ["api", "graphql", "-f", "query=x"], {}, { throttle });
  assert.equal(call, 2, "the request, then the probe");
  assert.equal(records.filter((r) => r.calls === 1).length, 2, "both metered");
});

test("after a restart, a PR a partial read missed keeps its own read time, never another PR's newer one", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-readat-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = NOW;
  let dropSecond = false;
  const prs = () => new Map([[REF, readyPr()], [REF2, readyPr({ ref: REF2, number: 8, headRef: "spencer/other" })]]);
  const deps = {
    readLocalGit: async (cwd) => ({ head: HEAD, branch: cwd.endsWith("t2") ? "spencer/other" : "spencer/fix", upstream: "x", ahead: 0, remote: "acme/app" }),
    fetchPrStates: async (refs, _config, { unread }) => {
      const all = prs();
      if (dropSecond) { unread.add(REF2); all.delete(REF2); }
      return new Map(refs.filter((ref) => all.has(ref)).map((ref) => [ref, all.get(ref)]));
    }
  };
  const first = fixture(t, { threads: twoThreads(), read: prs, clock: () => now, deps, dataDir: dir });
  await first.supervisor.tick();
  first.supervisor.stop();
  // Restarted; ten minutes later GitHub answers for #7 but not #8.
  now += 10 * MIN;
  dropSecond = true;
  const second = fixture(t, { threads: twoThreads(), read: prs, clock: () => now, deps, dataDir: dir });
  await second.supervisor.tick();
  const unread = second.supervisor.getState().cards.find((card) => card.prRef === REF2);
  assert.equal(unread.readyLive, false);
  assert.equal(unread.evidence.asOf, new Date(NOW).toISOString(), "its own 12:00 read");
  assert.match(unread.kindLabel, /12:00 UTC/);
});

test("a PR description or title change re-reviews; a bare updatedAt bump (a comment, a label) does not", () => {
  const thread = makeThread();
  const question = { id: "fq_r", title: "Roll it out?", options: ["yes", "no"], threadKey: thread.key, prRef: REF };
  const fp = (pr) => reviewFingerprint(question, { threads: new Map([[thread.key, thread]]), prs: new Map([[REF, pr]]) });
  const base = readyPr({ bodySummary: "Roll out to staging." });
  assert.equal(fp({ ...base, updatedAt: new Date(NOW).toISOString() }), fp(base), "a comment or label moves only updatedAt");
  assert.notEqual(fp({ ...base, bodySummary: "Roll out to production." }), fp(base), "the description changed the rollout");
  assert.notEqual(fp({ ...base, title: "Fix (prod)" }), fp(base));
});
