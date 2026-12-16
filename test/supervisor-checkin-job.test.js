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
import { CHECKIN_INTERVAL_MS, CHECKIN_JOB_ID, CHECKIN_JOB_NAME, CHECKIN_SESSION_ID, DEFAULT_CHECKIN_PROMPT, isSupervisorCheckinJob } from "../src/fleet/checkin-compose.js";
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

test("the job is built in once, as a prompt the owner can edit and pause, and both survive a restart", async (t) => {
  const dir = tmp(t);
  const first = boot(dir);
  const job = first.job();
  assert.equal(job.name, CHECKIN_JOB_NAME);
  assert.equal(job.task, "prompt");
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

    runtime.cron.addJob({ id: "throwaway", name: "Throwaway", task: "prompt", intervalMs: 3_600_000, input: { prompt: "hello" } });
    const removed = await fetch(`${base}/cron/throwaway`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).removed, true);
  } finally {
    await app.close();
  }
});
