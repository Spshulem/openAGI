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
import { createFleetCapability } from "../src/fleet/remote.js";
import { createNotifier } from "../src/fleet/notify.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { createDurableRuntime } from "../src/abi-runtime.js";
import { registerFleetTools, fleetStatus } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";

test("Phase B.1: buildCanonicalPortfolio merges case-variant projects and detects orphaned needs-human threads", () => {
  assert.equal(normalizeProjectKey("BuildBetter"), "buildbetter");
  assert.equal(normalizeProjectKey("openAGI"), "openagi");

  const portfolio = buildCanonicalPortfolio({
    // The scan's own time: an ask the agent left over a week ago is stale,
    // not orphaned, so the wall clock must not age this one.
    now: Date.parse("2026-11-30T01:00:00.000Z"),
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

test("Phase B.5: mute expiry, lastOwnerAt, projectAliases, multi-project grouped questions, card actions, queued reconcile answers, remote params, and runtime skill seeding", async (t) => {
  const now = Date.parse("2026-11-30T02:00:00.000Z");

  // 1. Expired mute no longer suppresses orphan; projectAliases unify buckets + filter;
  //    grouped question attaches to every affected project while totals.needsYou stays deduplicated.
  const portfolio = buildCanonicalPortfolio({
    now,
    organization: {
      projects: [{ id: "recorder", name: "Recorder" }],
      projectAliases: { "bb-recorder": "Recorder" },
      threadAssignments: {}
    },
    muted: {
      "paseo:s1.expired-mute": "2026-11-29T00:00:00.000Z",
      "paseo:s1.active-mute": "2026-12-01T00:00:00.000Z"
    },
    snapshot: {
      at: "2026-11-30T01:55:00.000Z",
      threads: [
        {
          key: "paseo:s1.expired-mute",
          title: "Expired mute ask",
          repo: "buildbetter-app/bb-recorder",
          state: "needs-human",
          lastAgentAt: "2026-11-30T01:00:00.000Z"
        },
        {
          key: "paseo:s1.active-mute",
          title: "Actively muted ask",
          repo: "buildbetter-app/bb-recorder",
          state: "needs-human",
          lastAgentAt: "2026-11-30T01:00:00.000Z"
        },
        {
          key: "paseo:s1.grp-a",
          title: "Grouped A",
          repo: "buildbetter-app/buildbetter",
          state: "needs-human"
        },
        {
          key: "paseo:s1.grp-b",
          title: "Grouped B",
          repo: "Spshulem/openAGI",
          state: "needs-human"
        }
      ]
    },
    openQuestions: [
      {
        id: "q_grouped",
        status: "open",
        kind: "agent-ask",
        title: "Shared rate limit question",
        threadKey: "paseo:s1.grp-a",
        threadKeys: ["paseo:s1.grp-a", "paseo:s1.grp-b"]
      }
    ],
    activeWorkItems: [
      { id: "aw_rec", project: "Recorder", goal: "Ship Recorder release", state: "active", owner: { threadKey: "paseo:s1.expired-mute" } }
    ]
  });

  // Recorder alias merges bb-recorder threads + Recorder active work
  const recBucket = portfolio.projects.find((p) => p.id === "recorder");
  assert.ok(recBucket, "bb-recorder should collapse into aliased Recorder bucket");
  assert.equal(recBucket.counts.total, 2);
  assert.equal(recBucket.counts.activeWork, 1);
  assert.equal(recBucket.counts.orphanedNeedsHuman, 1, "expired mute must surface while active mute stays hidden");
  assert.equal(recBucket.orphanedDecisions[0].threadKey, "paseo:s1.expired-mute");

  // Grouped question visible in BOTH buildbetter AND openagi, while global totals.needsYou == 1
  const bbBucket = portfolio.projects.find((p) => p.id === "buildbetter");
  const oaBucket = portfolio.projects.find((p) => p.id === "openagi");
  assert.equal(bbBucket.openQuestions.length, 1);
  assert.equal(oaBucket.openQuestions.length, 1);
  assert.equal(portfolio.totals.needsYou, 1);

  // Project filter resolves alias AND retains grouped question in second project
  const filteredAlias = buildCanonicalPortfolio({
    now,
    projectFilter: "bb-recorder",
    organization: { projectAliases: { "bb-recorder": "Recorder" }, projects: [], threadAssignments: {} },
    snapshot: { at: "2026-11-30T01:55:00.000Z", threads: [{ key: "paseo:s1.r1", repo: "buildbetter-app/bb-recorder", state: "running" }] }
  });
  assert.equal(filteredAlias.projects.length, 1);
  assert.equal(filteredAlias.projects[0].id, "recorder");

  // 2. reconcileOrphanedDecisions respects snapshot lastOwnerAt, uses open_chat/defer options,
  //    and queued answers to reconciled asks survive deliverQueuedAnswers.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-reconcile2-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const delivered = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    now: () => now,
    config: { paseo: { enabled: false } }
  });
    sup.executor.deliver = async ({ thread, message }) => {
      delivered.push({ key: thread.key, message });
      return { status: "sent", route: "paseo-send" };
    };
    const store = sup.store;
    store.state.muted["paseo:s1.expired"] = "2026-11-29T00:00:00.000Z";
    store.recordSnapshot({
      at: new Date(now).toISOString(),
      threads: [
        {
          key: "paseo:s1.owner-replied",
          title: "Owner replied directly",
          repo: "Spshulem/openAGI",
          state: "needs-human",
          lastAgentAt: "2026-11-30T01:00:00.000Z",
          lastOwnerAt: "2026-11-30T01:15:00.000Z"
        },
        {
          key: "paseo:s1.expired",
          title: "Expired mute waiting",
          repo: "Spshulem/openAGI",
          state: "needs-human",
          lastAgentAt: "2026-11-30T01:00:00.000Z",
          lastAgentText: "Please confirm whether to proceed."
        }
      ]
    });
    const res = reconcileOrphanedDecisions(sup, { now });
    assert.deepEqual(res.surfaced.map((s) => s.threadKey), ["paseo:s1.expired"]);

    // Verify card actions map cleanly to open_chat + defer (never sending Review in chat/Defer to agent)
    const cards = sup.getState().cards ?? [];
    const card = cards.find((c) => c.threadKey === "paseo:s1.expired");
    assert.ok(card);
    assert.equal(card.primaryAction?.op, "open_chat");
    assert.equal(card.secondaryAction?.op, "defer");
    assert.equal(card.secondaryAction?.value, null, "Later snoozes; it carries no dismiss value");

    // Queue an owner answer for the reconciled question and verify deliverQueuedAnswers delivers it
    // even though asked set does not contain reconcile:... keys.
    const q = store.openQuestions()[0];
    store.queueAnswer(q.id, "Yes, proceed", "Owner says: Yes, proceed");
    const byKey = new Map([[
      "paseo:s1.expired",
      {
        key: "paseo:s1.expired",
        kind: "paseo",
        serverId: "s1",
        agentId: "expired",
        title: "Expired mute waiting",
        lastAgentAt: "2026-11-30T01:00:00.000Z"
      }
    ]]);
    sup.probeDelivery = async () => ({ paseo: true });
    await sup.deliverQueuedAnswers({
      byKey,
      started: now + 60_000,
      cappedKinds: new Set(),
      asked: new Set(),
      decided: new Set(["paseo:s1.expired"]),
      sourceUnknown: () => false
    });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].key, "paseo:s1.expired");

    // 3. Remote fleet capability forwards project and limit query params for /fleet/api/portfolio
    const cap = createFleetCapability(sup);
    const capRes = await cap.invoke("request", {
      method: "GET",
      path: "/fleet/api/portfolio",
      body: { project: "nonexistent-project", limit: 1 }
    });
    assert.equal(capRes.response.status, 200);
    assert.equal(capRes.response.body.projects.length, 0);
    assert.equal(capRes.response.body.totals.projects, 0);

    // 4. createDurableRuntime({ seedSupervisorSkills: true }) (as called by boot.js) seeds & loads starter skills
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-rt-"));
    const rt = createDurableRuntime({ dataDir: runtimeDir, fleet: false, seedSupervisorSkills: true });
    await rt.observations?.init?.().catch(() => {});
    t.after(async () => {
      await rt.close?.();
      await rt.mcp?.disconnectAll?.();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    });
    for (const spec of DEFAULT_SUPERVISOR_SKILLS) {
      assert.ok(rt.skills.skills.has(spec.name), `runtime should auto-seed and load ${spec.name}`);
    }
});

test("Phase B.6: remote fleet_status sync fallback, exclude informational completions, preserve PR closure timestamps, include deferred threads, and notify recovered questions", async (t) => {
  const now = Date.parse("2026-11-30T03:00:00.000Z");

  // 1. RemoteFleetSupervisor-shaped async/rejecting getPortfolio() never leaks unhandled rejections
  //    and fleetStatus still builds portfolioSummary synchronously from cached state.
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const remoteLike = {
    getState: () => ({
      mode: "auto",
      running: false,
      snapshot: {
        at: "2026-11-30T02:55:00.000Z",
        threads: [{ key: "paseo:s1.r1", title: "Remote job", repo: "Spshulem/openAGI", state: "running" }]
      },
      questions: []
    }),
    getPortfolio: async () => { throw new Error("remote computer offline"); }
  };
  const statusRes = fleetStatus(remoteLike);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unhandled, null, "remote getPortfolio rejection must never become unhandledRejection");
  assert.equal(statusRes.portfolioSummary?.totals?.projects, 1);
  assert.equal(statusRes.portfolioSummary?.projects?.[0]?.running, 1);

  // 2. Informational completed questions ("Got it") are excluded from needsYou and openQuestions
  const completedPortfolio = buildCanonicalPortfolio({
    now,
    snapshot: {
      at: "2026-11-30T02:55:00.000Z",
      threads: [{ key: "paseo:s1.done1", title: "Finished task", repo: "Spshulem/openAGI", state: "done" }]
    },
    openQuestions: [
      { id: "q_info", status: "open", kind: "completed", title: "Finished task", options: ["Got it"], threadKey: "paseo:s1.done1" },
      { id: "q_unattached_info", status: "open", kind: "completed", title: "Done PR", options: ["Got it"], prRef: "Spshulem/openAGI#1" }
    ]
  });
  assert.equal(completedPortfolio.totals.needsYou, 0);
  assert.equal(completedPortfolio.projects[0].counts.needsYou, 0);
  assert.equal(completedPortfolio.projects[0].openQuestions.length, 0);

  // 3. Deferred sessions in lastThreads are included in getPortfolio() even when snapshot is capped,
  //    AND pre-merge review holds with mergedAt (or missing mergedAt) are NOT invalidated.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-p6-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({
    dataDir: dir,
    now: () => now,
    config: { paseo: { enabled: false } }
  });
  sup.store.recordSnapshot({
    at: "2026-11-30T02:55:00.000Z",
    threads: [
      {
        key: "paseo:s1.scanned",
        title: "Scanned PR ask",
        repo: "buildbetter-app/buildbetter",
        state: "needs-human",
        lastAgentAt: "2026-11-30T00:00:00.000Z",
        pr: { ref: "buildbetter-app/buildbetter#99", state: "MERGED", mergedAt: "2026-11-30T01:00:00.000Z", closedAt: "2026-11-30T01:00:00.000Z" }
      }
    ]
  });
  // Review correctly closed an 00:00 ask citing the 01:00 merge -> hold MUST remain valid
  sup.store.state.questions.push({
    id: "q_valid_close",
    status: "resolved",
    resolvedBy: "review",
    reviewReason: "PR #99 merged at 01:00",
    reviewedAt: "2026-11-30T01:30:00.000Z",
    agentAskedAt: "2026-11-30T00:00:00.000Z",
    threadKey: "paseo:s1.scanned"
  });
  const recValid = reconcileOrphanedDecisions(sup, { now });
  assert.equal(recValid.surfaced.length, 0, "pre-merge ask closed after PR merge must remain held");

  // Deferred thread in another project sitting in lastThreads must still appear in getPortfolio()
  sup.lastThreads = new Map([
    ["paseo:s1.scanned", { key: "paseo:s1.scanned", repo: "buildbetter-app/buildbetter", agentStatus: "idle" }],
    ["paseo:s1.deferred", { key: "paseo:s1.deferred", title: "Deferred Recorder work", repo: "buildbetter-app/bb-recorder", agentStatus: "running" }]
  ]);
  const fullPortfolio = sup.getPortfolio();
  assert.equal(fullPortfolio.totals.projects, 2, "deferred project in lastThreads must appear in portfolio");
  assert.ok(fullPortfolio.projects.some((p) => p.id === "bb-recorder" && p.counts.running === 1));
  const filteredDeferred = sup.getPortfolio({ project: "bb-recorder" });
  assert.equal(filteredDeferred.projects.length, 1);

  // 4. Recovered questions surfaced via reconcileOrphanedDecisions({ notify: true }) trigger notifier.notifyQuestion()
  const notified = [];
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-notify-"));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const sup2 = new FleetSupervisor({
    dataDir: dir2,
    now: () => now,
    config: { paseo: { enabled: false } }
  });
  sup2.notifier.notifyQuestion = async (q) => {
    notified.push(q);
    sup2.store.markQuestionNotified(q.id, { outreachId: `out_${q.id}`, pushedAt: new Date(now).toISOString() });
  };
  sup2.store.recordSnapshot({
    at: "2026-11-30T02:55:00.000Z",
    threads: [{
      key: "paseo:s1.orphan",
      title: "Needs owner choice",
      repo: "Spshulem/openAGI",
      state: "needs-human",
      lastAgentAt: "2026-11-30T02:50:00.000Z",
      lastAgentText: "Choose A or B."
    }]
  });
  const rec2 = await sup2.reconcileOrphanedDecisions({ notify: true, now });
  assert.equal(rec2.surfaced.length, 1);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].threadKey, "paseo:s1.orphan");

  // 5. Open informational completed ("Got it") receipt does NOT suppress orphan recovery;
  //    knownRows preserves waiting-ci for deferred sessions;
  //    followupReminderHours fires strictly once per open question after the configured interval.
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-p7-"));
  t.after(() => fs.rmSync(dir3, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir3, ".claude", "buzz"), { recursive: true });
  fs.writeFileSync(path.join(dir3, ".claude", "buzz", "endpoint"), "https://ping.buzzkit.dev/test-ep\n", { mode: 0o600 });
  // Use midday local time so quiet hours (22:00–08:00) never depend on runner timezone
  let clock = new Date(2026, 10, 30, 12, 0, 0).getTime();
  const pushes = [];
  const sup3 = new FleetSupervisor({
    dataDir: dir3,
    now: () => clock,
    config: resolveFleetConfig({ paseo: { enabled: false } }, { home: dir3, push: "buzzkit" })
  });
  const realNotifier = createNotifier({
    config: sup3.config,
    store: sup3.store,
    now: () => new Date(clock),
    fetchImpl: async (_url, init) => {
      pushes.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
  });
  sup3.notifier.notifyQuestion = realNotifier.notifyQuestion;
  sup3.updatePreferences({ followupReminderHours: 2, cadence: "balanced" });
  sup3.store.recordSnapshot({
    at: new Date(clock).toISOString(),
    threads: [{
      key: "paseo:s1.after-completed",
      title: "Session that asked after completion",
      repo: "Spshulem/openAGI",
      state: "needs-human",
      lastAgentAt: new Date(clock - 5 * 60_000).toISOString(),
      lastAgentText: "Ready for follow-up deploy?"
    }]
  });
  // Existing informational completion receipt on the same thread
  sup3.store.upsertQuestion({
    dedupeKey: "completed:paseo:s1.after-completed:1",
    kind: "completed",
    threadKey: "paseo:s1.after-completed",
    title: "Earlier step finished",
    body: "Completed step 1.",
    options: ["Got it"]
  });
  // Cached classified waiting-ci row for a deferred thread in lastThreads
  sup3.knownRows.set("paseo:s1.ci-deferred", {
    key: "paseo:s1.ci-deferred",
    title: "CI waiting PR",
    repo: "buildbetter-app/bb-recorder",
    state: "waiting-ci",
    lastActivityAt: new Date(clock).toISOString()
  });
  sup3.lastThreads = new Map([
    ["paseo:s1.after-completed", { key: "paseo:s1.after-completed", repo: "Spshulem/openAGI", agentStatus: "idle" }],
    ["paseo:s1.ci-deferred", { key: "paseo:s1.ci-deferred", repo: "buildbetter-app/bb-recorder", agentStatus: "idle" }]
  ]);
  const pWithCi = sup3.getPortfolio();
  const ciProj = pWithCi.projects.find((p) => p.id === "bb-recorder");
  assert.equal(ciProj?.counts?.waitingCi, 1, "knownRows waiting-ci classification must be preserved for deferred sessions");

  // Orphan recovery runs despite the open informational completed receipt
  const rec3 = await sup3.reconcileOrphanedDecisions({ notify: true, now: clock });
  assert.equal(rec3.surfaced.length, 1, "informational Got it receipt must not suppress orphan recovery");
  assert.equal(pushes.length, 1, "initial push sent for recovered decision");
  assert.equal(rec3.reminded.length, 0, "no follow-up reminder before 2h elapses");

  // Advance 3 hours (still daytime: 15:00 local) -> follow-up reminder fires once with 'Follow-up:' prefix
  clock += 3 * 3_600_000;
  const rec4 = await sup3.reconcileOrphanedDecisions({ notify: true, now: clock });
  assert.equal(rec4.reminded.length, 1, "follow-up reminder fires after followupReminderHours");
  assert.equal(pushes.length, 2);
  assert.match(pushes[1].title, /^Follow-up:/);

  // Advance another 3 hours (18:00 local) -> strictly once per question, NEVER repeats
  clock += 3 * 3_600_000;
  const rec5 = await sup3.reconcileOrphanedDecisions({ notify: true, now: clock });
  assert.equal(rec5.reminded.length, 0, "follow-up reminder must never fire more than once per question");
  assert.equal(pushes.length, 2);

  // 6. followupReminderHours clamps to 23h max (within 24h open-question lifetime);
  //    awaitingReview hides held questions from getPortfolio without flagging thread as orphan;
  //    recovered question held by quiet hours retries push once daytime arrives.
  const clamped = sup3.updatePreferences({ followupReminderHours: 72 });
  assert.equal(clamped.followupReminderHours, 23, "followupReminderHours must clamp to <= 23h within 24h expiry");

  const heldQ = sup3.store.upsertQuestion({
    dedupeKey: "agent-ask:held-review:1",
    kind: "agent-ask",
    threadKey: "paseo:s1.held-thread",
    title: "Held by review",
    body: "Should we proceed?",
    options: ["Yes", "No"]
  });
  sup3.store.recordSnapshot({
    at: new Date(clock).toISOString(),
    threads: [{
      key: "paseo:s1.held-thread",
      title: "Held thread",
      repo: "Spshulem/openAGI",
      state: "needs-human",
      lastAgentAt: new Date(clock).toISOString()
    }]
  });
  sup3.awaitingReview.add(heldQ.id);
  const heldPortfolio = sup3.getPortfolio({ project: "openagi" });
  const heldProj = heldPortfolio.projects.find((p) => p.id === "openagi");
  assert.equal(heldProj?.openQuestions?.some((q) => q.id === heldQ.id), false, "awaitingReview question must not appear in portfolio");
  assert.equal(heldProj?.orphanedDecisions?.some((o) => o.threadKey === "paseo:s1.held-thread"), false, "thread with awaitingReview question must not be flagged orphaned");

  // Quiet-hours retry test: recover at 23:30 local (push held, outreach created), then retry at 09:00 local -> pushes once
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-b-retry-"));
  t.after(() => fs.rmSync(dir4, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir4, ".claude", "buzz"), { recursive: true });
  fs.writeFileSync(path.join(dir4, ".claude", "buzz", "endpoint"), "https://ping.buzzkit.dev/test-ep\n", { mode: 0o600 });
  let qClock = new Date(2026, 10, 30, 23, 30, 0).getTime();
  const retryPushes = [];
  const sup4 = new FleetSupervisor({
    dataDir: dir4,
    now: () => qClock,
    config: resolveFleetConfig({ paseo: { enabled: false } }, { home: dir4, push: "buzzkit" })
  });
  const retryNotifier = createNotifier({
    config: sup4.config,
    store: sup4.store,
    runtime: { outreach: { append: (item) => ({ id: "out_quiet_1", ...item }), update: () => {}, reopen: () => {} } },
    now: () => new Date(qClock),
    fetchImpl: async (_url, init) => {
      retryPushes.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
  });
  sup4.notifier.notifyQuestion = retryNotifier.notifyQuestion;
  sup4.store.recordSnapshot({
    at: new Date(qClock).toISOString(),
    threads: [{
      key: "paseo:s1.quiet-orphan",
      title: "Late night blocker",
      repo: "Spshulem/openAGI",
      state: "needs-human",
      lastAgentAt: new Date(qClock - 60_000).toISOString(),
      lastAgentText: "Approve release?"
    }]
  });
  await sup4.reconcileOrphanedDecisions({ notify: true, now: qClock });
  assert.equal(retryPushes.length, 0, "quiet hours hold initial push");
  const quietQ = sup4.store.openQuestions()[0];
  assert.ok(quietQ.outreachId, "outreach copy created during quiet hours");
  assert.equal(quietQ.pushedAt ?? null, null, "pushedAt stays null until push succeeds");

  // Next morning at 09:00 local -> push retries and lands once
  qClock = new Date(2026, 11, 1, 9, 0, 0).getTime();
  await sup4.reconcileOrphanedDecisions({ notify: true, now: qClock });
  assert.equal(retryPushes.length, 1, "recovered question retries push after quiet hours end");
  await sup4.reconcileOrphanedDecisions({ notify: true, now: qClock + 60_000 });
  assert.equal(retryPushes.length, 1, "once pushedAt is set, does not push again");

  // 7. Muted open questions are excluded (while partially-unmuted grouped questions stay visible),
  //    settled dismissed threads are NOT flagged orphaned in portfolio, and state='stopped' counts as stalled.
  const r5Portfolio = buildCanonicalPortfolio({
    now,
    muted: { "paseo:s1.muted-q": "2026-12-02T00:00:00.000Z" },
    snapshot: {
      at: "2026-11-30T02:55:00.000Z",
      threads: [
        { key: "paseo:s1.muted-q", title: "Muted thread", repo: "Spshulem/openAGI", state: "needs-human", lastAgentAt: "2026-11-30T01:00:00.000Z" },
        { key: "paseo:s1.unmuted-grp", title: "Unmuted sibling", repo: "Spshulem/openAGI", state: "needs-human", lastAgentAt: "2026-11-30T01:00:00.000Z" },
        { key: "paseo:s1.dismissed", title: "Already dismissed", repo: "Spshulem/openAGI", state: "needs-human", lastAgentAt: "2026-11-30T01:00:00.000Z" },
        { key: "paseo:s1.stopped", title: "Interrupted mid-work", repo: "Spshulem/openAGI", state: "stopped", lastAgentAt: "2026-11-30T01:00:00.000Z" }
      ]
    },
    openQuestions: [
      { id: "q_muted_only", status: "open", kind: "agent-ask", title: "Muted ask", threadKey: "paseo:s1.muted-q" },
      { id: "q_partial_grp", status: "open", kind: "agent-ask", title: "Partial group", threadKey: "paseo:s1.muted-q", threadKeys: ["paseo:s1.muted-q", "paseo:s1.unmuted-grp"] }
    ],
    allQuestions: [
      { id: "q_muted_only", status: "open", kind: "agent-ask", title: "Muted ask", threadKey: "paseo:s1.muted-q" },
      { id: "q_partial_grp", status: "open", kind: "agent-ask", title: "Partial group", threadKey: "paseo:s1.muted-q", threadKeys: ["paseo:s1.muted-q", "paseo:s1.unmuted-grp"] },
      { id: "q_dismissed_earlier", status: "dismissed", kind: "agent-ask", threadKey: "paseo:s1.dismissed", answeredAt: "2026-11-30T02:00:00.000Z" }
    ]
  });
  const r5Proj = r5Portfolio.projects.find((p) => p.id === "openagi");
  assert.deepEqual(r5Proj.openQuestions.map((q) => q.id), ["q_partial_grp"], "fully muted question hidden; partially unmuted group preserved");
  assert.equal(r5Proj.counts.orphanedNeedsHuman, 0, "dismissed thread must not be reported orphaned");
  assert.equal(r5Proj.counts.stalled, 1, "stopped session must count as stalled");
  assert.equal(r5Portfolio.totals.stalled, 1);

  // 8. Deferred cached row merges fresh owner/agent timestamps from lastThreads so a newer direct
  //    owner reply clears orphan status while keeping cached classification for unchanged rows.
  sup3.knownRows.set("paseo:s1.replied-deferred", {
    key: "paseo:s1.replied-deferred",
    title: "Deferred ask now answered directly",
    repo: "buildbetter-app/bb-recorder",
    state: "needs-human",
    lastAgentAt: new Date(clock - 2 * 3_600_000).toISOString(),
    lastOwnerAt: new Date(clock - 3 * 3_600_000).toISOString()
  });
  sup3.lastThreads.set("paseo:s1.replied-deferred", {
    key: "paseo:s1.replied-deferred",
    repo: "buildbetter-app/bb-recorder",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 2 * 3_600_000).toISOString(),
    lastUserAt: new Date(clock - 30 * 60_000).toISOString()
  });
  const pAfterDirectReply = sup3.getPortfolio({ project: "bb-recorder" });
  const recAfterDirectReply = pAfterDirectReply.projects.find((p) => p.id === "bb-recorder");
  assert.equal(recAfterDirectReply?.counts?.waitingCi, 1, "cached waiting-ci classification stays intact");
  assert.equal(recAfterDirectReply?.counts?.orphanedNeedsHuman, 0, "newer direct owner reply in lastThreads clears orphan flag on deferred cached row");
});
