import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CHARTER_HEADER_MAX_CHARS,
  HandoffWatchStore,
  MAX_WATCHES,
  WATCH_RETENTION_MS,
  buildStrategicIterationPrompt,
  detectNonOwnerBlockerStall,
  detectPassiveMetricReport,
  evaluateHandoffWatch,
  formatCharterHeaderForWorker
} from "../src/fleet/handoff-watch.js";
import {
  CONTINUOUS_ITERATION_RE,
  deriveGoalContract,
  evaluateGoalCompletion,
  hasOutstandingGoalScope
} from "../src/fleet/goal-contract.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { INLINE_TEXT_MAX } from "../src/fleet/handoff-blobs.js";

function makeTempDir(prefix = "openagi-handoff-watch-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SEO_CHARTER = {
  mode: "continuous_iteration",
  objective: "Rank #1 for high-intent comparison keywords including Dovetail and Looppanel",
  strategy: "Publish comparison pages, tighten schema/meta, internal link hubs, measure weekly SERP deltas",
  metrics: ["SERP rank", "organic clicks", "demo signups"],
  safeAutonomy: ["Audit SERPs", "draft pages", "open PRs", "update metadata/schema on branches"],
  approvalGates: ["Publishing to prod blog/CMS", "merging PRs", "increasing paid spend"]
};

test("a Paseo transport path does not enroll unrelated products in the SEO charter", () => {
  const sup = new FleetSupervisor({ dataDir: makeTempDir() });
  sup.upsertProject({ name: "AI-SEO", matchers: ["SEO"], charter: SEO_CHARTER });
  const key = "paseo:local.apple";
  const thread = { key, cwd: "/home/dev/paseo/TileNews", title: "Apple review" };
  assert.equal(sup.resolveProjectForThread(key, thread), null);
  assert.equal(sup.resolveProjectForThread(key, { ...thread, title: "SEO: landing pages" }).name, "AI-SEO");
});

test("a Recorder queue never delivers a stale SEO charter or loses the original assignment", async t => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sent = [];
  const create = () => new FleetSupervisor({ dataDir, deps: {
    executor: { deliver: async ({ message }) => { sent.push(message); return { status: "sent" }; } }
  } });
  const sup = create();
  sup.upsertProject({ name: "BuildBetter", matchers: ["BuildBetter"], goal: "Product" });
  sup.upsertProject({ name: "AI-SEO", matchers: ["SEO"], charter: SEO_CHARTER });
  sup.upsertProject({ name: "BB Recorder", matchers: ["bb-recorder", "Recorder"], goal: "Recorder QA" });
  const key = "paseo:local.recorder";
  const thread = { key, kind: "paseo", repo: "buildbetter-app/bb-recorder", title: "Coordinate the release", agentStatus: "idle" };
  const byKey = new Map([[key, thread]]);
  assert.equal(sup.resolveProjectForThread(key, thread)?.name, "BB Recorder");
  const original = "[Project Charter: AI-SEO]\nGoal: Draft articles\n\nVerify the signed Mac beta.";
  sup.store.enqueueOwnerMessage({ threadKey: key, message: original });
  const [outcome] = await sup.drainQueuedOwnerMessages({ byKey });
  assert.equal(outcome.status, "project-review-required");
  const restored = create();
  await restored.drainQueuedOwnerMessages({ byKey });
  const [entry] = restored.store.queuedOwnerMessages();
  assert.equal(entry.message, original);
  assert.equal(entry.projectReviewRequired, true);
  assert.equal(entry.attempts, 0);
  assert.deepEqual(sent, []);
});

test("handoff waits through capacity errors and planned checks, then accepts an actual result", () => {
  const start = Date.parse("2026-12-12T12:00:00Z");
  const watch = { status: "awaiting_reply", threadKey: "coding:t", sentAt: new Date(start).toISOString() };
  const decide = (text, minutes, status = "idle") => evaluateHandoffWatch({
    watch, thread: { agentStatus: status, lastAgentText: text, lastAgentAt: new Date(start + 5000).toISOString() },
    now: start + minutes * 60_000
  }).action;
  for (const failure of ["[System Error] Codex app-server exited with signal SIGTERM",
    "unexpected status 503 Service Unavailable: auth_not_found", "⚠ Individual quota reached"]) {
    assert.equal(decide(failure, 30), "wait");
  }
  const promise = "I’ll check the live App Store Connect draft and look for a smoke-test result.";
  assert.equal(decide(promise, 3), "wait");
  assert.equal(decide(promise, 30), "stall_nudge");
  assert.equal(decide(promise, 30, "running"), "wait");
  assert.equal(decide(promise, 60, "running"), "stall_nudge");
  assert.equal(decide("Verified build 10. The earlier [System Error] is resolved.", 35), "report_outcome");
});

test("a live native permission callback prevents stall delivery until resolved", async () => {
  const start = Date.parse("2026-12-12T12:00:00Z");
  const pending = [{ chatId: "chat_one" }];
  const sup = new FleetSupervisor({
    dataDir: makeTempDir(),
    runtime: { codingDirectRunner: { approvalStore: { liveCodexCommands: () => pending } } },
    deps: { now: () => start + 60 * 60_000 }
  });
  const threadKey = "coding:chat_one";
  sup.handoffWatches.register({ threadKey, ownerGoal: "Check the release", now: start });
  sup.lastThreads.set(threadKey, { key: threadKey, kind: "coding", agentStatus: "running" });
  let sends = 0;
  sup.sendOwnerMessage = async () => { sends++; return { delivery: { status: "queued" } }; };
  await sup.reconcileHandoffWatches();
  assert.equal(sends, 0);
  assert.equal(sup.handoffWatches.listActive().length, 1);
  pending.pop();
  await sup.reconcileHandoffWatches();
  assert.equal(sends, 1);
});

const BB_RECORDER_CHARTER = {
  mode: "milestone_ship",
  objective: "Ship BB Recorder iOS build through TestFlight and App Store submission",
  strategy: "Automate signing, archive, simulator/device verification, and App Store Connect upload",
  metrics: ["Green build", "valid TestFlight upload", "App Store review submission"],
  safeAutonomy: ["Fix build scripts", "Xcode configs", "tests", "retries", "alternate device/simulator paths"],
  approvalGates: ["Apple ID 2FA login", "App Store public submission", "prod merge"]
};

test("detectPassiveMetricReport triggers on passive flat-metrics reports and skips artifacts or Red Line asks", () => {
  const passive1 = detectPassiveMetricReport(
    "Checked Search Console today — we're not ranking any better for Dovetail this week. Audit complete.",
    SEO_CHARTER
  );
  assert.equal(passive1.matched, true);
  assert.ok(passive1.reason);

  const passive2 = detectPassiveMetricReport(
    "Weekly SEO review: rankings unchanged and metrics are flat across all target keywords. No improvement since last Tuesday.",
    SEO_CHARTER
  );
  assert.equal(passive2.matched, true);

  // Does NOT trigger when charter mode is milestone_ship
  const wrongMode = detectPassiveMetricReport(
    "Audit complete. Rankings unchanged and no improvement.",
    BB_RECORDER_CHARTER
  );
  assert.equal(wrongMode.matched, false);

  // Does NOT trigger when the agent shipped a PR / draft / variant
  const openedPr = detectPassiveMetricReport(
    "Rankings are unchanged for Dovetail, so I rewrote the H1/comparison table and opened PR #385 with the updated landing page draft.",
    SEO_CHARTER
  );
  assert.equal(openedPr.matched, false);

  const createdVariant = detectPassiveMetricReport(
    "CTR was flat performance this week, so I created 3 new ad variants in the staging sheet ready for experiment launch.",
    SEO_CHARTER
  );
  assert.equal(createdVariant.matched, false);

  // Does NOT trigger when asking Spencer a concrete Red Line approval (spend/publish/merge)
  const spendAsk = detectPassiveMetricReport(
    "Performance is flat on current spend. Should I increase ad spend from $50/day to $100/day on the top campaign?",
    SEO_CHARTER
  );
  assert.equal(spendAsk.matched, false);

  const publishAsk = detectPassiveMetricReport(
    "Rankings unchanged on the old post. The rewrite is ready — approve to publish to the live CMS blog?",
    SEO_CHARTER
  );
  assert.equal(publishAsk.matched, false);

  const mergeAsk = detectPassiveMetricReport(
    "Audit complete, ready to merge into main?",
    SEO_CHARTER
  );
  assert.equal(mergeAsk.matched, false);
});

test("detectNonOwnerBlockerStall triggers on engineering/tooling blockers and skips Hard Red Lines", () => {
  const blocker1 = detectNonOwnerBlockerStall(
    "Stopped working on BB Recorder because there was a build/test blocker in xcodebuild.",
    BB_RECORDER_CHARTER
  );
  assert.equal(blocker1.matched, true);
  assert.ok(blocker1.reason);

  const blocker2 = detectNonOwnerBlockerStall(
    "Hit a tool snag: couldn't discover device for UI tests and the signing script failed with exit code 1.",
    BB_RECORDER_CHARTER
  );
  assert.equal(blocker2.matched, true);

  const blocker3 = detectNonOwnerBlockerStall(
    "Blocked on CI and environment issue — unit tests failed on runner.",
    BB_RECORDER_CHARTER
  );
  assert.equal(blocker3.matched, true);

  // Does NOT trigger on wrong charter mode
  const wrongMode = detectNonOwnerBlockerStall(
    "There was a build/test blocker in CI.",
    SEO_CHARTER
  );
  assert.equal(wrongMode.matched, false);

  // Does NOT trigger on Hard Red Line owner gates: Apple 2FA login, prod merge gate, spend/billing, credentials
  const apple2fa = detectNonOwnerBlockerStall(
    "There was a blocker: App Store Connect prompted for Apple 2FA login verification code.",
    BB_RECORDER_CHARTER
  );
  assert.equal(apple2fa.matched, false);

  const prodMergeGate = detectNonOwnerBlockerStall(
    "All checks pass. Blocked on prod merge gate — ready to merge PR #412 into main?",
    BB_RECORDER_CHARTER
  );
  assert.equal(prodMergeGate.matched, false);

  const missingCreds = detectNonOwnerBlockerStall(
    "Build failed due to missing API key / .p12 certificate needed from Spencer.",
    BB_RECORDER_CHARTER
  );
  assert.equal(missingCreds.matched, false);

  // Does NOT trigger when the agent already fixed the snag cleanly
  const resolved = detectNonOwnerBlockerStall(
    "Initially xcodebuild failed, then I fixed the build failure and all 42 tests pass cleanly.",
    BB_RECORDER_CHARTER
  );
  assert.equal(resolved.matched, false);
});

test("formatCharterHeaderForWorker and buildStrategicIterationPrompt stay grounded and bounded", () => {
  assert.equal(formatCharterHeaderForWorker(null), "");
  assert.equal(formatCharterHeaderForWorker({ name: "Empty" }), "");

  const goalOnly = formatCharterHeaderForWorker({ name: "Loopit", goal: "Ship v2 onboarding" });
  assert.match(goalOnly, /^\[Project Charter: Loopit\]/);
  assert.match(goalOnly, /Goal: Ship v2 onboarding/);

  const header = formatCharterHeaderForWorker({
    name: "SEO Growth",
    charter: SEO_CHARTER
  });
  assert.match(header, /^\[Project Charter: SEO Growth \(continuous_iteration\)\]/);
  assert.match(header, /Goal:/);
  assert.match(header, /Strategy:/);
  assert.match(header, /Metrics:/);
  assert.match(header, /Safe autonomy:/);
  assert.match(header, /Approval gates:/);
  assert.ok(header.length <= CHARTER_HEADER_MAX_CHARS, `header length ${header.length} exceeded ${CHARTER_HEADER_MAX_CHARS}`);

  const iterPrompt = buildStrategicIterationPrompt({
    projectName: "SEO Growth",
    charter: SEO_CHARTER,
    ownerGoal: "Improve Dovetail keyword rankings",
    reason: "Passive flat-metrics report",
    kind: "continuous_iteration"
  });
  assert.match(iterPrompt, /^\[OpenAGI supervisor\]/);
  assert.match(iterPrompt, /\(1\) Tested, \(2\) Shipped, \(3\) Metric delta \(up\/down\), \(4\) Next iteration or exact decision for the owner/);
  assert.match(iterPrompt, /Approval gates/i);

  const blockerPrompt = buildStrategicIterationPrompt({
    projectName: "BB Recorder",
    charter: BB_RECORDER_CHARTER,
    ownerGoal: "Ship TestFlight build",
    reason: "Stopped on non-owner build blocker",
    kind: "exhaust_workarounds"
  });
  assert.match(blockerPrompt, /^\[OpenAGI supervisor\]/);
  assert.match(blockerPrompt, /NOT an owner-only Red Line/i);
  assert.match(blockerPrompt, /5-part decision brief/i);
});

test("HandoffWatchStore + evaluateHandoffWatch lifecycle: SEO passive report -> capped push_iteration -> PR scorecard report_outcome -> no duplicate spam", () => {
  const dir = makeTempDir();
  let nowMs = Date.parse("2026-12-10T10:00:00Z");
  const store = new HandoffWatchStore({ dir, now: () => nowMs });
  const project = { name: "SEO Growth", charter: SEO_CHARTER };

  // 1. Register on owner send (and verify dedupe per threadKey)
  const w1 = store.register({
    threadKey: "paseo:local.seo-1",
    projectName: "SEO Growth",
    charterMode: "continuous_iteration",
    ownerGoal: "Run self-improving SEO loop to rank #1 for Dovetail",
    baselineLastAgentAt: "2026-12-10T09:50:00Z",
    maxIterationPushes: 2,
    now: nowMs
  });
  assert.equal(store.listActive().length, 1);

  const w1Updated = store.register({
    threadKey: "paseo:local.seo-1",
    projectName: "SEO Growth",
    charterMode: "continuous_iteration",
    ownerGoal: "Run self-improving SEO loop to rank #1 for Dovetail",
    baselineLastAgentAt: "2026-12-10T09:50:00Z",
    maxIterationPushes: 2,
    now: nowMs
  });
  assert.equal(w1Updated.id, w1.id);
  assert.equal(store.listActive().length, 1);

  // Worker still running -> wait
  nowMs += 5 * 60_000;
  const waitDecision = evaluateHandoffWatch({
    watch: store.get(w1.id),
    thread: { key: "paseo:local.seo-1", agentStatus: "running", lastAgentAt: "2026-12-10T09:50:00Z" },
    project,
    now: nowMs
  });
  assert.equal(waitDecision.action, "wait");

  // 2. Passive flat-metrics reply #1 -> push_iteration (1/2)
  nowMs += 5 * 60_000;
  const passiveReply1 = "Audit complete — we're not ranking any better for Dovetail this week. Rankings unchanged.";
  const push1 = evaluateHandoffWatch({
    watch: store.get(w1.id),
    thread: {
      key: "paseo:local.seo-1",
      title: "SEO Growth",
      agentStatus: "idle",
      lastAgentAt: new Date(nowMs).toISOString(),
      lastAgentText: passiveReply1
    },
    project,
    now: nowMs
  });
  assert.equal(push1.action, "push_iteration");
  assert.equal(push1.kind, "continuous_iteration");
  assert.match(push1.prompt, /^\[OpenAGI supervisor\]/);

  store.update(w1.id, {
    status: "iterating",
    iterationPushes: 1,
    lastPushAt: new Date(nowMs).toISOString(),
    baselineLastAgentAt: new Date(nowMs).toISOString()
  }, nowMs);

  // 3. Passive flat-metrics reply #2 -> push_iteration (2/2)
  nowMs += 10 * 60_000;
  const passiveReply2 = "Checked GSC metrics again: flat performance and no improvement on Dovetail.";
  const push2 = evaluateHandoffWatch({
    watch: store.get(w1.id),
    thread: {
      key: "paseo:local.seo-1",
      title: "SEO Growth",
      agentStatus: "idle",
      lastAgentAt: new Date(nowMs).toISOString(),
      lastAgentText: passiveReply2
    },
    project,
    now: nowMs
  });
  assert.equal(push2.action, "push_iteration");
  assert.equal(push2.kind, "continuous_iteration");

  store.update(w1.id, {
    status: "iterating",
    iterationPushes: 2,
    lastPushAt: new Date(nowMs).toISOString(),
    baselineLastAgentAt: new Date(nowMs).toISOString()
  }, nowMs);

  // Verify cap at maxIterationPushes = 2: a 3rd passive reply reports outcome instead of pushing infinitely
  nowMs += 10 * 60_000;
  const capped = evaluateHandoffWatch({
    watch: store.get(w1.id),
    thread: {
      key: "paseo:local.seo-1",
      title: "SEO Growth",
      agentStatus: "idle",
      lastAgentAt: new Date(nowMs).toISOString(),
      lastAgentText: "Still no improvement on Dovetail."
    },
    project,
    now: nowMs
  });
  assert.equal(capped.action, "report_outcome");

  // 4. Real PR/scorecard reply -> report_outcome -> markReported -> no longer active
  const scorecardReply = "Opened PR #385 with a Dovetail vs Buildbot comparison page rewrite and FAQ schema. (1) Tested: schema + build green. (2) Shipped: PR #385. (3) Metric delta: baseline #14 -> monitoring. (4) Next: ready for Spencer to merge PR #385.";
  const outcome = evaluateHandoffWatch({
    watch: store.get(w1.id),
    thread: {
      key: "paseo:local.seo-1",
      title: "SEO Growth",
      agentStatus: "idle",
      lastAgentAt: new Date(nowMs).toISOString(),
      lastAgentText: scorecardReply
    },
    project,
    now: nowMs
  });
  assert.equal(outcome.action, "report_outcome");
  assert.match(outcome.message, /PR #385/);
  assert.ok(outcome.summary);

  store.markReported(w1.id, outcome.summary, nowMs);
  assert.equal(store.listActive().length, 0);

  // Reload from disk to confirm atomic persistence & no duplicate spam
  const reloaded = new HandoffWatchStore({ dir, now: () => nowMs });
  assert.equal(reloaded.listActive().length, 0);
  assert.equal(reloaded.get(w1.id)?.status, "reported");
  assert.equal(evaluateHandoffWatch({ watch: reloaded.get(w1.id), thread: null, project, now: nowMs }).action, "wait");
});

test("evaluateHandoffWatch silent worker: 25m triggers stall_nudge; 50m triggers report_stalled", () => {
  const dir = makeTempDir();
  let nowMs = Date.parse("2026-12-10T10:00:00Z");
  const store = new HandoffWatchStore({ dir, now: () => nowMs });

  const w = store.register({
    threadKey: "paseo:local.silent-1",
    projectName: "Brex",
    charterMode: "milestone_ship",
    ownerGoal: "Finish Brex webhook retry fix and open PR",
    baselineLastAgentAt: "2026-12-10T09:55:00Z",
    now: nowMs
  });

  const silentThread = {
    key: "paseo:local.silent-1",
    title: "Brex webhook fix",
    agentStatus: "idle",
    lastAgentAt: "2026-12-10T09:55:00Z",
    lastAgentText: "Previous turn output"
  };

  // At 15m -> wait
  assert.equal(
    evaluateHandoffWatch({ watch: store.get(w.id), thread: silentThread, project: null, now: nowMs + 15 * 60_000 }).action,
    "wait"
  );

  // At 25m -> stall_nudge
  const nudgeTime = nowMs + 25 * 60_000;
  const nudge = evaluateHandoffWatch({ watch: store.get(w.id), thread: silentThread, project: null, now: nudgeTime });
  assert.equal(nudge.action, "stall_nudge");
  assert.match(nudge.prompt, /^\[OpenAGI supervisor\]/);
  store.update(w.id, { stallNudges: 1, lastNudgeAt: new Date(nudgeTime).toISOString() }, nudgeTime);

  // At 35m (10m after nudge) -> still wait
  assert.equal(
    evaluateHandoffWatch({ watch: store.get(w.id), thread: silentThread, project: null, now: nowMs + 35 * 60_000 }).action,
    "wait"
  );

  // At 50m -> report_stalled
  const stalled = evaluateHandoffWatch({ watch: store.get(w.id), thread: silentThread, project: null, now: nowMs + 50 * 60_000 });
  assert.equal(stalled.action, "report_stalled");
  assert.match(stalled.message, /stalled/i);
  assert.match(stalled.message, /Brex/);
});

test("evaluateHandoffWatch BB Recorder: non-owner blocker triggers exhaust_workarounds; Apple 2FA triggers report_outcome", () => {
  const dir = makeTempDir();
  let nowMs = Date.parse("2026-12-10T12:00:00Z");
  const store = new HandoffWatchStore({ dir, now: () => nowMs });
  const project = { name: "BB Recorder", charter: BB_RECORDER_CHARTER };

  const w = store.register({
    threadKey: "paseo:local.bb-rec",
    projectName: "BB Recorder",
    charterMode: "milestone_ship",
    ownerGoal: "Archive and upload BB Recorder build to TestFlight",
    baselineLastAgentAt: "2026-12-10T11:50:00Z",
    now: nowMs
  });

  // Non-owner engineering blocker -> push_iteration (exhaust_workarounds)
  nowMs += 5 * 60_000;
  const blockerDecision = evaluateHandoffWatch({
    watch: store.get(w.id),
    thread: {
      key: "paseo:local.bb-rec",
      title: "BB Recorder TestFlight",
      agentStatus: "idle",
      lastAgentAt: new Date(nowMs).toISOString(),
      lastAgentText: "There was a build/test blocker: xcodebuild failed and couldn't discover device."
    },
    project,
    now: nowMs
  });
  assert.equal(blockerDecision.action, "push_iteration");
  assert.equal(blockerDecision.kind, "exhaust_workarounds");
  assert.match(blockerDecision.prompt, /exhaust every safe engineering workaround/i);

  store.update(w.id, {
    status: "iterating",
    iterationPushes: 1,
    lastPushAt: new Date(nowMs).toISOString(),
    baselineLastAgentAt: new Date(nowMs).toISOString()
  }, nowMs);

  // Worker exhausts workarounds and hits real Apple 2FA owner gate -> report_outcome
  nowMs += 10 * 60_000;
  const ownerGateDecision = evaluateHandoffWatch({
    watch: store.get(w.id),
    thread: {
      key: "paseo:local.bb-rec",
      title: "BB Recorder TestFlight",
      agentStatus: "idle",
      lastAgentAt: new Date(nowMs).toISOString(),
      lastAgentText: "Fixed simulator build and archive succeeded locally. Blocked on App Store Connect Apple 2FA login prompt — needs Spencer to enter the 2FA code."
    },
    project,
    now: nowMs
  });
  assert.equal(ownerGateDecision.action, "report_outcome");
  assert.match(ownerGateDecision.message, /needs your decision/i);
  assert.match(ownerGateDecision.message, /2FA/);
});

test("HandoffWatchStore bounds to 120 items and prunes inactive watches older than 7 days", () => {
  const dir = makeTempDir();
  const baseMs = Date.parse("2026-12-01T00:00:00Z");
  let nowMs = baseMs;
  const store = new HandoffWatchStore({ dir, now: () => nowMs });

  const oldWatch = store.register({ threadKey: "t:old", ownerGoal: "old goal", now: baseMs });
  store.markReported(oldWatch.id, "done", baseMs);

  nowMs = baseMs + WATCH_RETENTION_MS + 60_000;
  for (let i = 0; i < MAX_WATCHES + 15; i += 1) {
    const w = store.register({ threadKey: `t:${i}`, ownerGoal: `goal ${i}`, now: nowMs + i });
    store.markClosed(w.id, "done", nowMs + i);
  }
  assert.equal(store.get(oldWatch.id), null, "inactive watch older than 7 days should be pruned");
  assert.ok(store.list().length <= MAX_WATCHES, `store should cap at ${MAX_WATCHES} watches`);
});

test("goal-contract.js detects continuous_iteration workflow and refuses completion on passive flat-metrics report", () => {
  assert.equal(CONTINUOUS_ITERATION_RE.test("Build a self-improving SEO loop to rank #1 for Dovetail"), true);
  assert.equal(CONTINUOUS_ITERATION_RE.test("Run ad variants experiment loop to promote/demote winners"), true);

  const thread = {
    key: "paseo:local.seo-loop",
    title: "SEO Improvement Loop",
    agentStatus: "idle",
    lastUserText: "Run a self-improving SEO improvement loop to rank #1 for Dovetail",
    lastUserAt: "2026-12-10T10:00:00Z",
    lastAgentText: "Audit complete. We're not ranking any better for Dovetail and rankings are unchanged. Nothing else to do.",
    lastAgentAt: "2026-12-10T10:15:00Z"
  };

  const contract = deriveGoalContract(thread, { now: Date.parse("2026-12-10T10:16:00Z") });
  assert.equal(contract.workflowKind, "continuous_iteration");
  assert.deepEqual(contract.stages, ["audit_baseline", "execute_iteration", "report_scorecard"]);

  assert.equal(hasOutstandingGoalScope(contract, thread), true);

  const verdict = evaluateGoalCompletion(contract, thread, { now: Date.parse("2026-12-10T10:16:00Z") });
  assert.equal(verdict.goalIncomplete, true);
  assert.equal(verdict.verdict, "continue_goal");
  assert.equal(verdict.nextStage, "execute_iteration");
  assert.match(verdict.continuationMessage, /scorecard/i);

  // Once the agent ships an actual iteration artifact (PR #385 + scorecard), goal is no longer blocked as passive
  const shippedThread = {
    ...thread,
    lastAgentText: "Opened PR #385 with updated Dovetail comparison draft and FAQ schema. All requirements are complete.",
    lastAgentAt: "2026-12-10T10:40:00Z"
  };
  const shippedContract = deriveGoalContract(shippedThread, {
    existingContract: contract,
    now: Date.parse("2026-12-10T10:41:00Z")
  });
  const shippedVerdict = evaluateGoalCompletion(shippedContract, shippedThread, { now: Date.parse("2026-12-10T10:41:00Z") });
  assert.notEqual(shippedVerdict.goalIncomplete, true);
  assert.equal(shippedVerdict.verdict, "verified_done");
});

test("FleetSupervisor sendOwnerMessage injects charter header, registers watch, and reconcileHandoffWatches closes the loop", async () => {
  const dataDir = makeTempDir("openagi-sup-handoff-");
  let nowMs = Date.parse("2026-12-10T15:00:00Z");

  const delivered = [];
  const postedUpdates = [];
  const supervisor = new FleetSupervisor({
    dataDir,
    deps: {
      now: () => nowMs
    }
  });

  // Seed a project with a charter via FleetSupervisor.upsertProject -> store.upsertProject
  const { project: savedProject } = supervisor.upsertProject({
    name: "SEO Growth",
    goal: SEO_CHARTER.objective,
    matchers: ["seo-growth", "dovetail"],
    charter: SEO_CHARTER
  });
  assert.equal(savedProject.charter?.mode, "continuous_iteration");
  assert.deepEqual(savedProject.charter?.metrics, SEO_CHARTER.metrics);

  const threadKey = "paseo:local.seo-worker";
  supervisor.lastThreads.set(threadKey, {
    key: threadKey,
    title: "SEO Growth Dovetail Worker",
    project: "SEO Growth",
    agentStatus: "idle",
    lastAgentAt: "2026-12-10T14:50:00Z",
    lastAgentText: "Ready for next instruction."
  });

  // Stub transport + supervisor chat update
  supervisor._deliverOwnerMessage = async (k, text) => {
    delivered.push({ threadKey: k, text });
    return { delivery: { status: "sent", route: "test-stub" } };
  };
  supervisor.postSupervisorChatUpdate = async (content, opts) => {
    postedUpdates.push({ content, opts });
    return { posted: true };
  };

  // 1. Send substantive owner directive -> injects [Project Charter: ...] header & registers watch
  const res = await supervisor.sendOwnerMessage(threadKey, "Audit Dovetail rankings and push the next SEO improvement PR.");
  assert.equal(res.delivery.status, "sent");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /^\[Project Charter: SEO Growth \(continuous_iteration\)\]/);
  assert.match(delivered[0].text, /Audit Dovetail rankings and push the next SEO improvement PR\./);
  assert.equal(supervisor.handoffWatches.listActive().length, 1);

  // Oversized message near INLINE_TEXT_MAX should NOT have header prepended
  const hugeMsg = "x".repeat(INLINE_TEXT_MAX - 20);
  await supervisor.sendOwnerMessage(threadKey, hugeMsg, { skipHandoffWatch: true });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].text.includes("[Project Charter:"), false);

  // 2. Worker replies passively -> reconcileHandoffWatches sends push_iteration without creating recursive watches
  nowMs += 10 * 60_000;
  const passiveRow = {
    key: threadKey,
    title: "SEO Growth Dovetail Worker",
    project: "SEO Growth",
    agentStatus: "idle",
    lastAgentAt: new Date(nowMs).toISOString(),
    lastAgentText: "Audit complete. We're not ranking any better for Dovetail and rankings are unchanged."
  };
  supervisor.lastThreads.set(threadKey, passiveRow);

  const out1 = await supervisor.reconcileHandoffWatches(new Map([[threadKey, passiveRow]]));
  assert.equal(out1.length, 1);
  assert.equal(out1[0].action, "push_iteration");
  assert.equal(out1[0].kind, "continuous_iteration");
  assert.equal(delivered.length, 3);
  assert.match(delivered[2].text, /^\[OpenAGI supervisor\]/);
  assert.equal(delivered[2].text.includes("[Project Charter:"), false);
  assert.equal(supervisor.handoffWatches.listActive().length, 1);
  assert.equal(supervisor.handoffWatches.listActive()[0].iterationPushes, 1);

  // 3. Worker replies with PR #385 + scorecard -> reconcileHandoffWatches posts outcome to Spencer & marks reported
  nowMs += 15 * 60_000;
  const shippedRow = {
    key: threadKey,
    title: "SEO Growth Dovetail Worker",
    project: "SEO Growth",
    agentStatus: "idle",
    lastAgentAt: new Date(nowMs).toISOString(),
    lastAgentText: "Opened PR #385 with updated comparison table & schema. Tested green, ready for review."
  };
  supervisor.lastThreads.set(threadKey, shippedRow);

  const out2 = await supervisor.reconcileHandoffWatches(new Map([[threadKey, shippedRow]]));
  assert.equal(out2.length, 1);
  assert.equal(out2[0].action, "report_outcome");
  assert.equal(postedUpdates.length, 1);
  assert.match(postedUpdates[0].content, /PR #385/);
  assert.equal(postedUpdates[0].opts.metadata.kind, "handoff-watch-result");
  assert.equal(postedUpdates[0].opts.metadata.threadKey, threadKey);
  assert.equal(postedUpdates[0].opts.metadata.project, "SEO Growth");
  assert.equal(supervisor.handoffWatches.listActive().length, 0);

  // Re-running reconcileHandoffWatches produces zero duplicate updates
  const out3 = await supervisor.reconcileHandoffWatches(new Map([[threadKey, shippedRow]]));
  assert.equal(out3.length, 0);
  assert.equal(postedUpdates.length, 1);
});
