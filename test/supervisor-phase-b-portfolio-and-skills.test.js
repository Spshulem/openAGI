import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCanonicalPortfolio, normalizeProjectKey, reconcileOrphanedDecisions } from "../src/fleet/portfolio.js";
import { DEFAULT_SUPERVISOR_SKILLS, seedSupervisorSkills } from "../src/supervisor-skills.js";
import { SkillRegistry } from "../src/skills.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";

test("Phase B.1: buildCanonicalPortfolio merges case-variant projects and detects orphaned needs-human threads", () => {
  assert.equal(normalizeProjectKey("BuildBetter"), "buildbetter");
  assert.equal(normalizeProjectKey("openAGI"), "openagi");

  const portfolio = buildCanonicalPortfolio({
    snapshot: {
      at: "2026-11-30T01:00:00.000Z",
      threads: [
        {
          key: "paseo:s1.appfolio",
          title: "AppFolio Rubric Expectations Review",
          repo: "buildbetter-app/buildbetter",
          state: "needs-human",
          reason: "agent asks: approval",
          pr: { ref: "buildbetter-app/buildbetter#10287", state: "MERGED", mergedAt: "2026-11-20T06:46:58.000Z" },
          lastAgentAt: "2026-11-29T17:39:38.000Z",
          lastAgentText: "Standing by on your choice (A, B, or C) past PR #10571."
        },
        {
          key: "paseo:s1.bob",
          title: "BoB Attio sync",
          repo: "buildbetter-app/buildbetter",
          state: "ready-needs-human",
          reason: "only a human approval left",
          pr: { ref: "buildbetter-app/buildbetter#10699", state: "OPEN" },
          lastActivityAt: "2026-11-29T23:30:00.000Z"
        },
        {
          key: "paseo:s1.muted",
          title: "Muted thread",
          repo: "buildbetter-app/buildbetter",
          state: "needs-human",
          reason: "agent asks: decision"
        },
        {
          key: "paseo:s1.openagi",
          title: "OpenAGI iPhone composer",
          repo: "Spshulem/openAGI",
          state: "running",
          lastActivityAt: "2026-11-30T00:50:00.000Z"
        }
      ]
    },
    openQuestions: [
      { id: "fq_bob", status: "open", kind: "ready", threadKey: "paseo:s1.bob", title: "buildbetter #10699 ready", prRef: "buildbetter-app/buildbetter#10699" }
    ],
    activeWorkItems: [
      { id: "tw_1", project: "BuildBetter", goal: "Ship AppFolio Rev 7", permittedNudges: "resume_owner", owner: { threadKey: "paseo:s1.appfolio" } },
      { id: "tw_2", project: "buildbetter", goal: "Ship BoB Attio", permittedNudges: "propose_only", owner: { threadKey: null } },
      { id: "tw_3", project: "OpenAGI", goal: "Ship Supervisor v2", permittedNudges: "resume_owner", owner: { threadKey: "paseo:s1.openagi" } }
    ],
    muted: { "paseo:s1.muted": { at: "2026-11-29T00:00:00.000Z" } }
  });

  assert.equal(portfolio.totals.projects, 2, "BuildBetter/buildbetter and OpenAGI/openAGI collapse to 2 projects");
  assert.equal(portfolio.totals.orphanedNeedsHuman, 1, "AppFolio is flagged orphaned; muted thread is ignored");
  assert.equal(portfolio.orphanedDecisions[0].threadKey, "paseo:s1.appfolio");
  assert.equal(portfolio.totals.activeWorkItems, 3);
  assert.equal(portfolio.totals.activeWorkUnowned, 1);

  const bb = portfolio.projects.find((p) => p.id === "buildbetter");
  assert.ok(bb);
  assert.equal(bb.name, "BuildBetter");
  assert.equal(bb.counts.needsYou, 1);
  assert.equal(bb.counts.orphanedNeedsHuman, 1);
  assert.equal(bb.counts.activeWork, 2);
});

test("Phase B.2: reconcileOrphanedDecisions re-surfaces invalidly review-closed post-merge asks while respecting owner dismissals", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-rec-"));
  try {
    const now = Date.parse("2026-11-30T01:00:00.000Z");
    const store = new FleetStore({ dir, now: () => now });

    // Record a snapshot with 2 unmuted needs-human threads:
    // 1) appfolio: falsely review-closed citing an old merged PR while agent asked AFTER merge
    // 2) dismissedThread: explicitly dismissed by owner AFTER agent's last message
    store.recordSnapshot({
      at: new Date(now).toISOString(),
      threads: [
        {
          key: "paseo:s1.appfolio",
          title: "AppFolio Rubric Review",
          repo: "buildbetter-app/buildbetter",
          state: "needs-human",
          reason: "agent asks: approval",
          pr: { ref: "buildbetter-app/buildbetter#10287", state: "MERGED", mergedAt: "2026-11-20T06:46:58.000Z" },
          lastAgentAt: "2026-11-29T17:39:38.000Z",
          lastAgentText: "Standing by on your choice (A, B, or C) for staging/v1.307.0-rc.0."
        },
        {
          key: "paseo:s1.dismissed",
          title: "Already dismissed thread",
          repo: "buildbetter-app/buildbetter",
          state: "needs-human",
          reason: "agent asks: decision",
          lastAgentAt: "2026-11-29T10:00:00.000Z",
          lastAgentText: "Want me to refactor?"
        }
      ]
    });

    // Simulate invalid review-close on appfolio
    const oldAppfolioQ = store.upsertQuestion({
      dedupeKey: "ask:paseo:s1.appfolio",
      threadKey: "paseo:s1.appfolio",
      kind: "agent-ask",
      prRef: "buildbetter-app/buildbetter#10287",
      title: "AppFolio old",
      body: "Choose A, B, or C",
      options: ["A", "B", "C"],
      agentAskedAt: "2026-11-29T17:39:38.000Z"
    });
    store.closeByReview(oldAppfolioQ.id, { category: "stale", reason: "PR #10287 merged on Nov 20" });

    // Simulate explicit owner dismissal on dismissedThread AFTER agent's ask
    const oldDismissedQ = store.upsertQuestion({
      dedupeKey: "ask:paseo:s1.dismissed",
      threadKey: "paseo:s1.dismissed",
      kind: "agent-ask",
      title: "Refactor?",
      body: "Want me to refactor?",
      options: ["Yes", "No"],
      agentAskedAt: "2026-11-29T10:00:00.000Z"
    });
    store.dismissQuestion(oldDismissedQ.id);

    assert.equal(store.openQuestions().length, 0);
    const result = reconcileOrphanedDecisions({ store }, { now });
    assert.equal(result.surfaced.length, 1);
    assert.equal(result.surfaced[0].threadKey, "paseo:s1.appfolio");
    assert.equal(store.openQuestions().length, 1);
    assert.equal(store.openQuestions()[0].threadKey, "paseo:s1.appfolio");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase B.3: seedSupervisorSkills creates editable starter skills and preserves user edits on re-seed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-skills-"));
  try {
    const skills = new SkillRegistry({ dirs: [path.join(dir, "skills")] });
    const first = seedSupervisorSkills(dir, { skillsRegistry: skills });
    assert.equal(first.length, DEFAULT_SUPERVISOR_SKILLS.length);
    assert.ok(first.every((r) => r.status === "created" && r.exists === true));
    assert.equal(skills.has("supervisor-briefing"), true);
    assert.equal(skills.has("supervisor-merge-review"), true);
    assert.equal(skills.has("supervisor-follow-through"), true);

    // Edit one skill as a user and re-seed with overwrite=false: user edit MUST be preserved
    const mergeSkillPath = path.join(dir, "skills", "supervisor-merge-review", "SKILL.md");
    const customContent = "---\nname: supervisor-merge-review\ndescription: \"Custom user merge policy\"\n---\nAlways ask me before merging.\n";
    fs.writeFileSync(mergeSkillPath, customContent, "utf8");
    skills.reload();

    const second = seedSupervisorSkills(dir, { skillsRegistry: skills, overwrite: false });
    assert.ok(second.every((r) => r.status === "kept"));
    assert.equal(fs.readFileSync(mergeSkillPath, "utf8"), customContent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase B.4: GET /fleet/api/portfolio, fleet_portfolio tool, and defaultPermittedNudges work end-to-end", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-api-"));
  try {
    const store = new FleetStore({ dir });
    const sup = new FleetSupervisor({ dataDir: dir, store, config: { paseo: { enabled: false } } });
    store.recordSnapshot({
      at: new Date().toISOString(),
      threads: [{
        key: "paseo:s1.t1",
        title: "BB Recorder release",
        repo: "buildbetter-app/bb-recorder",
        state: "running",
        lastActivityAt: new Date().toISOString()
      }]
    });

    // Enable defaultPermittedNudges = resume_owner via preferences tool
    const registry = new ToolRegistry();
    registry.pendingActions = new PendingActionStore({ dir });
    registerFleetTools(registry, sup);
    const owner = ownerPrincipal("owner", "owner");
    const prefRes = await registry.invoke(
      "fleet_preferences",
      { defaultPermittedNudges: "resume_owner", followupReminderHours: 12 },
      { __owner: owner, __turn: { untrusted: false, intent: "update default nudges and reminder hours", supervisorAutoApprove: true } }
    );
    assert.equal(prefRes.ok, true);
    assert.equal(prefRes.result.preferences.defaultPermittedNudges, "resume_owner");
    assert.equal(prefRes.result.preferences.followupReminderHours, 12);

    // Newly tracked Active Work item inherits defaultPermittedNudges = resume_owner
    const tracked = sup.trackWork({ project: "bb-recorder", goal: "Submit iOS build to App Review" });
    assert.equal(tracked.item.permittedNudges, "resume_owner");

    // fleet_portfolio tool returns canonical portfolio
    const portRes = await registry.invoke("fleet_portfolio", {}, {});
    assert.equal(portRes.ok, true);
    assert.equal(portRes.result.totals.projects, 1);
    assert.equal(portRes.result.projects[0].id, "bb-recorder");
    assert.equal(portRes.result.projects[0].counts.activeWork, 1);

    // HTTP route GET /fleet/api/portfolio works
    const route = createFleetRoute({ supervisor: sup });
    const httpRes = await route("GET", "/fleet/api/portfolio", new URL("http://127.0.0.1/fleet/api/portfolio"), async () => ({}));
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.totals.projects, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
