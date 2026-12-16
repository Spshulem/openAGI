import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AbiRuntime } from "../src/abi-runtime.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { FileBackedCronScheduler } from "../src/file-backed-cron-scheduler.js";
import { OutreachStore } from "../src/outreach-store.js";
import { writeJsonAtomic } from "../src/file-utils.js";
import { accountabilityPath, collectAccountability, readAccountabilityReport } from "../src/fleet/accountability.js";
import { runWatchdog } from "../src/fleet/accountability-runner.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const now = new Date(2026, 11, 12, 21, 0).getTime();
const at = (when) => new Date(when).toISOString();
const age = (offset) => at(now - offset);
const write = (root, name, obj) => writeJsonAtomic(path.join(root, name), obj);
const read = (root, name) => JSON.parse(fs.readFileSync(path.join(root, name)));
const snapshot = (when = now, threads = [], extra = {}) => ({ at: at(when), threads, counts: {}, ...extra });

test("unanswered local recovery remains on the watchdog without recording approval or leaking the message", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-internal-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const item = { id: "fq1", threadKey: "coding:chat1", status: "open", kind: "stuck", createdAt: age(3 * HOUR),
    body: "Private recovery detail", dedupeKey: "stuck:coding:chat1:unblock-snag:none",
    meta: { blockerKind: "env-or-tool-snag", ownerBlocker: "true" }, options: ["keep going", "stop"] };
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(), questions:
    [item, { ...item, id: "fq2", status: "dismissed" }, { ...item, id: "fq3", createdAt: age(MIN) }] });
  const { report } = collectAccountability(dir, { scope: "fleet", now });
  assert.equal(report.followUps.stalledInternalChecks.count, 1);
  assert.ok(report.findings.includes("stalledInternalChecks"));
  assert.doesNotMatch(JSON.stringify(report), /Private recovery detail/);
  assert.deepEqual(read(dir, "fleet/state.json").questions[0], item);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-accountability-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a fresh observer cannot certify coverage after losing its request ledger and watches", t => {
  const dir = fixture(t);
  write(dir, "fleet-watchdog/supervisor.json", { version: 1, startedAt: age(HOUR), observedAt: age(MIN) });
  const rows = ["held", "stopped", "muted", "watch", "owned", "merged", "provider", "idle"].map(name => ({
    key: "codex:" + name, state: name === "provider" ? "infra-blocked" : name === "idle" ? "idle-no-pr" : "stopped",
    title: "private title", pr: name === "merged" ? { state: "MERGED" } : null
  }));
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now, rows, { mode: "observe" }),
    muted: { "codex:muted": at(now + HOUR) }, followThroughWatches: [{ threadKey: "codex:watch", status: "watching" }] });
  write(dir, "fleet/active-work.json", { items: [
    { owner: { threadKey: "codex:owned" }, state: "blocked", nextCheckAt: at(now + HOUR) }
  ], rechecks: [] });
  write(dir, "fleet/goal-contracts.json", { contracts: { "codex:stopped": { ownerStoppedContinuation: true } } });
  write(dir, "fleet/owner-directives.json", { rows: [
    { kind: "quiet", at: now, source: "receipt", scope: { type: "thread", key: "codex:held" } }
  ] });
  const { report, recovery } = collectAccountability(dir, { now });
  assert.equal(report.scan.snapshot.status, "fresh");
  assert.equal(report.status, "attention");
  assert.equal(recovery, null);
  assert.deepEqual(report.coverage, { mode: "observe", stopped: 3, infrastructure: 1, withoutFollowUp: 2,
    mergedWithoutFollowUp: 1, projectsWithGoals: 0, capturedRequests: 0 });
  assert.ok(report.findings.includes("interruptedWithoutFollowUp"));
  assert.ok(report.findings.includes("noOwnerRequestsObserved"));
  assert.ok(!collectAccountability(dir, { now, scope: "fleet" }).report.findings.includes("noOwnerRequestsObserved"));
  assert.doesNotMatch(JSON.stringify(report), /private title|codex:held|codex:merged/);
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot() });
  assert.equal(collectAccountability(dir, { now }).report.status, "healthy");
});

test("missed work checks are visible even with a fresh scan, no one-shot rechecks and a running owner", t => {
  const dir = fixture(t);
  const base = { state: "active", nextCheckAt: age(HOUR), lastEvaluatedAt: age(3 * HOUR),
    owner: { threadKey: "coding:owner" }, goal: "private goal", cadence: { staleAfterHours: 2 } };
  const items = [base, { ...base, state: "blocked" }, { ...base, state: "paused" }, { ...base, state: "done" },
    { ...base, state: "snoozed" }, { ...base, archivedAt: age(HOUR) }, { ...base, outcomeVerified: true },
    { ...base, nextCheckAt: age(MIN) }, { ...base, nextCheckAt: "invalid" },
    { ...base, nextCheckExplicit: true, lastEvaluatedAt: age(HOUR) }].map((row, i) => ({ ...row, id: "work_" + i }));
  write(dir, "fleet/active-work.json", { items, rechecks: [] });
  const owner = { key: "coding:owner", agentStatus: "running", lastActivityAt: age(6 * HOUR) };
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now, [owner]) });
  const { report } = collectAccountability(dir, { scope: "fleet", now });
  assert.equal(report.followUps.overdueRechecks.count, 0);
  assert.ok(report.findings.includes("overdueWorkChecks"));
  assert.deepEqual(report.followUps.overdueWorkChecks.sample.map(row => row.id), ["work_0", "work_1"]);
  assert.deepEqual(report.followUps.quietRunningWork.sample.map(row => row.id), ["work_0", "work_7", "work_8", "work_9"]);
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now, [owner], { sourceErrors: { coding: "offline" } }) });
  const offline = collectAccountability(dir, { scope: "fleet", now }).report;
  assert.equal(offline.followUps.quietRunningWork.count, 0);
  assert.equal(offline.followUps.overdueWorkChecks.count, 2);
  assert.doesNotMatch(JSON.stringify(report), /private goal/);
  assert.deepEqual(read(dir, "fleet/active-work.json").items, items);
});

test("independent check reads exact persisted watches, leases and queues without writing any evidence", async (t) => {
  const dir = fixture(t);
  write(dir, "fleet/state.json", {
    version: 1,
    snapshot: snapshot(now - MIN, [
      { key: "coding:chat_settled", agentStatus: "idle", lastAgentAt: age(20 * MIN) },
      { key: "coding:chat_running", agentStatus: "running" },
      { key: "paseo:gone.unknown", agentStatus: "idle" }
    ], { unknownPrefixes: ["paseo:gone."] }),
    followThroughWatches: [
      { id: "ftw_overdue", status: "watching", threadKey: "coding:chat_settled", sentAt: age(40 * MIN), directiveSummary: "private prompt" },
      { id: "ftw_running", status: "watching", threadKey: "coding:chat_running", sentAt: age(4 * HOUR) },
      { id: "ftw_unknown", status: "watching", threadKey: "paseo:gone.unknown", sentAt: age(7 * HOUR) },
      { id: "ftw_done", status: "resolved", threadKey: "coding:chat_settled", sentAt: age(40 * MIN) }
    ],
    queuedOwnerMessages: [
      { id: "qmsg_waiting", createdAt: age(40 * MIN), message: "private message" },
      { id: "qmsg_fresh", createdAt: age(MIN) }
    ]
  });
  write(dir, "fleet/active-work.json", { rechecks: [
    { id: "recheck_due", status: "pending", dueAt: age(30 * MIN) },
    { id: "recheck_due_soon", status: "pending", dueAt: age(MIN) },
    { id: "recheck_done", status: "checked", dueAt: age(HOUR) }
  ] });
  write(dir, "fleet/handoffs.json", { entries: [
    { key: "pa_hold", status: "unconfirmed", updatedAt: age(HOUR), message: "private owner intent" },
    { key: "pa_due", status: "waiting", createdAt: age(HOUR), nextTryAt: age(45 * MIN) },
    { key: "pa_backoff", status: "waiting", createdAt: age(HOUR), nextTryAt: at(now + MIN) }
  ] });
  write(dir, "tasks/snapshot.json", { tasks: [
    { id: "task_expired", status: "in_progress", queue: "agent", sourceMeta: { agentLease: { expiresAt: age(HOUR) } } },
    { id: "task_old", status: "in_progress", queue: "agent", updatedAt: age(8 * 24 * HOUR) },
    { id: "task_new", status: "in_progress", queue: "agent", updatedAt: age(HOUR) },
    { id: "task_live", status: "in_progress", queue: "agent", sourceMeta: { agentLease: { expiresAt: at(now + MIN) } } },
    { id: "task_user", status: "in_progress", queue: "user", sourceMeta: { agentLease: { expiresAt: age(HOUR) } } }
  ] });
  const original = fs.readFileSync(path.join(dir, "fleet", "state.json"));
  const report = await runWatchdog({ dataDir: dir, now, check: true });
  assert.equal(report.scan.snapshot.status, "fresh");
  assert.equal(report.scan.supervisor.status, "pulse_unavailable");
  assert.deepEqual(report.followUps.overdueRechecks.sample.map(({ id }) => id), ["recheck_due"]);
  assert.deepEqual(report.followUps.unsettledWatches.sample.map(({ id }) => id), ["ftw_overdue"]);
  assert.deepEqual(report.followUps.unobservedWatches.sample.map(({ id }) => id), ["ftw_unknown"]);
  assert.deepEqual(report.queues.oldOwnerMessages.sample.map(({ id }) => id), ["qmsg_waiting"]);
  assert.deepEqual(report.queues.stalledHandoffs.sample.map(({ id }) => id), ["pa_due"]);
  assert.deepEqual(report.queues.unconfirmedHandoffs.sample.map(({ id }) => id), ["pa_hold"]);
  assert.deepEqual(report.queues.expiredAgentLeases.sample.map(({ id }) => id), ["task_expired"]);
  assert.deepEqual(report.queues.staleUnleasedTasks.sample.map(({ id }) => id), ["task_old"]);
  assert.doesNotMatch(JSON.stringify(report), /private/);
  assert.deepEqual(fs.readFileSync(path.join(dir, "fleet", "state.json")), original);
  assert.equal(fs.existsSync(accountabilityPath(dir)), false);
});

test("separates stale or failed snapshots from a scan still stuck after saving", async (t) => {
  const dir = fixture(t);
  const pulse = { version: 1, startedAt: age(HOUR), observedAt: age(MIN), runningSince: age(20 * MIN), scanIntervalMs: 5 * MIN };
  write(dir, "fleet-watchdog/supervisor.json", pulse);
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now - MIN, [], { sourceErrors: { paseo: "should not leak" } }) });
  let report = await runWatchdog({ dataDir: dir, scope: "fleet", now, check: true });
  assert.equal(report.scan.supervisor.status, "scan_stalled");
  assert.equal(report.scan.snapshot.status, "degraded");
  assert.deepEqual(report.scan.snapshot.failedSources, ["paseo"]);
  assert.doesNotMatch(JSON.stringify(report), /should not leak/);

  write(dir, "fleet-watchdog/supervisor.json", { ...pulse, runningSince: null, scanFailed: true });
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now - HOUR) });
  report = await runWatchdog({ dataDir: dir, scope: "fleet", now, check: true });
  assert.equal(report.scan.supervisor.status, "scan_failed");
  assert.equal(report.scan.snapshot.status, "stale");

  fs.writeFileSync(path.join(dir, "fleet", "state.json"), "{broken");
  report = await runWatchdog({ dataDir: dir, scope: "fleet", now, check: true });
  assert.equal(report.scan.snapshot.status, "invalid");
  assert.equal(fs.readFileSync(path.join(dir, "fleet", "state.json"), "utf8"), "{broken");
  assert.deepEqual(fs.readdirSync(path.join(dir, "fleet")), ["state.json"]);
});

test("missed scan recovery makes one independent observation across overlapping and later runs", async (t) => {
  const dir = fixture(t);
  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now - HOUR), followThroughWatches: [
    { id: "ftw_x", status: "watching", sentAt: age(2 * HOUR), threadKey: "coding:chat_x" }
  ], queuedOwnerMessages: [{ id: "qmsg_x", createdAt: age(HOUR), message: "original directive" }] });
  write(dir, "coding/chats/chat_x/meta.json", { chatId: "chat_x", updatedAt: age(MIN), title: "hidden title" });
  const original = fs.readFileSync(path.join(dir, "fleet", "state.json"));
  let probes = 0;
  const readPaseo = async () => {
    probes += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return null;
  };
  const opts = { dataDir: dir, scope: "fleet", now, readPaseo };
  const [one, two] = await Promise.all([runWatchdog(opts), runWatchdog(opts)]);
  assert.equal(probes, 1);
  assert.ok([one, two].some((report) => report.recovery?.status === "observed"));
  const later = await runWatchdog({ ...opts, now: now + HOUR });
  assert.equal(probes, 1);
  assert.equal(later.scan.snapshot.status, "stale");
  assert.equal(later.recovery.status, "observed");
  assert.deepEqual(later.recovery.native.watchEvidence, [{ threadKey: "coding:chat_x", activityAt: age(MIN) }]);
  assert.deepEqual(fs.readFileSync(path.join(dir, "fleet", "state.json")), original);
  assert.doesNotMatch(JSON.stringify(later), /original directive|hidden title/);

  write(dir, "fleet/state.json", { version: 1, snapshot: snapshot(now + HOUR) });
  const healthySnapshot = await runWatchdog({ ...opts, now: now + HOUR });
  assert.equal(healthySnapshot.recovery, null);
  assert.equal(healthySnapshot.scan.snapshot.status, "fresh");
});

test("unavailable recovery has a persisted cooldown and exhausts after two attempts", async (t) => {
  const dir = fixture(t);
  let calls = 0;
  const opts = { dataDir: dir, scope: "fleet", readPaseo: async () => { calls += 1; return { status: "unavailable" }; } };
  const first = await runWatchdog({ ...opts, now });
  assert.equal(first.recovery.attempt, 1);
  const cooldown = await runWatchdog({ ...opts, now: now + 10 * MIN });
  assert.equal(cooldown.recovery.attempt, 1);
  const retry = await runWatchdog({ ...opts, now: now + 31 * MIN });
  assert.equal(retry.recovery.attempt, 2);
  const exhausted = await runWatchdog({ ...opts, now: now + 90 * MIN });
  assert.equal(exhausted.recovery.exhausted, true);
  assert.equal(calls, 2);
});

test("daily brief accountability requires exact automatic run and persisted delivery receipts", async (t) => {
  const dir = fixture(t);
  const cronPath = path.join(dir, "cron", "jobs.json");
  const scheduler = new FileBackedCronScheduler({ storePath: cronPath });
  const current = new Date();
  const dateOnClock = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1, 8, 30);
  const due = dateOnClock.toISOString();
  const tick = current;
  const outreach = new OutreachStore({ dir: path.join(dir, "outreach") });
  const context = {
    channels: { deliver: async () => ({ delivered: false, reason: "local-only" }) },
    outreach,
    noticeScheduledRun: AbiRuntime.prototype.noticeScheduledRun
  };
  const jobIds = ["morning", "midday", "evening"].map((slot) => `portfolio-brief-${slot}`);
  for (const [index, jobId] of jobIds.entries()) {
    scheduler.addJob({ id: jobId, task: "prompt", dailyAt: "08:30", createdAt: at(dateOnClock.getTime() - HOUR), nextRunAt: due,
      input: { channel: "local", target: "supervisor" }, enabled: index !== 2 });
  }
  await scheduler.runDue(async (job) => {
    const result = { reply: "Generated brief with private content" };
    if (job.id === jobIds[0]) await AbiRuntime.prototype.deliverScheduledResult.call(context, job, result);
    return result;
  }, tick);
  const manual = scheduler.runJobNow(async () => ({ reply: "manual rerun", delivered: true }), jobIds[1]);
  assert.equal(manual.started, true);
  await manual.promise;
  const saved = read(dir, "cron/jobs.json");
  assert.equal(saved.jobs.find((job) => job.id === jobIds[0]).accountabilityRuns[0].scheduledAt, due);
  assert.equal(saved.jobs.find((job) => job.id === jobIds[1]).lastRunSource, "manual");
  assert.doesNotMatch(JSON.stringify(saved), /Generated brief|manual rerun/);

  const check = collectAccountability(dir, { scope: "hub", now: tick.getTime() }).daily;
  const [morning, midday, evening] = check.briefs.slots;
  assert.match(morning.status, /^delivered(?:_late)?$/);
  assert.equal(morning.surface, "portal_outreach");
  assert.equal(midday.status, "delivery_unverified");
  assert.equal(evening.status, "disabled");
  assert.doesNotMatch(JSON.stringify(check), /Generated brief|manual rerun/);

  fs.rmSync(path.join(dir, "outreach", "snapshot.json"));
  const after = collectAccountability(dir, { scope: "hub", now: tick.getTime() }).daily;
  assert.equal(after.briefs.slots[0].status, "delivery_unverified");
});

test("daily record survives restart and shows the prior day's actual observations", async (t) => {
  const dir = fixture(t);
  const opts = { dataDir: dir, scope: "fleet", readPaseo: async () => null };
  await runWatchdog({ ...opts, now });
  await runWatchdog({ ...opts, now: now + MIN });
  const next = await runWatchdog({ ...opts, now: now + 4 * HOUR });
  assert.equal(next.daily.day, "2026-12-12");
  assert.equal(next.daily.observations.samples, 2);
  assert.equal(next.daily.observations.issues["snapshot:missing"].samples, 2);
  assert.deepEqual(read(dir, "fleet-watchdog/daily/2026-12-12.json"), next.daily);
  assert.equal(readAccountabilityReport(dir, now + 4 * HOUR + 5 * MIN).status, "report_stale");
});

test("portal accountability endpoint is authenticated and displays the stored watchdog result", async (t) => {
  const dir = fixture(t);
  const authToken = "mock-watchdog-portal-token";
  const runtime = createDurableRuntime({ dataDir: dir });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, dataDir: dir, tickerMs: 0, authToken });
  const { url } = await app.listen();
  try {
    const address = `${url}/fleet/api/accountability`;
    assert.equal((await fetch(address)).status, 401);
    const options = { headers: { Authorization: `Bearer ${authToken}` } };
    assert.deepEqual(await (await fetch(address, options)).json(), { status: "no_report", report: null });
    const report = await runWatchdog({ dataDir: dir, scope: "hub" });
    const response = await fetch(address, options);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: report.status, report });
    assert.equal((await fetch(address, { ...options, method: "POST" })).status, 405);
  } finally { await app.close(); }
});

test("hub watchdog flags an aging unassigned owner request without exposing the message or reviving holds", t => {
  const dir = fixture(t);
  const item = { stage: "moving_forward", createdAt: age(HOUR), text: "private contents" };
  write(dir, "fleet/requests-ledger.json", { captured: {
    missing: { ...item, id: "req_missing" },
    held: { ...item, id: "req_held", ownerDirective: "quiet" },
    fresh: { ...item, id: "req_fresh", createdAt: age(MIN) },
    assigned: { ...item, id: "req_sent", handoffConfirmed: true, matchQuality: "receipt", threadKey: "coding:verified" },
    promise: { ...item, id: "req_promise", handoffConfirmed: true },
    completed: { ...item, id: "req_done", stage: "done" }
  } });
  const {report} = collectAccountability(dir, {scope:"hub", now});
  assert.deepEqual(report.queues.unassignedRequests.sample.map(row => row.id), ["req_missing","req_promise"]);
  assert.ok(report.findings.includes("unassignedRequests"));
  assert.doesNotMatch(JSON.stringify(report), /private contents/);
});
