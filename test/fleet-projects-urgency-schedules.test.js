import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { evaluateUrgencyEscalation } from "../src/fleet/active-work.js";
import { buildFleetHierarchy } from "../src/fleet/themes.js";
import { scheduledPromptSpec } from "../src/scheduled-prompt.js";
import { CronScheduler } from "../src/cron-scheduler.js";

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-proj-urg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ─── 1. Pinned initiative projects roll up sessions, PRs, Active Work, and schedules ─

test("pinned initiative projects (e.g. Brex, Loopit, SEO) pin to top of Projects with PRs, Active Work, and recurring schedules", async (t) => {
  const dir = tmpDir(t);
  const cron = new CronScheduler();
  cron.addJob({
    id: "seo-weekly-review",
    name: "Weekly SEO Analytics & Update",
    enabled: true,
    task: "prompt",
    dailyAt: "09:00",
    days: [1],
    input: { prompt: "Review SEO analytics and draft weekly SEO update", project: "SEO" }
  });

  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true },
    runtime: { cron }
  });

  // Create pinned initiative projects with auto-grouping matchers
  supervisor.upsertProject({
    name: "Brex",
    pinned: true,
    priority: "asap",
    deadlineAt: "2026-12-08T17:00:00.000Z",
    goal: "Ship Brex integration to production by Monday",
    matchers: ["brex", "#11004"]
  });
  supervisor.upsertProject({
    name: "Loopit",
    pinned: true,
    priority: "high",
    goal: "Merge Loopit privacy fix #11137",
    matchers: ["loopit", "#11137"]
  });
  supervisor.upsertProject({
    name: "SEO",
    pinned: true,
    priority: "normal",
    goal: "Weekly SEO updates and daily blog posts",
    matchers: ["seo", "blog"]
  });

  // Seed Active Work items + live PR reads
  supervisor.trackWork({
    project: "BuildBetter",
    customer: "Brex",
    goal: "Ship Brex integration to production by Monday",
    prRef: "buildbetter-app/buildbetter#11004",
    urgency: "asap",
    deadlineAt: "2026-12-08T17:00:00.000Z",
    pinned: true
  });
  supervisor.lastPrReads = new Map([
    ["buildbetter-app/buildbetter#11004", { ref: "buildbetter-app/buildbetter#11004", state: "OPEN", isDraft: false, ci: { state: "SUCCESS" }, mergeState: "CLEAN", title: "Brex integration" }],
    ["buildbetter-app/buildbetter#11137", { ref: "buildbetter-app/buildbetter#11137", state: "OPEN", isDraft: false, ci: { state: "SUCCESS" }, mergeState: "CLEAN", title: "Fix Loopit call privacy" }]
  ]);

  // Simulate monorepo sessions (inside buildbetter) + an unpinned repo
  supervisor.knownThreads = new Map([
    ["paseo:srv.brex1", {
      key: "paseo:srv.brex1",
      kind: "paseo",
      title: "Brex production rollout",
      workspace: "buildbetter",
      repo: "buildbetter-app/buildbetter",
      agentStatus: "running",
      prRefs: ["buildbetter-app/buildbetter#11004"],
      lastActivityAt: "2026-12-07T00:10:00.000Z"
    }],
    ["paseo:srv.loopit1", {
      key: "paseo:srv.loopit1",
      kind: "paseo",
      title: "Fix Loopit call privacy access",
      workspace: "buildbetter",
      repo: "buildbetter-app/buildbetter",
      agentStatus: "idle",
      prRefs: ["buildbetter-app/buildbetter#11137"],
      lastActivityAt: "2026-12-07T00:05:00.000Z"
    }],
    ["paseo:srv.misc1", {
      key: "paseo:srv.misc1",
      kind: "paseo",
      title: "Unrelated cleanup",
      workspace: "buildbetter",
      repo: "buildbetter-app/buildbetter",
      agentStatus: "idle",
      prRefs: [],
      lastActivityAt: "2026-12-07T00:01:00.000Z"
    }]
  ]);

  const hierarchy = await buildFleetHierarchy(supervisor, { limit: 40 });
  const names = hierarchy.projects.map((p) => p.name);
  assert.equal(names[0], "Brex", "pinned ASAP project with earliest deadline must sort first");
  assert.equal(names[1], "Loopit", "pinned high-priority project must sort second");
  assert.equal(names[2], "SEO", "pinned normal-priority project must sort third");

  const brex = hierarchy.projects.find((p) => p.name === "Brex");
  assert.equal(brex.pinned, true);
  assert.equal(brex.priority, "asap");
  assert.equal(brex.counts.total, 1, "Brex matcher should roll monorepo Brex session into Brex project");
  assert.equal(brex.prSummary.open, 1);
  assert.equal(brex.prSummary.ready, 1);
  assert.equal(brex.activeWork.total, 1);
  assert.match(brex.monitoringHeadline, /ASAP/);
  assert.match(brex.monitoringHeadline, /1 PR \(1 ready\)/);

  const seo = hierarchy.projects.find((p) => p.name === "SEO");
  assert.equal(seo.schedules.length, 1, "recurring cron job tagged project='SEO' must appear under SEO project");
  assert.equal(seo.schedules[0].name, "Weekly SEO Analytics & Update");
  assert.match(seo.monitoringHeadline, /1 recurring/);
});

// ─── 2. Urgency, deadlines, bounded backoff, final warning, reassurance, and owner ack ─

test("evaluateUrgencyEscalation enforces exponential backoff, graceful backoff after max pings, final pre-deadline warning, and calm reassurance", () => {
  const baseTime = Date.parse("2026-12-07T10:00:00.000Z");
  const deadlineAt = "2026-12-08T17:00:00.000Z"; // 31h ahead
  const item = {
    id: "tw_brex_1",
    project: "BuildBetter",
    customer: "Brex",
    goal: "Ship Brex integration before Monday",
    state: "blocked",
    blocker: "Waiting on owner merge approval for #11004",
    urgency: "asap",
    deadlineAt,
    pinned: true,
    createdAt: "2026-12-06T00:00:00.000Z",
    escalation: { pingsSent: 0, maxPingsBeforeBackoff: 3 }
  };
  const blockedProjected = { followThroughState: "blocked", whySurfaced: "Waiting on owner merge approval" };

  // Ping 1 fires immediately
  const r1 = evaluateUrgencyEscalation({ item, projected: blockedProjected, nowMs: baseTime });
  assert.equal(r1.action, "ping");
  assert.equal(r1.nextEscalation.pingsSent, 1);

  // 30 minutes later: MUST NOT nag
  const itemAfter1 = { ...item, escalation: r1.nextEscalation };
  const r1Wait = evaluateUrgencyEscalation({ item: itemAfter1, projected: blockedProjected, nowMs: baseTime + 30 * 60_000 });
  assert.equal(r1Wait.action, "none");
  assert.equal(r1Wait.reason, "ping_backoff_window");

  // 2 hours later: Ping 2 fires
  const r2 = evaluateUrgencyEscalation({ item: itemAfter1, projected: blockedProjected, nowMs: baseTime + 2 * 3_600_000 });
  assert.equal(r2.action, "ping");
  assert.equal(r2.nextEscalation.pingsSent, 2);

  // 6 hours after Ping 2: Ping 3 fires
  const itemAfter2 = { ...item, escalation: r2.nextEscalation };
  const r3 = evaluateUrgencyEscalation({ item: itemAfter2, projected: blockedProjected, nowMs: baseTime + 8 * 3_600_000 });
  assert.equal(r3.action, "ping");
  assert.equal(r3.nextEscalation.pingsSent, 3);

  // 6 hours after Ping 3 (still >12h before deadline): graceful BACKOFF fires instead of ping 4
  const itemAfter3 = { ...item, escalation: r3.nextEscalation };
  const rBackoff = evaluateUrgencyEscalation({ item: itemAfter3, projected: blockedProjected, nowMs: baseTime + 14 * 3_600_000 });
  assert.equal(rBackoff.action, "backoff");
  assert.ok(rBackoff.nextEscalation.backedOffAt);
  assert.match(rBackoff.message, /Backing off/);

  // 2 hours later while backed off (>12h before deadline): silent
  const itemBackedOff = { ...item, escalation: rBackoff.nextEscalation };
  const rSilent = evaluateUrgencyEscalation({ item: itemBackedOff, projected: blockedProjected, nowMs: baseTime + 16 * 3_600_000 });
  assert.equal(rSilent.action, "none");
  assert.equal(rSilent.reason, "backed_off");

  // 5 hours before Monday deadline (even though backed off!): ONE final pre-deadline warning fires
  const deadlineMs = Date.parse(deadlineAt);
  const rFinal = evaluateUrgencyEscalation({ item: itemBackedOff, projected: blockedProjected, nowMs: deadlineMs - 5 * 3_600_000 });
  assert.equal(rFinal.action, "final_warning");
  assert.ok(rFinal.nextEscalation.finalWarningSentAt);
  assert.match(rFinal.message, /Final heads-up/);

  // 1 hour later: final warning NEVER repeats
  const itemAfterFinal = { ...item, escalation: rFinal.nextEscalation };
  const rNoRepeat = evaluateUrgencyEscalation({ item: itemAfterFinal, projected: blockedProjected, nowMs: deadlineMs - 4 * 3_600_000 });
  assert.equal(rNoRepeat.action, "none");

  // Unblocked & progressing ASAP item: sends calm reassurance once per 12h when within 48h of deadline
  const activeItem = {
    ...item,
    state: "active",
    blocker: null,
    lastMeaningfulProgress: { at: "2026-12-07T09:30:00.000Z", summary: "PR #11004 CI green" },
    escalation: { pingsSent: 0, maxPingsBeforeBackoff: 3 }
  };
  const rReassure = evaluateUrgencyEscalation({
    item: activeItem,
    projected: { followThroughState: "active", currentStep: "PR #11004 CI green" },
    nowMs: baseTime
  });
  assert.equal(rReassure.action, "reassurance");
  assert.match(rReassure.message, /Still monitoring/);

  // Quiet hours suppresses routine pings and reassurances
  const rQuiet = evaluateUrgencyEscalation({ item, projected: blockedProjected, nowMs: baseTime, quietHours: true });
  assert.equal(rQuiet.action, "none");
  assert.equal(rQuiet.reason, "quiet_hours");
});

// ─── 3. schedule_message stores project tag for recurring SEO / video routines ───

test("scheduledPromptSpec preserves optional project tag on recurring routines", () => {
  const spec = scheduledPromptSpec(
    {
      prompt: "Review SEO analytics and prepare weekly SEO report",
      dailyAt: "09:00",
      days: "mon",
      project: "#SEO"
    },
    { channel: "local", sessionId: "devices:supervisor:main" }
  );
  assert.equal(spec.input.project, "SEO");
  assert.equal(spec.dailyAt, "09:00");
  assert.deepEqual(spec.days, [1]);
  assert.equal(spec.input.oneShot, false);
});

// ─── 4. ActiveWork trackWork + update_tracking + ack_owner + recordOwnerAck ─────

test("trackWork persists urgency/deadlineAt/pinned and ack_owner resets escalation backoff", async (t) => {
  const dir = tmpDir(t);
  const supervisor = new FleetSupervisor({ dataDir: dir, config: { enabled: true } });
  const tracked = supervisor.trackWork({
    project: "BuildBetter",
    customer: "Loopit",
    goal: "Ship Loopit call privacy fix ASAP",
    prRef: "buildbetter-app/buildbetter#11137",
    urgency: "asap",
    deadlineAt: "2026-12-08T17:00:00.000Z",
    pinned: true
  });
  assert.equal(tracked.item.urgency, "asap");
  assert.equal(tracked.item.deadlineAt, "2026-12-08T17:00:00.000Z");
  assert.equal(tracked.item.pinned, true);

  // Simulate backoff then owner acknowledgment
  supervisor.activeWork.commitEscalationState(tracked.item.id, {
    pingsSent: 3,
    lastPingAt: "2026-12-07T00:00:00.000Z",
    backedOffAt: "2026-12-07T06:00:00.000Z",
    maxPingsBeforeBackoff: 3
  });
  const acked = supervisor.activeWork.recordOwnerAck({ prRef: "buildbetter-app/buildbetter#11137" });
  assert.equal(acked, 1);
  const updated = supervisor.activeWork.state.items.find((i) => i.id === tracked.item.id);
  assert.equal(updated.escalation.pingsSent, 0);
  assert.equal(updated.escalation.backedOffAt, null);
  assert.ok(updated.escalation.lastOwnerAckAt);

  // update_tracking updates deadline & clears finalWarningSentAt
  const res = await supervisor.actActiveWork(tracked.item.id, {
    op: "update_tracking",
    urgency: "high",
    deadlineAt: "2026-12-09T17:00:00.000Z"
  });
  assert.equal(res.ok, true);
  assert.equal(res.item.urgency, "high");
  assert.equal(res.item.deadlineAt, "2026-12-09T17:00:00.000Z");
});
