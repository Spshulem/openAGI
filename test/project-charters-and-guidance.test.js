import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CHARTER_CADENCES,
  CHARTER_MODES,
  formatCharterHeaderForWorker,
  formatProjectChartersContext,
  inferCharterMode,
  normalizeProjectCharter
} from "../src/fleet/project-charters.js";
import { FleetStore } from "../src/fleet/store.js";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { supervisorOwnerGuidance } from "../src/owner-guidance.js";
import { DEFAULT_SUPERVISOR_SKILLS, seedSupervisorSkills } from "../src/supervisor-skills.js";
import { SkillRegistry } from "../src/skills.js";

function tmpDir(t, prefix = "openagi-charters-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("inferCharterMode honors explicit mode and infers continuous_iteration, milestone_ship, and ongoing_ops", () => {
  assert.deepEqual(CHARTER_MODES, ["continuous_iteration", "milestone_ship", "ongoing_ops"]);
  assert.deepEqual(CHARTER_CADENCES, ["daily", "weekly"]);

  assert.equal(inferCharterMode({ name: "AI-SEO", mode: "ongoing_ops" }), "ongoing_ops");
  assert.equal(inferCharterMode({ name: "AI-SEO", goal: "Rank #1 for product ops" }), "continuous_iteration");
  assert.equal(inferCharterMode({ name: "Paid Ads", strategy: "Ship 3 new creative variants weekly" }), "continuous_iteration");
  assert.equal(inferCharterMode({ name: "YouTube/Social", goal: "Compound organic growth" }), "continuous_iteration");
  assert.equal(inferCharterMode({ name: "Landing Pages", strategy: "Run conversion optimization experiments" }), "continuous_iteration");

  assert.equal(inferCharterMode({ name: "BB Recorder", goal: "Submit build to App Store review" }), "milestone_ship");
  assert.equal(inferCharterMode({ name: "Brex", goal: "Ship customer deliverables by Monday" }), "milestone_ship");
  assert.equal(inferCharterMode({ name: "Loopit", goal: "Fix call privacy bug and release" }), "milestone_ship");
  assert.equal(inferCharterMode({ name: "Paseo Migration", goal: "Finish workspace migration" }), "milestone_ship");

  assert.equal(inferCharterMode({ name: "PR & Session Triage", goal: "Keep queue tidy" }), "ongoing_ops");
  assert.equal(inferCharterMode({ name: "QA Backlog" }), "ongoing_ops");
});

test("normalizeProjectCharter merges safely, clamps/redacts secrets, handles null clear, and returns null when empty", () => {
  assert.equal(
    normalizeProjectCharter(undefined, { existing: null, fallbackGoal: "Just a plain goal", projectName: "Brex" }),
    null
  );
  assert.equal(
    normalizeProjectCharter({}, { existing: null, fallbackGoal: "Just a plain goal", projectName: "Brex" }),
    null
  );

  const created = normalizeProjectCharter(
    {
      strategy: `Iterate using API_KEY=supersecret123 and sk-proj-abcdefghijklmnop ${"x".repeat(900)}`,
      successCriteria: ["Top 3 for core keywords", "top 3 for core keywords", "Weekly published drafts", ...Array.from({ length: 10 }, (_, i) => `item ${i}`)],
      metrics: ["Organic clicks", "CTR", "Rankings", "x".repeat(180)],
      safeAutonomy: ["Draft blog PRs", "Refresh title tags"],
      approvalGates: ["Spend > $500", "Publish press releases"],
      cadence: "weekly",
      lastScorecardAt: "2026-12-09T12:00:00Z"
    },
    {
      existing: null,
      fallbackGoal: "Rank #1 for AI product ops with Bearer abcdefghijklmnop",
      projectName: "AI-SEO",
      nowIso: "2026-12-10T01:00:00.000Z"
    }
  );

  assert.ok(created);
  assert.equal(created.mode, "continuous_iteration");
  assert.equal(created.cadence, "weekly");
  assert.equal(created.lastScorecardAt, "2026-12-09T12:00:00.000Z");
  assert.equal(created.updatedAt, "2026-12-10T01:00:00.000Z");
  assert.ok(created.objective.includes("[redacted]"), "redacts secrets in objective");
  assert.ok(!created.objective.includes("abcdefghijklmnop"));
  assert.ok(created.strategy.includes("[redacted]"), "redacts secrets in strategy");
  assert.ok(!created.strategy.includes("supersecret123"));
  assert.ok(created.strategy.length <= 800, `strategy clamped (${created.strategy.length})`);
  assert.equal(created.successCriteria.length, 8, "capped at 8 items");
  assert.equal(created.successCriteria[0], "Top 3 for core keywords");
  assert.equal(created.successCriteria[1], "Weekly published drafts", "dedupes case-insensitively");
  assert.ok(created.metrics[3].length <= 120, `metric clamped (${created.metrics[3].length})`);

  // Incremental merge preserves existing fields
  const merged = normalizeProjectCharter(
    { cadence: "daily", metrics: ["Weekly impressions", "Organic signups"] },
    { existing: created, projectName: "AI-SEO", nowIso: "2026-12-10T02:00:00.000Z" }
  );
  assert.equal(merged.cadence, "daily");
  assert.deepEqual(merged.metrics, ["Weekly impressions", "Organic signups"]);
  assert.equal(merged.strategy, created.strategy);
  assert.deepEqual(merged.approvalGates, created.approvalGates);
  assert.equal(merged.updatedAt, "2026-12-10T02:00:00.000Z");

  // Explicit null clears charter
  assert.equal(normalizeProjectCharter(null, { existing: merged, projectName: "AI-SEO" }), null);
});

test("formatProjectChartersContext prioritizes pinned chartered projects, includes guidance note, and respects maxChars", () => {
  assert.equal(formatProjectChartersContext([]), "");
  assert.equal(formatProjectChartersContext([{ name: "Plain", pinned: true, goal: "No charter" }]), "");

  const projects = [
    {
      name: "Unpinned Ops",
      pinned: false,
      priority: "normal",
      charter: normalizeProjectCharter({
        mode: "ongoing_ops",
        objective: "Keep queues healthy",
        strategy: "Triage daily",
        metrics: ["Open queue age"],
        safeAutonomy: ["Close merged PR cards"],
        approvalGates: ["Prod restarts"],
        cadence: "daily"
      }, { projectName: "Unpinned Ops" })
    },
    {
      name: "AI-SEO",
      pinned: true,
      priority: "high",
      deadlineAt: "2026-12-20T17:00:00.000Z",
      charter: normalizeProjectCharter({
        mode: "continuous_iteration",
        objective: "Rank #1 for product operations AI",
        strategy: "Ship 3 evidence-backed page variants per week",
        metrics: ["Top-3 keywords", "Organic demos"],
        safeAutonomy: ["Draft pages & PRs", "Run GSC audits"],
        approvalGates: ["Production deploy"],
        cadence: "weekly"
      }, { projectName: "AI-SEO" })
    },
    {
      name: "Brex",
      pinned: true,
      priority: "asap",
      deadlineAt: "2026-12-12T17:00:00.000Z",
      charter: normalizeProjectCharter({
        mode: "milestone_ship",
        objective: "Ship Brex integration to production",
        strategy: "Exhaust safe engineering workarounds; only escalate Hard Red Lines",
        metrics: ["CI green", "Customer acceptance"],
        safeAutonomy: ["Fix tests & rebase"],
        approvalGates: ["Production merge"]
      }, { projectName: "Brex" })
    }
  ];

  const block = formatProjectChartersContext(projects);
  assert.match(block, /^\[Project Strategic Charters\]/);
  const brexIdx = block.indexOf("**Brex**");
  const seoIdx = block.indexOf("**AI-SEO**");
  const opsIdx = block.indexOf("**Unpinned Ops**");
  assert.ok(brexIdx > 0 && seoIdx > brexIdx && opsIdx > seoIdx, "pinned ASAP -> pinned high -> unpinned order");
  assert.match(block, /\*\*AI-SEO\*\* \[continuous_iteration \| high \| due 2026-12-20 \| weekly\]/);
  assert.match(block, /Goal: Rank #1 for product operations AI/);
  assert.match(block, /Strategy: Ship 3 evidence-backed page variants per week/);
  assert.match(block, /Metrics: Top-3 keywords, Organic demos/);
  assert.match(block, /Safe autonomy: Draft pages & PRs; Run GSC audits/);
  assert.match(block, /Gates: Production deploy/);
  assert.match(block, /fleet_organize_project/);

  const tight = formatProjectChartersContext(projects, { maxProjects: 2, maxChars: 420 });
  assert.ok(tight.length <= 420, `capped at maxChars (${tight.length})`);
  assert.ok(!tight.includes("Unpinned Ops"), "respects maxProjects/maxChars cap");
});

test("formatCharterHeaderForWorker produces concise <=700 char worker header or empty string", () => {
  assert.equal(formatCharterHeaderForWorker(null), "");
  assert.equal(formatCharterHeaderForWorker({ name: "Empty" }), "");

  const goalOnly = formatCharterHeaderForWorker({ name: "BB Recorder", goal: "Submit v2.1 to App Store review" });
  assert.match(goalOnly, /^\[Project Charter: BB Recorder \(milestone_ship\)\]/);
  assert.match(goalOnly, /Goal: Submit v2\.1 to App Store review/);

  const full = formatCharterHeaderForWorker({
    name: "Paid Ads",
    charter: {
      mode: "continuous_iteration",
      objective: "Cut CAC below $450 while scaling spend",
      successCriteria: ["3 fresh ad variants tested weekly", "CAC <= $450 for 14 days"],
      strategy: "Pause losers fast, double down on winning hooks, never stop at flat numbers",
      metrics: ["CAC", "ROAS", "Qualified demos"],
      safeAutonomy: ["Draft ad copy variants", "Pull performance scorecards"],
      approvalGates: ["Increase daily budget > 20%", "Launch new paid channel"]
    }
  });
  assert.match(full, /^\[Project Charter: Paid Ads \(continuous_iteration\)\]/);
  assert.match(full, /Goal: Cut CAC below \$450/);
  assert.match(full, /Success criteria:/);
  assert.match(full, /Strategy:/);
  assert.match(full, /Metrics: CAC, ROAS, Qualified demos/);
  assert.match(full, /Safe autonomy:/);
  assert.match(full, /Hard approval gates:/);
  assert.ok(full.length <= 700, `worker header bounded <= 700 (${full.length})`);
});

test("FleetStore.upsertProject persists charters across reload and keeps project.goal and charter.objective synced", (t) => {
  const dir = tmpDir(t);
  let clock = Date.parse("2026-12-10T05:00:00.000Z");
  const store = new FleetStore({ dir, now: () => clock });

  // 1. Plain goal without charter stays charter: null
  const p1 = store.upsertProject({ name: "AI-SEO", pinned: true, priority: "high", goal: "Rank #1 for product ops" });
  assert.equal(p1.goal, "Rank #1 for product ops");
  assert.equal(p1.charter, null);

  // 2. Adding charter inherits existing goal into charter.objective
  clock += 60_000;
  const p2 = store.upsertProject({
    name: "AI-SEO",
    charter: {
      strategy: "Ship weekly programmatic comparison pages and measure GSC deltas",
      metrics: ["Impressions", "Top-3 keywords"],
      safeAutonomy: ["Draft PRs", "Update meta tags"],
      approvalGates: ["Deploy to prod"],
      cadence: "weekly"
    }
  });
  assert.equal(p2.charter.mode, "continuous_iteration");
  assert.equal(p2.charter.objective, "Rank #1 for product ops");
  assert.equal(p2.goal, "Rank #1 for product ops");
  assert.equal(p2.charter.cadence, "weekly");

  // 3. Updating goal syncs charter.objective
  clock += 60_000;
  const p3 = store.upsertProject({ name: "AI-SEO", goal: "Rank #1 for AI product ops & customer interviews" });
  assert.equal(p3.goal, "Rank #1 for AI product ops & customer interviews");
  assert.equal(p3.charter.objective, "Rank #1 for AI product ops & customer interviews");
  assert.equal(p3.charter.cadence, "weekly", "keeps untouched charter fields");

  // 4. Updating charter.objective syncs project.goal
  clock += 60_000;
  const p4 = store.upsertProject({ name: "AI-SEO", charter: { objective: "Dominate top-3 organic rankings" } });
  assert.equal(p4.charter.objective, "Dominate top-3 organic rankings");
  assert.equal(p4.goal, "Dominate top-3 organic rankings");

  // 5. Persists identically across reload
  const reloaded = new FleetStore({ dir, now: () => clock + 120_000 });
  const org = reloaded.organization();
  const saved = org.projects.find((p) => p.name === "AI-SEO");
  assert.ok(saved?.charter);
  assert.equal(saved.charter.objective, "Dominate top-3 organic rankings");
  assert.equal(saved.charter.mode, "continuous_iteration");
  assert.equal(saved.charter.updatedAt, p4.charter.updatedAt, "reload does not clobber charter.updatedAt");

  // 6. Explicit charter: null clears charter cleanly
  const cleared = reloaded.upsertProject({ name: "AI-SEO", charter: null });
  assert.equal(cleared.charter, null);
  assert.equal(cleared.goal, "Dominate top-3 organic rankings");
});

test("buildCanonicalPortfolio exposes charter on every project", () => {
  const seoCharter = normalizeProjectCharter({
    mode: "continuous_iteration",
    objective: "Rank #1",
    strategy: "Ship 3 variants/wk",
    cadence: "weekly"
  }, { projectName: "AI-SEO" });

  const portfolio = buildCanonicalPortfolio({
    snapshot: {
      at: "2026-12-10T05:00:00.000Z",
      threads: [
        {
          key: "paseo:srv.misc",
          title: "Random fix",
          workspace: "other-repo",
          state: "running",
          lastActivityAt: "2026-12-10T04:55:00.000Z"
        }
      ]
    },
    organization: {
      projects: [
        { id: "ai-seo", name: "AI-SEO", pinned: true, priority: "high", goal: "Rank #1", charter: seoCharter },
        { id: "brex", name: "Brex", pinned: true, priority: "asap", goal: "Ship Brex", charter: null }
      ],
      threadAssignments: {},
      projectAliases: {}
    }
  });

  const seo = portfolio.projects.find((p) => p.name === "AI-SEO");
  const brex = portfolio.projects.find((p) => p.name === "Brex");
  const other = portfolio.projects.find((p) => p.name === "other-repo");
  assert.deepEqual(seo?.charter, seoCharter);
  assert.equal(brex?.charter, null);
  assert.equal(other?.charter, null);
});

test("fleet_organize_project saves charters via nested or shorthand fields, prepares approval args, and lists compact charters", async (t) => {
  const dir = tmpDir(t);
  const store = new FleetStore({ dir });
  const supervisor = {
    getState: () => ({ organization: store.organization() }),
    getOrganization: () => store.organization(),
    upsertProject: (input) => {
      const project = store.upsertProject(input);
      return { project, organization: store.organization() };
    },
    upsertProjects: (items) => {
      const projects = items.map((item) => store.upsertProject(item));
      return { projects, organization: store.organization() };
    },
    deleteProject: (id) => ({ deleted: store.deleteProject(id), organization: store.organization() }),
    organizeThread: (key, opts) => ({ assignment: store.assignThread(key, opts), organization: store.organization() })
  };

  const registry = new ToolRegistry();
  registerFleetTools(registry, supervisor);
  const tool = registry.tools.get("fleet_organize_project");
  assert.ok(tool);

  // Check prepareApprovalArgs, approvalDedupeKey, and summarize with shorthand charter fields
  const prepared = await tool.prepareApprovalArgs({
    action: "upsert_project",
    project: "Paid Ads",
    pinned: true,
    priority: "high",
    goal: "Scale qualified demos at <=$450 CAC",
    mode: "continuous_iteration",
    strategy: "Test 3 creative hooks/wk and cut losers fast",
    metrics: ["CAC", "ROAS"],
    safeAutonomy: ["Draft creative variants"],
    approvalGates: ["Budget increase >20%"],
    cadence: "weekly"
  });
  assert.equal(prepared.charter.mode, "continuous_iteration");
  assert.equal(prepared.charter.cadence, "weekly");
  assert.deepEqual(prepared.charter.metrics, ["CAC", "ROAS"]);
  assert.match(tool.summarize(prepared), /charter: continuous_iteration/);
  const dedupeA = tool.approvalDedupeKey(prepared, { sessionId: "s1" });
  const dedupeB = tool.approvalDedupeKey({ ...prepared, charter: { ...prepared.charter, cadence: "daily" } }, { sessionId: "s1" });
  assert.notEqual(dedupeA, dedupeB, "approvalDedupeKey changes when charter changes");

  // Invoke upsert_project (nested charter)
  const singleRes = await registry.invoke("fleet_organize_project", {
    action: "upsert_project",
    project: "AI-SEO",
    pinned: true,
    priority: "high",
    charter: {
      mode: "continuous_iteration",
      objective: "Rank #1 for AI product ops",
      strategy: "Publish weekly comparison pages and iterate on CTR",
      successCriteria: ["Top 3 for 5 target keywords"],
      metrics: ["Organic clicks", "CTR"],
      safeAutonomy: ["Draft PRs"],
      approvalGates: ["Prod deploy"],
      cadence: "weekly"
    }
  }, { __confirmed: true });
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.result.project.charter.mode, "continuous_iteration");
  assert.equal(singleRes.result.project.goal, "Rank #1 for AI product ops");

  // Invoke upsert_projects (batch with shorthand charter fields)
  const batchRes = await registry.invoke("fleet_organize_project", {
    action: "upsert_projects",
    projects: [
      {
        project: "Paid Ads",
        pinned: true,
        priority: "high",
        mode: "continuous_iteration",
        strategy: "Weekly creative iteration",
        metrics: ["CAC", "ROAS"],
        cadence: "weekly"
      },
      {
        project: "BB Recorder",
        pinned: true,
        priority: "asap",
        goal: "Ship App Store review build",
        mode: "milestone_ship",
        approvalGates: ["App Store submission"]
      }
    ]
  }, { __confirmed: true });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.result.savedCount, 2);

  // list_projects returns compact charter details
  const listRes = await registry.invoke("fleet_organize_project", { action: "list_projects" }, { __confirmed: true });
  assert.equal(listRes.ok, true);
  const seoListed = listRes.result.pinnedProjects.find((p) => p.name === "AI-SEO");
  const adsListed = listRes.result.projects.find((p) => p.name === "Paid Ads");
  const recListed = listRes.result.projects.find((p) => p.name === "BB Recorder");
  assert.equal(seoListed?.charter?.mode, "continuous_iteration");
  assert.deepEqual(seoListed?.charter?.metrics, ["Organic clicks", "CTR"]);
  assert.equal(adsListed?.charter?.cadence, "weekly");
  assert.equal(recListed?.charter?.mode, "milestone_ship");
  assert.deepEqual(recListed?.charter?.approvalGates, ["App Store submission"]);
});

test("POST /fleet/api/projects passes charter and shorthand fields through and validates enums", async (t) => {
  const dir = tmpDir(t);
  const store = new FleetStore({ dir });
  const received = [];
  const supervisor = {
    getState: () => ({ organization: store.organization() }),
    getOrganization: () => store.organization(),
    upsertProject: async (input) => {
      received.push({ kind: "single", input });
      const project = store.upsertProject(input);
      return { project, organization: store.organization() };
    },
    upsertProjects: async (items) => {
      received.push({ kind: "batch", items });
      const projects = items.map((item) => store.upsertProject(item));
      return { projects, organization: store.organization() };
    }
  };

  const handler = createFleetRoute({ supervisor, dataDir: dir });
  const postProjects = (payload) => handler(
    "POST",
    "/fleet/api/projects",
    new URL("http://127.0.0.1/fleet/api/projects"),
    async () => payload
  );

  // Single project with shorthand fields
  const r1 = await postProjects({
    name: "YouTube/Social",
    pinned: true,
    mode: "continuous_iteration",
    strategy: "Publish 2 shorts per week and iterate thumbnails",
    metrics: ["Views", "Retention"],
    cadence: "weekly"
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.project.charter.mode, "continuous_iteration");
  assert.equal(r1.body.project.charter.cadence, "weekly");
  assert.equal(received[0].kind, "single");
  assert.equal(received[0].input.charter.mode, "continuous_iteration");

  // Batch projects with nested charter
  const r2 = await postProjects({
    projects: [
      {
        name: "Brex",
        pinned: true,
        priority: "asap",
        charter: {
          mode: "milestone_ship",
          objective: "Ship Brex deliverable",
          approvalGates: ["Prod deploy"]
        }
      }
    ]
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.projects[0].charter.mode, "milestone_ship");
  assert.equal(received[1].kind, "batch");
  assert.equal(received[1].items[0].charter.objective, "Ship Brex deliverable");

  // Invalid mode returns 400
  const bad = await postProjects({ name: "Bad", mode: "not_a_mode" });
  assert.equal(bad.status, 400);
});

test("supervisorOwnerGuidance injects [Project Strategic Charters] from fleetSupervisor store or getState", (t) => {
  const dir = tmpDir(t);
  const store = new FleetStore({ dir });
  store.upsertProject({
    name: "AI-SEO",
    pinned: true,
    priority: "high",
    goal: "Rank #1 for product ops",
    charter: {
      mode: "continuous_iteration",
      strategy: "Ship weekly pages and measure rankings",
      metrics: ["Organic clicks"],
      safeAutonomy: ["Draft PRs"],
      approvalGates: ["Deploy"],
      cadence: "weekly"
    }
  });

  // Via runtime.fleetSupervisor.store.state.organization.projects
  const fromStore = supervisorOwnerGuidance({ fleetSupervisor: { store } });
  assert.match(fromStore.text, /\[Project Strategic Charters\]/);
  assert.match(fromStore.text, /\*\*AI-SEO\*\* \[continuous_iteration \| high \| weekly\]/);
  assert.match(fromStore.text, /fleet_organize_project/);

  // Via runtime.fleetSupervisor.getState().organization.projects
  const fromGetState = supervisorOwnerGuidance({
    fleetSupervisor: { getState: () => ({ organization: store.organization() }) }
  });
  assert.match(fromGetState.text, /\[Project Strategic Charters\]/);
  assert.match(fromGetState.text, /AI-SEO/);

  // Ordinary non-supervisor turn (includeSkills: false) stays free of supervisor-only blocks
  const ordinary = supervisorOwnerGuidance({ fleetSupervisor: { store } }, { includeSkills: false });
  assert.equal(ordinary.text, "");
});

test("DEFAULT_SUPERVISOR_SKILLS includes supervisor-strategic-management and seeds cleanly", (t) => {
  const names = DEFAULT_SUPERVISOR_SKILLS.map((s) => s.name);
  assert.equal(DEFAULT_SUPERVISOR_SKILLS.length, 5);
  assert.ok(names.includes("supervisor-strategic-management"));
  assert.ok(names.includes("supervisor-onboarding"));

  const strategic = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-strategic-management");
  assert.match(strategic.instructions, /Project Charter/);
  assert.match(strategic.instructions, /continuous_iteration/);
  assert.match(strategic.instructions, /Tested \/ Shipped \/ Improved \/ Regressed \/ Next Iteration/);
  assert.match(strategic.instructions, /milestone_ship/);
  assert.match(strategic.instructions, /I pinged it/);
  assert.match(strategic.instructions, /fleet_organize_project/);

  const dir = tmpDir(t);
  const skills = new SkillRegistry({ dirs: [path.join(dir, "skills")] });
  const report = seedSupervisorSkills(dir, { skillsRegistry: skills });
  assert.equal(report.length, 5);
  assert.equal(skills.has("supervisor-strategic-management"), true);
  assert.equal(skills.has("supervisor-onboarding"), true);
});
