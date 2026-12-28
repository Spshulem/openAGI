import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BRIEF_SLOTS,
  CANONICAL_BRIEF_JOB_IDS,
  buildChiefOfStaffBriefPrompt,
  getBriefScheduleConfig,
  isPortfolioBriefJob,
  triggerBriefNow,
  upsertBriefScheduleConfig
} from "../src/fleet/brief.js";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { DEFAULT_SUPERVISOR_SKILLS } from "../src/supervisor-skills.js";
import { CronScheduler } from "../src/cron-scheduler.js";
import { FileBackedCronScheduler } from "../src/file-backed-cron-scheduler.js";
import { AbiRuntime } from "../src/abi-runtime.js";
import { MediaStore } from "../src/media-store.js";
import { FileBackedAgentStore } from "../src/agent-store.js";

test("recurring brief distinguishes an unknown project count from a measured zero", () => {
  for (const cadence of ["morning", "midday", "evening"]) {
    assert.doesNotMatch(buildChiefOfStaffBriefPrompt({ cadence }), /Total projects to reconcile: 0/);
  }
  assert.match(buildChiefOfStaffBriefPrompt({ summary: { totalProjects: 70 } }), /Total projects to reconcile: 70/);
  assert.match(buildChiefOfStaffBriefPrompt({ totalProjects: 0 }), /Total projects to reconcile: 0/);
});

test("buildChiefOfStaffBriefPrompt enforces 4 human Chief-of-Staff sections, banned jargon, limit 100, visuals, and Hard Red Lines", () => {
  const prompt = buildChiefOfStaffBriefPrompt({
    cadence: "morning",
    summary: {
      pinnedProjects: 10,
      totalProjects: 14,
      needsHumanDecisionCount: 3,
      autoUnblockingCount: 2,
      shippedLast24hCount: 4
    },
    pinnedProjects: ["BuildBetter", "OpenAGI", "Paid Ads", "AI-SEO"],
    totalProjects: 14
  });

  assert.match(prompt, /Morning Portfolio Brief/i);
  assert.match(prompt, /human Chief of Staff/i);
  assert.match(prompt, /Evidence gap/i);
  assert.match(prompt, /Review PR #X/i);
  assert.match(prompt, /Make decision on ads/i);
  assert.match(prompt, /fleet_portfolio/i);
  assert.match(prompt, /limit:\s*100/i);
  assert.match(prompt, /1\.\s*Needs Your Call Right Now/i);
  assert.match(prompt, /2\.\s*What Shipped & Moved in the Last 24h/i);
  assert.match(prompt, /3\.\s*All Pinned Projects Rollup/i);
  assert.match(prompt, /4\.\s*Handling Automatically For You/i);
  assert.match(prompt, /!\[Before:/);
  assert.match(prompt, /!\[After:/);
  assert.match(prompt, /\/api\/media\//);
  assert.match(prompt, /Use only current fleet_portfolio decision records/);
  assert.match(prompt, /preserve the original choices and consequences/);
  assert.match(prompt, /Hard Red Lines/i);
  assert.match(prompt, /Unified Brief Contract/i);
  assert.match(prompt, /2–3 line executive pulse/i);
  assert.match(prompt, /CompiledDecision/i);
  assert.doesNotMatch(prompt, /~1,800 chars/i);
  assert.doesNotMatch(prompt, /at most 3 crisp/i);
  assert.match(prompt, /Skip meta-preamble/i);
  assert.match(prompt, /10 pinned projects/);
  assert.match(prompt, /BuildBetter, OpenAGI, Paid Ads, AI-SEO/);
});

test("brief schedule defaults, upsert, legacy job migration/deduplication, and HH:MM validation", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-brief-sched-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cron = new FileBackedCronScheduler({ storePath: path.join(dir, "jobs.json") });

  // Honest defaults before any jobs are provisioned
  const initial = getBriefScheduleConfig(cron, { timezone: "America/Los_Angeles" });
  assert.equal(initial.enabled, false);
  assert.equal(initial.provisioned, false);
  assert.equal(initial.timezone, "America/Los_Angeles");
  assert.deepEqual(
    initial.slots.map((s) => ({
      id: s.id,
      dailyAt: s.dailyAt,
      suggestedDailyAt: s.suggestedDailyAt,
      enabled: s.enabled,
      jobId: s.jobId
    })),
    [
      { id: "morning", dailyAt: "08:30", suggestedDailyAt: "08:30", enabled: false, jobId: "portfolio-brief-morning" },
      { id: "midday", dailyAt: "13:00", suggestedDailyAt: "13:00", enabled: false, jobId: "portfolio-brief-midday" },
      { id: "evening", dailyAt: "18:00", suggestedDailyAt: "18:00", enabled: false, jobId: "portfolio-brief-evening" }
    ]
  );

  // Seed legacy duplicate jobs (matching legacy IDs and legacy names) + an unrelated cron job
  cron.addJob({
    id: "job_2dd042106e9843bf",
    name: "Morning Portfolio Brief",
    task: "prompt",
    dailyAt: "08:15",
    enabled: true,
    input: { prompt: "old morning prompt" }
  });
  cron.addJob({
    id: "legacy_morning_extra",
    name: "Morning Portfolio Brief duplicate",
    task: "prompt",
    dailyAt: "08:45",
    enabled: true,
    input: { prompt: "duplicate morning prompt", project: "Portfolio Monitoring" }
  });
  cron.addJob({
    id: "job_portfolio_midday",
    name: "Midday Portfolio Brief",
    task: "prompt",
    dailyAt: "12:45",
    enabled: true,
    input: { prompt: "old midday prompt" }
  });
  cron.addJob({
    id: "job_portfolio_evening",
    name: "Evening Portfolio Brief",
    task: "prompt",
    dailyAt: "18:30",
    enabled: true,
    input: { prompt: "old evening prompt" }
  });
  cron.addJob({
    id: "unrelated-job",
    name: "Daily memory condensation",
    task: "condense",
    dailyAt: "03:30",
    enabled: true
  });

  // Legacy detection via getBriefScheduleConfig
  const detected = getBriefScheduleConfig(cron);
  assert.equal(detected.slots.find((s) => s.id === "morning").dailyAt, "08:15");
  assert.equal(detected.slots.find((s) => s.id === "morning").jobId, "job_2dd042106e9843bf");

  // Upsert migrates all legacy duplicates into the 3 canonical job IDs cleanly
  const updated = upsertBriefScheduleConfig(cron, {
    slots: [
      { id: "morning", dailyAt: "08:00", enabled: true },
      { id: "midday", dailyAt: "13:15", enabled: false },
      { id: "evening", dailyAt: "18:45", enabled: true }
    ]
  });

  assert.equal(updated.enabled, true);
  assert.deepEqual(
    updated.slots.map((s) => ({ id: s.id, dailyAt: s.dailyAt, enabled: s.enabled, jobId: s.jobId })),
    [
      { id: "morning", dailyAt: "08:00", enabled: true, jobId: CANONICAL_BRIEF_JOB_IDS.morning },
      { id: "midday", dailyAt: "13:15", enabled: false, jobId: CANONICAL_BRIEF_JOB_IDS.midday },
      { id: "evening", dailyAt: "18:45", enabled: true, jobId: CANONICAL_BRIEF_JOB_IDS.evening }
    ]
  );

  const allJobs = cron.listJobs();
  const briefJobs = allJobs.filter((j) => j.id !== "unrelated-job");
  assert.equal(briefJobs.length, 3, "Legacy duplicate brief jobs must be removed cleanly");
  assert.deepEqual(
    briefJobs.map((j) => j.id).sort(),
    ["portfolio-brief-evening", "portfolio-brief-midday", "portfolio-brief-morning"]
  );
  for (const job of briefJobs) {
    assert.equal(job.task, "prompt");
    assert.equal(job.input.project, "Portfolio Monitoring");
    assert.equal(job.input.sessionId, "devices:supervisor:main");
    assert.match(job.input.prompt, /Needs Your Call Right Now/);
    assert.equal(isPortfolioBriefJob(job), true);
  }
  assert.equal(allJobs.some((j) => j.id === "unrelated-job"), true, "Unrelated jobs stay untouched");

  // Master toggle off disables all 3 slots
  const disabledAll = upsertBriefScheduleConfig(cron, { enabled: false });
  assert.equal(disabledAll.enabled, false);
  assert.equal(disabledAll.slots.every((s) => s.enabled === false && s.nextRunAt === null), true);

  // Invalid dailyAt values are rejected
  for (const badTime of ["24:00", "25:10", "08:60", "8:30", "morning", ""]) {
    assert.throws(
      () => upsertBriefScheduleConfig(cron, { slots: [{ id: "morning", dailyAt: badTime }] }),
      /Invalid dailyAt/i
    );
  }
  assert.throws(
    () => upsertBriefScheduleConfig(cron, { slots: [{ id: "midnight", dailyAt: "00:00" }] }),
    /Invalid brief slot id/i
  );
});

test("triggerBriefNow creates defaults if missing and triggers async run via CronScheduler.runJobNow", async () => {
  const cron = new CronScheduler();
  const ranJobs = [];
  const runtime = {
    async runJobTask(job) {
      ranJobs.push(job);
      return { reply: "Morning brief complete" };
    }
  };

  const res = triggerBriefNow(cron, runtime, { slotId: "midday" });
  assert.equal(res.queued, true);
  assert.equal(res.jobId, "portfolio-brief-midday");
  assert.equal(res.slotId, "midday");
  assert.equal(cron.listJobs().length, BRIEF_SLOTS.length);

  // Let the async manual run settle
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ranJobs.length, 1);
  assert.equal(ranJobs[0].id, "portfolio-brief-midday");

  assert.throws(() => triggerBriefNow(cron, runtime, { slotId: "invalid" }), /Invalid brief slotId/i);
});

test("buildCanonicalPortfolio enriches shippedLast24h, decisionView, evidenceUrls, recentMedia, summary, and briefPrompt", () => {
  const now = Date.parse("2026-12-10T18:00:00.000Z");
  const twoHoursAgo = new Date(now - 2 * 3600_000).toISOString();
  const sixHoursAgo = new Date(now - 6 * 3600_000).toISOString();
  const twoDaysAgo = new Date(now - 48 * 3600_000).toISOString();

  const existingDecisionView = {
    version: 1,
    goal: { title: "Existing prebuilt card", text: "Keep existing decisionView intact", unknown: false },
    status: { done: ["Built hero redesign"], blocked: [], unverified: [], prs: [], unknown: false },
    decision: { question: "Ship new hero banner?", options: [{ value: "Ship", label: "Ship", recommended: true }], unknown: false },
    recommendation: { option: "Ship", label: "Ship", why: "Higher conversion", unknown: false },
    unknowns: [],
    evidence: [{ label: "Vercel preview", url: "https://bb-web-hero.vercel.app" }],
    media: [
      { id: "m1", kind: "before", label: "Before hero", url: "/api/media/med_1111111111111111", pairGroupId: "p1" },
      { id: "m2", kind: "after", label: "After hero", url: "/api/media/med_2222222222222222", pairGroupId: "p1" }
    ]
  };

  const portfolio = buildCanonicalPortfolio({
    now,
    organization: {
      projects: [
        { name: "BB Website", pinned: true, repo: "buildbetter-app/bb-website" },
        { name: "OpenAGI", pinned: true, repo: "Spshulem/openAGI" },
        { name: "AI-SEO", pinned: true, repo: "spshulem/ai-seo" }
      ]
    },
    snapshot: {
      at: new Date(now).toISOString(),
      mode: "auto",
      threads: [
        {
          key: "paseo:web.hero",
          title: "Homepage hero redesign",
          repo: "buildbetter-app/bb-website",
          state: "needs-human",
          reason: "Approve updated homepage hero",
          pr: { ref: "buildbetter-app/bb-website#412", state: "OPEN", title: "Refresh homepage hero CTA" },
          lastAgentAt: twoHoursAgo,
          lastAgentText: "Preview live at https://bb-web-hero.vercel.app ![Before: old hero](/api/media/med_1111111111111111) ![After: new hero](/api/media/med_2222222222222222)"
        },
        {
          key: "paseo:web.shipped",
          title: "Fix pricing toggle",
          repo: "buildbetter-app/bb-website",
          state: "done",
          pr: {
            ref: "buildbetter-app/bb-website#410",
            state: "MERGED",
            title: "Fix annual/monthly pricing toggle",
            url: "https://github.com/buildbetter-app/bb-website/pull/410",
            mergedAt: twoHoursAgo
          },
          lastActivityAt: twoHoursAgo
        },
        {
          key: "paseo:openagi.orphan",
          title: "iOS brief banner copy",
          repo: "Spshulem/openAGI",
          state: "needs-human",
          reason: "Pick copy variant A or B",
          pr: { ref: "Spshulem/openAGI#901", state: "OPEN", title: "Add Chief-of-Staff brief banner" },
          lastAgentAt: sixHoursAgo,
          lastAgentText: "Captured screenshot ![After: iOS banner](/api/media/med_3333333333333333). Check [Preview](https://openagi-preview.vercel.app)."
        },
        {
          key: "paseo:seo.autoretry",
          title: "Weekly SEO cluster refresh",
          repo: "spshulem/ai-seo",
          state: "infra-blocked",
          error: { kind: "overloaded", text: "503 service unavailable" },
          lastActivityAt: twoHoursAgo
        }
      ]
    },
    openQuestions: [
      {
        id: "fq_hero",
        status: "open",
        kind: "agent-ask",
        threadKey: "paseo:web.hero",
        title: "Approve homepage hero redesign?",
        body: "New hero CTA improves clarity.",
        options: ["Ship", "Hold"],
        prRef: "buildbetter-app/bb-website#412",
        decisionView: existingDecisionView
      },
      {
        id: "fq_seo_copy",
        status: "open",
        kind: "agent-ask",
        threadKey: null,
        title: "Publish AI-SEO comparison page?",
        body: "Draft ready at https://ai-seo-draft.vercel.app — recommend publishing now.",
        recommendation: "Publish now — fills our top keyword gap.",
        options: ["Publish now", "Hold"],
        prRef: "spshulem/ai-seo#77"
      }
    ],
    terminalPrs: {
      "buildbetter-app/bb-website#410": { state: "MERGED", mergedAt: twoHoursAgo, via: "poll" },
      "spshulem/openagi#899": { state: "MERGED", title: "Add MediaStore binary endpoint", mergedAt: sixHoursAgo, via: "live-action" },
      "spshulem/ai-seo#50": { state: "MERGED", title: "Old PR from 2 days ago", mergedAt: twoDaysAgo, via: "poll" }
    }
  });

  // Backwards-compatible totals still present
  assert.equal(portfolio.totals.projects, 3);
  assert.equal(portfolio.totals.pinned, 3);

  // Reconciled summary
  assert.equal(portfolio.summary.pinnedProjects, 3);
  assert.equal(portfolio.summary.totalProjects, 3);
  assert.equal(portfolio.summary.needsHumanDecisionCount, 3); // 2 open questions + 1 orphan
  assert.equal(portfolio.summary.autoUnblockingCount, 1); // 1 switching_model blocker
  assert.equal(portfolio.summary.shippedLast24hCount, 2); // #410 (deduped) + #899; #50 is >24h old

  // Top-level shippedLast24h deduplicated & sorted newest-first
  assert.equal(portfolio.shippedLast24h.length, 2);
  assert.equal(portfolio.shippedLast24h[0].prRef, "buildbetter-app/bb-website#410");
  assert.equal(portfolio.shippedLast24h[0].title, "Fix annual/monthly pricing toggle");
  assert.equal(portfolio.shippedLast24h[1].prRef, "spshulem/openagi#899");
  assert.equal(portfolio.shippedLast24h[1].projectId, "openagi");

  // Per-project shippedLast24h, evidenceUrls, recentMedia, and structured decisionView
  const web = portfolio.projects.find((p) => p.id === "bb-website");
  assert.ok(web);
  assert.equal(web.shippedLast24h.length, 1);
  assert.equal(web.openQuestions[0].decisionView.goal.title, "Existing prebuilt card");
  assert.equal(web.openQuestions[0].media.length, 2);
  assert.equal(web.evidenceUrls.some((e) => e.url.includes("bb-web-hero.vercel.app")), true);
  assert.equal(web.recentMedia.length, 2);
  assert.equal(web.recentMedia[0].pairGroupId, "p1");

  const seo = portfolio.projects.find((p) => p.id === "ai-seo");
  assert.ok(seo);
  assert.ok(seo.openQuestions[0].decisionView, "Builds decisionView when not already present on question");
  assert.equal(seo.openQuestions[0].evidence.some((e) => e.url.includes("ai-seo-draft.vercel.app")), true);

  const openagi = portfolio.projects.find((p) => p.id === "openagi");
  assert.ok(openagi);
  assert.equal(openagi.shippedLast24h.length, 1);
  assert.ok(openagi.orphanedDecisions[0].decisionView);
  assert.equal(openagi.orphanedDecisions[0].media.some((m) => m.url === "/api/media/med_3333333333333333"), true);
  assert.equal(openagi.evidenceUrls.some((e) => e.url.includes("openagi-preview.vercel.app")), true);
  assert.equal(openagi.recentMedia.some((m) => m.url === "/api/media/med_3333333333333333"), true);

  // Brief prompt embedded at top level is a concise single-line trigger, NOT the full rubric
  assert.equal(typeof portfolio.briefPrompt, "string");
  assert.ok(portfolio.briefPrompt.length < 400, `expected concise briefPrompt < 400 chars, got ${portfolio.briefPrompt.length}`);
  assert.equal(portfolio.briefPrompt.includes("\n"), false, "concise briefPrompt must be a single line");
  assert.doesNotMatch(portfolio.briefPrompt, /### Role & Voice/);
  assert.match(portfolio.briefPrompt, /BB Website/);
  assert.match(portfolio.briefPrompt, /OpenAGI/);
  assert.match(portfolio.briefPrompt, /AI-SEO/);
});

test("fleet routes serve GET/PUT /fleet/api/brief-schedule and POST /fleet/api/brief-schedule/run", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-brief-routes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cron = new FileBackedCronScheduler({ storePath: path.join(dir, "jobs.json") });
  const triggered = [];
  const runtime = {
    cron,
    async runJobTask(job) {
      triggered.push(job.id);
      return { reply: "Brief ready" };
    }
  };
  const supervisor = {
    dataDir: dir,
    runtime,
    getState: () => ({ snapshot: null, questions: [], cards: [] })
  };

  const route = createFleetRoute({ supervisor, dataDir: dir });

  // GET default schedule
  const getRes = await route("GET", "/fleet/api/brief-schedule", new URL("http://localhost/fleet/api/brief-schedule"));
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.ok, true);
  assert.equal(getRes.body.slots.length, 3);

  // PUT update schedule
  const putRes = await route(
    "PUT",
    "/fleet/api/brief-schedule",
    new URL("http://localhost/fleet/api/brief-schedule"),
    async () => ({
      enabled: true,
      slots: [
        { id: "morning", dailyAt: "07:45", enabled: true },
        { id: "midday", dailyAt: "12:30", enabled: true },
        { id: "evening", dailyAt: "19:00", enabled: false }
      ]
    })
  );
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.ok, true);
  assert.equal(putRes.body.slots.find((s) => s.id === "morning").dailyAt, "07:45");
  assert.equal(putRes.body.slots.find((s) => s.id === "evening").enabled, false);

  // PUT rejects invalid HH:MM
  const badPut = await route(
    "PUT",
    "/fleet/api/brief-schedule",
    new URL("http://localhost/fleet/api/brief-schedule"),
    async () => ({ slots: [{ id: "morning", dailyAt: "99:99" }] })
  );
  assert.equal(badPut.status, 400);

  // POST run now
  const runRes = await route(
    "POST",
    "/fleet/api/brief-schedule/run",
    new URL("http://localhost/fleet/api/brief-schedule/run"),
    async () => ({ slotId: "evening" })
  );
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.ok, true);
  assert.equal(runRes.body.queued, true);
  assert.equal(runRes.body.slotId, "evening");
  assert.equal(runRes.body.jobId, "portfolio-brief-evening");

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(triggered, ["portfolio-brief-evening"]);

  // Wrong HTTP method returns 405
  const badMethod = await route("DELETE", "/fleet/api/brief-schedule", new URL("http://localhost/fleet/api/brief-schedule"));
  assert.equal(badMethod.status, 405);
});

test("AbiRuntime wires MediaStore, delivers non-truncated scheduled briefs (16k) & routines (4k), and preserves media", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-brief-deliver-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const runtime = new AbiRuntime({ dataDir: dir, registerDefaults: false, skills: false, integrations: false });
  assert.ok(runtime.mediaStore instanceof MediaStore);
  assert.equal(runtime.fleetSupervisor.runtime.mediaStore, runtime.mediaStore);

  const posted = [];
  runtime.fleet = {
    async postSupervisorChatUpdate(content, opts) {
      posted.push({ content, opts });
      return { posted: true };
    }
  };

  // Portfolio brief with 6,500 chars and attached media MUST NOT be truncated at 1400
  const longBrief = "Section 1: Needs Your Call.\n" + "Detailed portfolio brief line. ".repeat(220);
  assert.ok(longBrief.length > 6000);
  const sampleMedia = [
    { id: "med_a", kind: "before", label: "Before", url: "/api/media/med_aaaaaaaaaaaaaaaa" },
    { id: "med_b", kind: "after", label: "After", url: "/api/media/med_bbbbbbbbbbbbbbbb" }
  ];

  await runtime.deliverScheduledResult(
    {
      id: "portfolio-brief-morning",
      name: "Morning Portfolio Brief",
      input: { sessionId: "devices:supervisor:main", project: "Portfolio Monitoring" }
    },
    { reply: longBrief, metadata: { media: sampleMedia } }
  );

  assert.equal(posted.length, 1);
  assert.equal(posted[0].opts.maxChars, 16_000);
  assert.ok(posted[0].content.length > 6000, "Portfolio brief must not be truncated at 1400 chars");
  assert.deepEqual(posted[0].opts.metadata.media, sampleMedia);
  assert.deepEqual(posted[0].opts.media, sampleMedia);

  // Regular scheduled routine gets 4,000-char ceiling (not 1,400)
  const longRoutine = "Routine line.\n" + "x".repeat(3200);
  await runtime.deliverScheduledResult(
    {
      id: "weekly-seo-check",
      name: "Weekly SEO Check",
      input: { sessionId: "devices:supervisor:main", project: "AI-SEO" }
    },
    { reply: longRoutine }
  );

  assert.equal(posted.length, 2);
  assert.equal(posted[1].opts.maxChars, 4_000);
  assert.ok(posted[1].content.length > 3000, "Regular scheduled routine must not be truncated at 1400 chars");
});

test("FleetSupervisor.postSupervisorChatUpdate supports up to 24,000 chars + media, and getPortfolio includes store.terminalPrs()", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-brief-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const agentStore = new FileBackedAgentStore({ dir: path.join(dir, "agent-host") });
  const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    deps: { now: () => nowMs },
    runtime: {
      agentHost: { store: agentStore },
      events: { emit() {} }
    }
  });

  // Seed a merged PR in store.terminalPrs() and verify getPortfolio() surfaces it in shippedLast24h
  supervisor.store.recordTerminalPr("buildbetter-app/buildbetter#12345", {
    state: "MERGED",
    mergedAt: new Date(nowMs - 3600_000).toISOString(),
    via: "live-action"
  });
  const portfolio = supervisor.getPortfolio();
  assert.equal(portfolio.shippedLast24h.length, 1);
  assert.equal(portfolio.shippedLast24h[0].prRef, "buildbetter-app/buildbetter#12345");
  assert.equal(portfolio.summary.shippedLast24hCount, 1);

  // Post a 12,000-char Chief-of-Staff brief with media via postSupervisorChatUpdate
  const longBrief = "# Morning Portfolio Brief\n" + "Line of executive context across pinned projects.\n".repeat(250);
  assert.ok(longBrief.length > 10_000 && longBrief.length < 24_000);
  const media = [{ id: "med_1234567890abcdef", kind: "screenshot", label: "Live site", url: "/api/media/med_1234567890abcdef" }];

  const res = await supervisor.postSupervisorChatUpdate(longBrief, {
    dedupeKey: "brief-test-1",
    proactive: false,
    maxChars: 16_000,
    media
  });
  assert.equal(res.posted, true);

  const session = agentStore.getSession("devices:supervisor:main");
  assert.ok(session && session.messages.length >= 1);
  const lastMsg = session.messages.at(-1);
  assert.ok(lastMsg.content.length > 10_000, "Brief should not be clipped at 8000 chars");
  assert.deepEqual(lastMsg.metadata?.media, media);

  // Verify upgraded supervisor-briefing skill text
  const briefingSkill = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-briefing");
  assert.ok(briefingSkill);
  assert.match(briefingSkill.instructions, /Chief of Staff/i);
  assert.match(briefingSkill.instructions, /Evidence gap/i);
  assert.match(briefingSkill.instructions, /\/api\/media\//);
  assert.match(briefingSkill.instructions, /fleet_screen/);
});

test("morning brief reads archived request provenance, prefers the scheduled brief, and never triggers a run", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morning-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const user = (requestId, scheduledJobId) => ({ role: "user", metadata: { requestId, scheduledJobId } });
  const answer = (requestId, text, createdAt, extra = {}) => ({
    role: "assistant", metadata: { requestId, ...extra }, content: text, createdAt
  });
  const archive = [user("scheduled", "portfolio-brief-morning")];
  const messages = [
    answer("scheduled", "Only partial portfolio data was available.", "2026-12-11T16:42:00Z"),
    user("legacy", "job_2dd042106e9843bf"),
    answer("legacy", "Worker copy", "2026-12-11T17:02:00Z"),
    answer("manual", "Morning Portfolio Brief", "2026-12-12T17:10:00Z"),
    user("failed", "portfolio-brief-morning"),
    answer("failed", "Provider failure", "2026-12-12T17:20:00Z", { stoppedAtProviderFailure: "timeout" })
  ];
  const store = { getSession: () => ({ messages }), archivedMessages: () => archive };
  const runtime = { agentHost: { store } };
  const route = createFleetRoute({ supervisor: { dataDir: dir, runtime }, dataDir: dir });
  const read = (method = "GET") => route(method, "/fleet/api/morning-brief", new URL("http://localhost/fleet/api/morning-brief"));
  assert.deepEqual((await read()).body.brief, { text: messages[0].content, deliveredAt: Date.parse(messages[0].createdAt) / 1000 });
  assert.equal((await read("POST")).status, 405);
  messages.splice(0);
  assert.deepEqual((await read()).body, { brief: null });
  delete runtime.agentHost;
  assert.equal((await read()).status, 503);
});

test("an installed morning brief reads a fresh portfolio instead of rewriting earlier chat", async () => {
  const calls = [];
  const delivered = [];
  const runtime = {
    agentHost: { handleMessage: async (input, options) => {
      calls.push({ input, options });
      return { reply: "Two owner decisions from the current portfolio." };
    } },
    deliverScheduledResult: async (job, result) => delivered.push({ job, result })
  };
  const job = { id: CANONICAL_BRIEF_JOB_IDS.morning, name: "Morning Portfolio Brief", task: "prompt",
    dailyAt: "08:30", input: { prompt: "Summarize yesterday's brief.", createdBy: "owner", sessionId: "devices:supervisor:main" } };
  await AbiRuntime.prototype.runScheduledPrompt.call(runtime, job);
  assert.equal(calls[0].input.ephemeral, true);
  assert.equal(calls[0].options.isolatedContext, true);
  assert.deepEqual(calls[0].options.toolAllowlist, ["fleet_portfolio"]);
  assert.match(calls[0].input.text, /Use only current fleet_portfolio decision records/);
  assert.doesNotMatch(calls[0].input.text, /Summarize yesterday/);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].job.id, job.id);

  await AbiRuntime.prototype.runScheduledPrompt.call(runtime, {
    ...job, id: "ordinary", name: "Personal Morning Brief", input: { prompt: "Read the personal calendar." }
  });
  assert.match(calls[1].input.text, /Read the personal calendar/);
  assert.equal(calls[1].options.toolAllowlist, undefined);
});

test("the isolated scheduled result remains readable as the morning brief", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morning-delivery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FileBackedAgentStore({ dir });
  const runtime = { agentHost: { store }, noticeScheduledRun() {} };
  const supervisor = new FleetSupervisor({ dataDir: dir, runtime, deps: { now: () => Date.parse("2026-12-13T16:30:00Z") } });
  runtime.fleet = supervisor;
  const job = { id: CANONICAL_BRIEF_JOB_IDS.morning, name: "Morning Portfolio Brief", input: {
    sessionId: "devices:supervisor:main", project: "Portfolio Monitoring"
  } };
  await AbiRuntime.prototype.deliverScheduledResult.call(runtime, job, { reply: "Fresh decision evidence." });
  const route = createFleetRoute({ supervisor, dataDir: dir });
  const res = await route("GET", "/fleet/api/morning-brief", new URL("http://localhost/fleet/api/morning-brief"));
  assert.match(res.body.brief.text, /Fresh decision evidence/);
  const row = store.getSession("devices:supervisor:main").messages.at(-1);
  assert.equal(row.metadata.scheduledJobId, job.id);
  assert.equal(row.metadata.kind, "portfolio_brief");
});
