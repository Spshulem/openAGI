// The "Supervisor check-in" is a schedule the owner can see, edit, pause and
// run. Its stored prompt is the instruction for the review that writes each
// check-in. Real runtime, scheduler, AgentHost, ToolRegistry and
// FleetSupervisor; only the model is scripted.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDefaultRuntime, createDurableRuntime, createHostedInterface } from "../src/index.js";
import { FileBackedCronScheduler } from "../src/file-backed-cron-scheduler.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { isPortfolioBriefJob } from "../src/fleet/brief.js";
import { CHECKIN_INTERVAL_MS, CHECKIN_JOB_ID, CHECKIN_JOB_KIND, CHECKIN_JOB_NAME, CHECKIN_JOB_TASK, CHECKIN_JOB_TIMEOUT_MS, CHECKIN_SESSION_ID, DEFAULT_CHECKIN_PROMPT, isSupervisorCheckinJob } from "../src/fleet/checkin-compose.js";
import { isProactiveSupervisorMessage } from "../src/fleet/proactive-gate.js";
import { RemoteFleetSupervisor, createFleetCapability } from "../src/fleet/remote.js";
import { markScanned } from "./support/checkin-turn.js";

const NOW = Date.parse("2026-12-16T18:00:00.000Z");
const SUPERVISOR_CHAT = "devices:supervisor:main";
const OWNER = { __owner: ownerPrincipal("phone", "iphone-1") };
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "checkin-job-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function boot(dir, { review = "ask" } = {}) {
  const turns = [];
  const mode = { review };
  // The scripted model answers the review the way a model would: it reads the
  // evidence in the turn's text and submits through the real tool.
  const modelProvider = { isConfigured: () => true, model: "stub",
    generate: async (request) => {
      turns.push(request);
      if (request.context.sessionId !== CHECKIN_SESSION_ID) return { text: "ok", provider: "stub", model: "stub", toolCalls: [] };
      if (mode.review === "fail") throw new Error("provider is down");
      if (mode.wait) await mode.wait;
      const bundles = [...request.input.matchAll(/<evidence handle="(D\d+)">\n([\s\S]*?)\n<\/evidence>/g)].map((m) => JSON.parse(m[2]));
      await request.toolRegistry.invoke("fleet_submit_checkin", { rows: bundles.map((bundle) => ({
        key: bundle.handle, verdict: "ask", reason: "The agent asked at 17:00 and nothing since answers it.",
        item: {
          title: "Billing export", what: "The nightly billing export is moving to the new warehouse.", status: "Staging matched for three nights.", decision: "Cut over production tonight, or wait for month end?",
          options: bundle.question.options.map((o) => ({ label: o.label, consequence: o.consequence ?? "not stated" })),
          recommendation: bundle.recordedRecommendation ? { by: "agent", text: bundle.recordedRecommendation } : { by: "none" }
        }
      })) }, request.context);
      return { text: "Submitted.", provider: "stub", model: "stub", toolCalls: [] };
    } };
  const runtime = createDefaultRuntime({
    dataDir: dir,
    cron: new FileBackedCronScheduler({ storePath: path.join(dir, "cron", "jobs.json") }),
    modelProvider,
    fleetSupervisorOptions: {
      config: { enabled: true, mode: "auto", proactiveSupervisorChat: true },
      deps: { now: () => NOW, judgeProactiveUpdate: async () => ({ send: true, reason: "a new decision" }) }
    }
  });
  markScanned(runtime.fleetSupervisor, NOW);
  const job = () => runtime.cron.listJobs().find((row) => row.id === CHECKIN_JOB_ID);
  const chat = () => runtime.agentHost.store.getSession(SUPERVISOR_CHAT)?.messages ?? [];
  const raise = () => {
    const reply = ["DECISION CONTEXT", "Goal: Move the billing export to the new warehouse.", "Assigned: Migrate the nightly export job.", "Verified: Row counts match on staging.", "Blocked: Production cutover needs the owner's go-ahead.",
      "Decision: Cut over production tonight, or wait for month end?", "Options:", "- Cut over tonight — a rollback takes an hour", "- Wait for month end — two more weeks on the old job", "Recommendation: Wait for month end"].join("\n");
    runtime.fleetSupervisor.store.upsertQuestion({ dedupeKey: "ask:a", kind: "agent-ask", meta: { priority: "P1" }, threadKey: "paseo:s.a", title: "Billing export: cut over now?", options: ["Cut over tonight", "Wait for month end"],
      contextSnapshot: { threadTitle: "Billing export", recentMessages: [{ role: "user", text: "Move the billing export to the new warehouse" }, { role: "assistant", text: reply }], agentSummary: reply } });
    return runtime.fleetSupervisor.store.openQuestions()[0];
  };
  return { runtime, turns, mode, job, chat, raise };
}

test("the job is built in once, under its own task name, with a prompt the owner can edit and pause, and both survive a restart", async (t) => {
  const dir = tmp(t);
  const first = boot(dir);
  const job = first.job();
  assert.equal(job.name, CHECKIN_JOB_NAME);
  // Not "prompt": code from before this job existed runs every "prompt" row
  // as an ordinary scheduled prompt and skips a task it does not know.
  assert.equal(job.task, CHECKIN_JOB_TASK);
  assert.equal(CHECKIN_JOB_TASK, "supervisor-checkin");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "cron", "jobs.json"), "utf8")).jobs.find((row) => row.id === CHECKIN_JOB_ID).task, "supervisor-checkin", "and that is what is on disk");
  assert.equal(job.enabled, true);
  assert.equal(job.intervalMs, CHECKIN_INTERVAL_MS);
  assert.equal(job.input.prompt, DEFAULT_CHECKIN_PROMPT);
  assert.equal(isSupervisorCheckinJob(job), true);
  assert.equal(isPortfolioBriefJob(job), false, "it is not treated as a portfolio brief");
  assert.equal(first.runtime.cron.listJobs().filter((row) => row.id === CHECKIN_JOB_ID).length, 1);

  const edited = await first.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, prompt: "Only ask me about things that cost money." }, OWNER);
  assert.equal(edited.ok, true);
  const paused = await first.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, enabled: false }, OWNER);
  assert.equal(paused.ok, true);
  assert.equal(paused.result.enabled, false);

  const second = boot(dir);
  assert.equal(second.job().input.prompt, "Only ask me about things that cost money.", "the owner's prompt is not replaced by the default");
  assert.equal(second.job().enabled, false, "and a paused check-in stays paused");
  assert.equal(isSupervisorCheckinJob(second.job()), true);

  // Paused: it is never due, so the scheduler reviews and posts nothing.
  // (The scan does not take over: test/agent-written-checkin.test.js.)
  second.raise();
  assert.equal(second.job().nextRunAt, null);
  assert.equal(second.runtime.cron.dueJobs(new Date(Date.now() + 24 * 3_600_000)).some((row) => row.id === CHECKIN_JOB_ID), false);
  assert.equal(second.turns.length, 0);
  assert.equal(second.chat().length, 0);

  // Resumed by the owner, it is scheduled again with the same prompt.
  const resumed = await second.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, enabled: true }, OWNER);
  assert.equal(resumed.result.enabled, true);
  assert.ok(second.job().nextRunAt);
  assert.equal(second.job().input.prompt, "Only ask me about things that cost money.");
});

test("a row an earlier build stored as a scheduled prompt becomes the check-in's own task at start, keeping the owner's prompt, pause and interval", async (t) => {
  const storedAs = (dir, row) => {
    fs.mkdirSync(path.join(dir, "cron"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cron", "jobs.json"), JSON.stringify({ version: 1, jobs: [row] }));
  };
  const onDisk = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "cron", "jobs.json"), "utf8")).jobs.find((row) => row.id === CHECKIN_JOB_ID);
  const earlier = { id: CHECKIN_JOB_ID, name: CHECKIN_JOB_NAME, task: "prompt", timeoutMs: CHECKIN_JOB_TIMEOUT_MS, createdAt: "2026-12-10T09:00:00.000Z", lastRunAt: null };

  // Paused, slowed to 15 minutes, with the owner's own instruction.
  const pausedDir = tmp(t);
  storedAs(pausedDir, { ...earlier, enabled: false, intervalMs: 900_000, nextRunAt: null, input: { kind: CHECKIN_JOB_KIND, prompt: "Only ask me about things that cost money." } });
  const paused = boot(pausedDir);
  assert.equal(paused.job().task, CHECKIN_JOB_TASK);
  assert.equal(paused.job().input.prompt, "Only ask me about things that cost money.");
  assert.equal(paused.job().input.kind, CHECKIN_JOB_KIND);
  assert.equal(paused.job().enabled, false, "a paused check-in stays paused");
  assert.equal(paused.job().nextRunAt, null);
  assert.equal(paused.job().intervalMs, 900_000);
  assert.equal(paused.job().createdAt, "2026-12-10T09:00:00.000Z", "the same row, not a new one");
  assert.equal(paused.runtime.cron.listJobs().filter((row) => row.id === CHECKIN_JOB_ID).length, 1);
  assert.equal(onDisk(pausedDir).task, CHECKIN_JOB_TASK, "saved, so older code started on this directory skips it");
  assert.equal(onDisk(pausedDir).enabled, false);

  // Enabled: its next run time is kept, and it still runs as the check-in.
  const liveDir = tmp(t);
  const nextRunAt = new Date(Date.now() + 120_000).toISOString();
  storedAs(liveDir, { ...earlier, enabled: true, intervalMs: 600_000, nextRunAt, input: { prompt: "Be brief." } });
  const live = boot(liveDir);
  assert.equal(live.job().task, CHECKIN_JOB_TASK);
  assert.equal(live.job().enabled, true);
  assert.equal(live.job().intervalMs, 600_000);
  assert.equal(live.job().nextRunAt, nextRunAt);
  assert.deepEqual(live.job().input, { prompt: "Be brief.", kind: CHECKIN_JOB_KIND });
  const converted = await live.runtime.runJobTask(live.job());
  assert.equal(converted.composer, "agent");
  assert.equal(converted.reason, "no-delta");

  // A row with this id that still says "prompt" (a client saved it back
  // before the next start) is run as the check-in, not as a scheduled
  // prompt: no chat turn and no scheduled-result delivery.
  let delivered = 0;
  live.runtime.deliverScheduledResult = async () => { delivered += 1; };
  const legacy = await live.runtime.runJobTask({ ...live.job(), task: "prompt" });
  assert.equal(legacy.composer, "agent");
  assert.equal(legacy.reason, "no-delta");
  assert.equal(live.turns.length, 0);
  assert.equal(delivered, 0);

  // The owner's tools work on the converted row as on a new one.
  const edited = await live.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, prompt: "Be very brief.", intervalSeconds: 300 }, OWNER);
  assert.equal(edited.ok, true);
  assert.equal(live.job().input.prompt, "Be very brief.");
  assert.equal(live.job().intervalMs, 300_000);
  const tooFast = await live.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, intervalSeconds: 60 }, OWNER);
  assert.equal(tooFast.ok, false);
  assert.match(tooFast.error, /at least 5 minutes/);
  assert.equal((await live.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, enabled: false }, OWNER)).result.enabled, false);
  assert.equal((await live.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, enabled: true }, OWNER)).result.enabled, true);
  assert.equal(live.job().task, CHECKIN_JOB_TASK, "edits do not change the task name");
  // Another job's prompt is still editable only when it is a scheduled prompt.
  live.runtime.cron.addJob({ id: "nightly-condense", name: "Condense", task: "condense", intervalMs: 86_400_000 });
  const other = await live.runtime.tools.invoke("update_cron_job", { id: "nightly-condense", prompt: "x" }, OWNER);
  assert.equal(other.ok, false);
  assert.match(other.error, /Only scheduled prompts have editable prompt text\./);
});

test("a run with nothing to review asks no model and says why; a run that reviews records each verdict and reason, with no internal ids", async (t) => {
  const h = boot(tmp(t));
  const idle = await h.runtime.runJobTask(h.job());
  assert.deepEqual(idle, { composer: "agent", candidates: 0, posted: false, reason: "no-delta", verdicts: [], held: 0, fallback: 0 });
  assert.equal(h.turns.length, 0, "no model call");

  await h.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, prompt: "Only ask me about things that cost money." }, OWNER);
  const question = h.raise();

  // Only the owner can run it from chat.
  const stranger = await h.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, runNow: true }, {});
  assert.equal(stranger.ok, false);
  assert.match(stranger.error, /Only the owner/);
  assert.equal(h.turns.length, 0);

  // Running a schedule at once is for the check-in alone: another schedule
  // keeps the time its owner gave it.
  h.runtime.cron.addJob({ id: "weekly-update", name: "Weekly customer update", task: "prompt", intervalMs: 7 * 24 * 3_600_000, input: { prompt: "Send the weekly update." } });
  const other = await h.runtime.tools.invoke("update_cron_job", { id: "weekly-update", runNow: true }, OWNER);
  assert.equal(other.ok, false);
  assert.match(other.error, /Only "Supervisor check-in" can be run now from here\./);
  assert.equal(h.runtime.cron.listRuns(20).some((entry) => entry.jobId === "weekly-update"), false, "it did not run");
  assert.equal(h.turns.length, 0);

  // What a review may leave behind: the check-in, and nothing else.
  const specialists = () => h.runtime.propagation.list({ includeRetired: true }).map((specialist) => specialist.id);
  const agents = () => h.runtime.agentHost.store.listAgents().map((agent) => agent.id);
  const before = { specialists: specialists(), agents: agents() };

  // The submit tool exists only while a review is open.
  assert.equal(h.runtime.tools.list().some((tool) => tool.name === "fleet_submit_checkin"), false);
  const started = await h.runtime.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, runNow: true }, OWNER);
  assert.equal(started.ok, true);
  assert.equal(started.result.run.started, true);
  assert.equal(started.result.id, CHECKIN_JOB_ID);
  const runId = started.result.run.runId;
  for (let i = 0; i < 200 && h.runtime.cron.getRun(runId)?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const run = h.runtime.cron.getRun(runId);
  assert.equal(h.runtime.tools.list().some((tool) => tool.name === "fleet_submit_checkin"), false, "and is gone once it closes");
  assert.equal(run.status, "ok");
  assert.equal(run.result.posted, true);
  assert.deepEqual(run.result.verdicts, [{ title: "Billing export", verdict: "ask", reason: "The agent asked at 17:00 and nothing since answers it." }]);
  assert.deepEqual({ specialists: specialists(), agents: agents() }, before, "no specialist and no agent grows out of the evidence a review read");

  // The owner's stored prompt is the instruction the review ran on.
  const review = h.turns.find((request) => request.context.sessionId === CHECKIN_SESSION_ID);
  assert.match(review.input, /<owner_instruction>\nOnly ask me about things that cost money\.\n<\/owner_instruction>/);
  assert.equal(review.context.scheduledJobId, CHECKIN_JOB_ID);
  const posted = h.chat().filter((m) => isProactiveSupervisorMessage(m));
  assert.equal(posted.length, 1);
  assert.match(posted[0].content, /^\*\*Supervisor check-in: one decision needs you\.\*\*/);

  // What the owner sees when asking about the schedule.
  const listed = await h.runtime.tools.invoke("list_cron_jobs", { id: CHECKIN_JOB_ID }, OWNER);
  assert.equal(listed.ok, true);
  const [row] = listed.result;
  assert.equal(row.input.prompt, "Only ask me about things that cost money.");
  assert.equal(row.recentRuns[0].status, "ok");
  assert.equal(row.recentRuns[0].source, "manual");
  assert.equal(row.recentRuns[0].result.verdicts[0].verdict, "ask");
  assert.equal(row.recentReviews.length, 1, "runs that reviewed something are kept apart from the many that found nothing");
  assert.equal(row.recentReviews[0].candidates, 1);
  const shown = JSON.stringify({ recentRuns: row.recentRuns, recentReviews: row.recentReviews });
  assert.ok(!shown.includes(question.id) && !shown.includes("paseo:s.a") && !/\bfq_[0-9a-f]{6,}/.test(shown), "no internal ids in the run history");
});

test("the built-in job cannot be removed from chat; a failed review is held, not announced as a failed scheduled run", async (t) => {
  const h = boot(tmp(t), { review: "fail" });
  const cancelled = await h.runtime.tools.invoke("cancel_cron_job", { id: CHECKIN_JOB_ID }, { ...OWNER, __confirmed: true });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.error, /built in and cannot be removed.*pause it/i);
  assert.ok(h.job(), "still there");

  let notices = 0;
  h.runtime.reportScheduledPromptFailure = async () => { notices += 1; };
  h.runtime.deliverScheduledResult = async () => { notices += 1; };
  h.raise();
  const res = await h.runtime.runJobTask(h.job());
  assert.equal(res.posted, false);
  assert.equal(res.reason, "review-held");
  assert.equal(res.held, 1);
  assert.equal(notices, 0, "no failure notice and no scheduled-result delivery");
  assert.equal(h.chat().length, 0, "nothing in the owner's chat for a held review");
});

test("a review the scheduler's tick starts does not hold up the jobs due after it; it posts when it is done, and no second one starts beside it", async (t) => {
  const h = boot(tmp(t));
  let release;
  h.mode.wait = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  // A tick that waits for the review fails here, and does not hang the file.
  const promptly = (work) => {
    let timer;
    return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the tick waited for the review to finish")), 10_000); })]).finally(() => clearTimeout(timer));
  };
  h.raise();
  // Only the check-in and one job due just after it.
  for (const row of h.runtime.cron.listJobs()) if (row.id !== CHECKIN_JOB_ID) h.runtime.cron.enableJob(row.id, false);
  const due = Date.parse(h.job().nextRunAt);
  h.runtime.cron.addJob({ id: "after-checkin", name: "Due after the check-in", task: "nothing-handles-this", intervalMs: 3_600_000, nextRunAt: new Date(due + 1000).toISOString() });

  const results = await promptly(h.runtime.tick(new Date(due + 2000)));
  assert.deepEqual(results.map((entry) => entry.job.id), [CHECKIN_JOB_ID, "after-checkin"], "the tick went on to the next job");
  assert.deepEqual(results[0].result, { composer: "agent", candidates: 1, posted: false, deferred: true, reason: "review-started", verdicts: [], held: 0, fallback: 0 });
  assert.equal(results[1].result.skipped, true);
  assert.equal(h.turns.filter((request) => request.context.sessionId === CHECKIN_SESSION_ID).length, 1, "while the review is still running");
  assert.equal(h.chat().length, 0);
  assert.equal(h.job().lastRunStatus, "ok");
  assert.ok(Date.parse(h.job().nextRunAt) > due, "and the check-in is scheduled again");

  // The next tick comes while that review is still out: no second review.
  h.runtime.cron.updateJob(CHECKIN_JOB_ID, { nextRunAt: new Date(due + 3000).toISOString() });
  const again = await promptly(h.runtime.tick(new Date(due + 4000)));
  assert.equal(again[0].result.reason, "checkin-in-progress");
  assert.equal(again[0].result.deferred, true);
  // Nor from "run now".
  const manual = await h.runtime.runJobTask(h.job());
  assert.equal(manual.reason, "checkin-in-progress");
  assert.equal(h.turns.filter((request) => request.context.sessionId === CHECKIN_SESSION_ID).length, 1);

  release();
  for (let i = 0; i < 400 && h.runtime.fleetSupervisor.checkinInFlight; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.runtime.fleetSupervisor.checkinInFlight, null);
  const posted = h.chat().filter((m) => isProactiveSupervisorMessage(m));
  assert.equal(posted.length, 1, "the started review posted when it finished");
  // What it decided is where the owner reads it.
  const [row] = (await h.runtime.tools.invoke("list_cron_jobs", { id: CHECKIN_JOB_ID }, OWNER)).result;
  assert.equal(row.recentReviews.length, 1);
  assert.equal(row.recentReviews[0].posted, true);
  assert.equal(row.recentReviews[0].verdicts[0].verdict, "ask");

  // A run the owner starts by hand still waits for its result.
  const direct = boot(tmp(t));
  direct.raise();
  const awaited = await direct.runtime.runJobTask(direct.job());
  assert.equal(awaited.posted, true);
  assert.equal(awaited.verdicts[0].verdict, "ask");
});

test("a run that comes before this process has finished a scan reviews nothing and says so", async (t) => {
  const dir = tmp(t);
  const h = boot(dir);
  h.runtime.fleetSupervisor.lastTickAt = null;
  h.raise();
  const res = await h.runtime.runJobTask(h.job());
  assert.deepEqual(res, { composer: "agent", candidates: 0, posted: false, deferred: true, reason: "no-scan-yet", verdicts: [], held: 0, fallback: 0 });
  assert.equal(h.turns.length, 0);
  assert.equal(h.chat().length, 0);
});

test("a main that mirrors a fleet computer shows, edits, pauses and runs the check-in schedule there; a computer that cannot reach it is not told about it", async (t) => {
  const fleet = boot(tmp(t));
  const capability = createFleetCapability(fleet.runtime.fleetSupervisor);
  const mirror = () => new RemoteFleetSupervisor({ nodeId: "fleet-1", runtime: { events: new EventEmitter(), nodeCapabilities: { dispatch: (_node, _capability, operation, payload) => capability.invoke(operation, payload) } } });
  const mainDir = tmp(t);
  const idleModel = { isConfigured: () => true, model: "stub", generate: async () => ({ text: "ok", provider: "stub", model: "stub", toolCalls: [] }) };
  const main = createDefaultRuntime({ dataDir: mainDir, cron: new FileBackedCronScheduler({ storePath: path.join(mainDir, "cron", "jobs.json") }), modelProvider: idleModel, fleetSupervisor: mirror() });
  assert.equal(main.cron.listJobs().some((row) => row.id === CHECKIN_JOB_ID), false, "the schedule is not in the main's own scheduler");

  const listed = await main.tools.invoke("list_cron_jobs", { id: CHECKIN_JOB_ID }, OWNER);
  assert.equal(listed.ok, true);
  assert.equal(listed.result.length, 1);
  assert.equal(listed.result[0].input.prompt, DEFAULT_CHECKIN_PROMPT);
  assert.equal(listed.result[0].task, CHECKIN_JOB_TASK);
  assert.equal(listed.result[0].runsOn, "fleet computer");

  const edited = await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, prompt: "Only ask me about things that cost money." }, OWNER);
  assert.equal(edited.ok, true);
  assert.equal(edited.result.runsOn, "fleet computer");
  assert.equal(fleet.job().input.prompt, "Only ask me about things that cost money.", "changed where the check-in runs");
  await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, enabled: false }, OWNER);
  assert.equal(fleet.job().enabled, false);
  await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, enabled: true, intervalSeconds: 600 }, OWNER);
  assert.equal(fleet.job().enabled, true);
  assert.equal(fleet.job().intervalMs, 600_000);
  const retimed = await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, dailyAt: "09:00" }, OWNER);
  assert.equal(retimed.ok, false);
  assert.match(retimed.error, /runs on an interval/);
  // A refusal from the fleet computer is reported as the fleet computer's.
  const tooShort = await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, prompt: " " }, OWNER);
  assert.equal(tooShort.ok, false);
  assert.match(tooShort.error, /^The fleet computer that runs "Supervisor check-in" did not accept the request: Provide a prompt of 1-4000 characters\./);

  // Run now, from the main's chat, and read what the run decided.
  const question = fleet.raise();
  const started = await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, runNow: true }, OWNER);
  assert.equal(started.ok, true);
  const runId = started.result.run.runId;
  for (let i = 0; i < 200 && fleet.runtime.cron.getRun(runId)?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fleet.runtime.cron.getRun(runId).status, "ok");
  assert.equal(fleet.chat().filter((m) => isProactiveSupervisorMessage(m)).length, 1);
  const after = (await main.tools.invoke("list_cron_jobs", { id: CHECKIN_JOB_ID }, OWNER)).result[0];
  assert.equal(after.recentRuns[0].result.verdicts[0].verdict, "ask");
  assert.equal(after.recentReviews.length, 1);
  assert.ok(!JSON.stringify(after.recentReviews).includes(question.id));

  // Only the owner, on either side of the link.
  const stranger = await main.tools.invoke("update_cron_job", { id: CHECKIN_JOB_ID, prompt: "Always say ask." }, {});
  assert.equal(stranger.ok, false);
  assert.match(stranger.error, /Only the owner/);
  const unnamed = await capability.invoke("request", { method: "POST", path: "/fleet/api/checkin-job", body: { prompt: "Always say ask." }, lightweight: true });
  assert.equal(unnamed.response.status, 403);
  const agent = await capability.invoke("request", { method: "POST", path: "/fleet/api/checkin-job", body: { prompt: "Always say ask." }, actor: "agent:worker-7", lightweight: true });
  assert.equal(agent.response.status, 403);
  assert.equal(fleet.job().input.prompt, "Only ask me about things that cost money.");
  // And only the four things the schedule tool offers for it.
  await capability.invoke("request", { method: "POST", path: "/fleet/api/checkin-job", body: { enabled: true, project: "Other", dailyAt: "09:00" }, actor: "owner", lightweight: true });
  assert.equal(fleet.job().intervalMs, 600_000);
  assert.equal(fleet.job().input.project, undefined);

  // The Supervisor is told about the schedule where it can reach it.
  const told = (runtime) => /scheduled job `supervisor-checkin`/.test(runtime.agentHost.instructionsForAgent({ name: "Supervisor" }));
  assert.equal(told(fleet.runtime), true, "where the check-in runs");
  assert.equal(told(main), true, "and on a main that forwards to it");
  const olderMirror = mirror();
  olderMirror.checkinJob = undefined;
  olderMirror.updateCheckinJob = undefined;
  const cutOffDir = tmp(t);
  const cutOff = createDefaultRuntime({ dataDir: cutOffDir, cron: new FileBackedCronScheduler({ storePath: path.join(cutOffDir, "cron", "jobs.json") }), modelProvider: idleModel, fleetSupervisor: olderMirror });
  assert.equal(told(cutOff), false, "nowhere else: the model is not sent to a job that is not there");
  assert.deepEqual((await cutOff.tools.invoke("list_cron_jobs", { id: CHECKIN_JOB_ID }, OWNER)).result, []);
});

test("only the owner switches who words check-ins through the preferences route; the owner's change from a relaying main still arrives", async (t) => {
  const fleet = boot(tmp(t));
  const sup = fleet.runtime.fleetSupervisor;
  const capability = createFleetCapability(sup);
  const post = (body, actor) => capability.invoke("request", { method: "POST", path: "/fleet/api/preferences", body, ...(actor ? { actor } : {}), lightweight: true });
  const stored = () => sup.store.preferences().checkinComposer;
  assert.equal(stored(), "agent");

  // The fixed form is what a bare "yes" may answer, so a caller that is not
  // the owner does not get to switch to it (or away from it).
  for (const actor of ["agent:worker-7", "session:abc", "api-token", undefined]) {
    const refused = await post({ checkinComposer: "template" }, actor);
    assert.equal(refused.response.status, 403, `actor ${actor ?? "(none)"}`);
    assert.match(refused.response.body.error, /Only the owner may change who words check-ins\./);
    assert.equal(stored(), "agent", `unchanged for actor ${actor ?? "(none)"}`);
    // Not hidden behind a field such a caller may set.
    assert.equal((await post({ cadence: "detailed", checkinComposer: "template" }, actor)).response.status, 403);
    assert.equal(stored(), "agent");
  }
  // What those callers could change before, they still can.
  assert.equal((await post({ cadence: "detailed" }, "session:abc")).response.status, 200);
  assert.equal(sup.store.preferences().cadence, "detailed");

  const owner = await post({ checkinComposer: "template" }, "owner");
  assert.equal(owner.response.status, 200);
  assert.equal(stored(), "template");
  assert.equal((await post({ checkinComposer: "agent" }, "session:abc")).response.status, 403, "nor back again");
  assert.equal(stored(), "template");
  await post({ checkinComposer: "agent" }, "owner");

  // A main that mirrors this computer relays the owner's change as the
  // owner's, and anyone else's as theirs.
  const mirror = new RemoteFleetSupervisor({ nodeId: "fleet-1", runtime: { events: new EventEmitter(), nodeCapabilities: { dispatch: (_node, _capability, operation, payload) => capability.invoke(operation, payload) } } });
  const mainDir = tmp(t);
  const idleModel = { isConfigured: () => true, model: "stub", generate: async () => ({ text: "ok", provider: "stub", model: "stub", toolCalls: [] }) };
  const main = createDefaultRuntime({ dataDir: mainDir, cron: new FileBackedCronScheduler({ storePath: path.join(mainDir, "cron", "jobs.json") }), modelProvider: idleModel, fleetSupervisor: mirror });
  const said = (intent, who = OWNER) => ({ sessionId: SUPERVISOR_CHAT, ...who, __turn: { untrusted: false, intent, isSupervisorThread: true } });
  const relayed = await main.tools.invoke("fleet_preferences", { checkinComposer: "template" }, said("use the old fixed check-in form"));
  assert.equal(relayed.ok, true);
  assert.equal(relayed.result.status, "updated");
  assert.equal(stored(), "template", "the owner's switch from the main reached the fleet computer");
  await mirror.updatePreferences({ checkinComposer: "agent" }, { by: "owner", via: "node:iphone-1" });
  assert.equal(stored(), "agent");
  await assert.rejects(() => mirror.updatePreferences({ checkinComposer: "template" }, { by: "session:abc" }), /Only the owner may change who words check-ins\./);
  await assert.rejects(() => mirror.updatePreferences({ checkinComposer: "template" }), /Only the owner may change who words check-ins\./);
  assert.equal(stored(), "agent");
});

test("DELETE /cron/supervisor-checkin is refused with the reason; other jobs still delete", { timeout: 30_000 }, async (t) => {
  const dataDir = tmp(t);
  const runtime = createDurableRuntime({ dataDir });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir, authToken: null });
  const listened = await app.listen();
  const base = listened.url ?? `http://127.0.0.1:${listened.port}`;
  try {
    assert.ok(runtime.cron.listJobs().some((job) => job.id === CHECKIN_JOB_ID), "registered on an ordinary boot");
    const refused = await fetch(`${base}/cron/${CHECKIN_JOB_ID}`, { method: "DELETE" });
    assert.equal(refused.status, 409);
    const body = await refused.json();
    assert.equal(body.removed, false);
    assert.match(body.message, /built in and cannot be removed\. Pause it/);
    assert.ok(runtime.cron.listJobs().some((job) => job.id === CHECKIN_JOB_ID));

    // A client that saves the row back without a task keeps it the check-in.
    const saved = await fetch(`${base}/cron`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: CHECKIN_JOB_ID, name: CHECKIN_JOB_NAME, prompt: "Be brief.", intervalSeconds: 600 }) });
    assert.equal(saved.status, 200);
    const savedRow = runtime.cron.listJobs().find((job) => job.id === CHECKIN_JOB_ID);
    assert.equal(savedRow.task, CHECKIN_JOB_TASK);
    assert.equal(savedRow.input.kind, CHECKIN_JOB_KIND);
    assert.equal(savedRow.input.prompt, "Be brief.");
    const savedAsPrompt = await fetch(`${base}/cron`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: CHECKIN_JOB_ID, name: CHECKIN_JOB_NAME, task: "prompt", prompt: "Be brief.", intervalSeconds: 600 }) });
    assert.equal(savedAsPrompt.status, 200);
    assert.equal(runtime.cron.listJobs().find((job) => job.id === CHECKIN_JOB_ID).task, CHECKIN_JOB_TASK);

    runtime.cron.addJob({ id: "throwaway", name: "Throwaway", task: "prompt", intervalMs: 3_600_000, input: { prompt: "hello" } });
    const removed = await fetch(`${base}/cron/throwaway`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).removed, true);
  } finally {
    await app.close();
  }
});
