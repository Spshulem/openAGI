import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildFleetHierarchy, syncThemesToPaseoLabels } from "../src/fleet/themes.js";
import { executeSafePrMerge } from "../src/fleet/intent-resolver.js";
import { defaultPreferences, normalizePreferences, applyPreferencePatch } from "../src/fleet/preferences.js";
import { reviewQuestions } from "../src/fleet/review.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { isSupervisorActionableDirective, ownerPrincipal } from "../src/owner-authority.js";
import { SkillRegistry } from "../src/skills.js";

function fakeAdminGh(over = {}) {
  const REPO = "acme/webapp";
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const calls = [];
  const view = {
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "BLOCKED",
    mergeable: "MERGEABLE",
    reviewDecision: "REVIEW_REQUIRED",
    headRefOid: SHA,
    baseRefName: "main",
    statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget",
    ...(over.view ?? {})
  };
  const run = async (bin, args) => {
    calls.push([bin, ...args]);
    const [a, b] = args;
    if (a === "pr" && b === "view") return { code: 0, stdout: JSON.stringify(view), stderr: "" };
    if (a === "pr" && b === "checks") {
      return over.checks ?? { code: 0, stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
    }
    if (a === "api" && b === "graphql" && String(args[3] ?? "").includes("branchProtectionRule")) {
      return { code: 0, stdout: JSON.stringify({ data: { repository: { ref: { branchProtectionRule: { requiresDeployments: false, requiredDeploymentEnvironments: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "graphql") {
      return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "user") return { code: 0, stdout: "owner-login\n", stderr: "" };
    const page = Number(/[?&]page=(\d+)/.exec(b ?? "")?.[1] ?? 0);
    if (a === "api" && /\/rules\/branches\//.test(b)) {
      const rules = [
        { type: "pull_request", parameters: { required_approving_review_count: 1 } },
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }] } }
      ];
      return { code: 0, stdout: JSON.stringify(page === 1 ? rules : []), stderr: "" };
    }
    if (a === "api" && /\/compare\//.test(b)) {
      return { code: 0, stdout: JSON.stringify({ status: "ahead", ahead_by: 1, behind_by: 0 }), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/check-runs/.test(b)) {
      const runs = over.checkRuns ?? [{ id: 1, name: "test", status: "completed", conclusion: "success", app: { id: 15368 } }];
      return { code: 0, stdout: JSON.stringify({ total_count: runs.length, check_runs: page === 1 ? runs : [] }), stderr: "" };
    }
    if (a === "api" && /\/pulls\/\d+\/commits/.test(b)) {
      const commits = [{ sha: SHA, commit: { verification: { verified: true, reason: "valid" } } }];
      return { code: 0, stdout: JSON.stringify(page === 1 ? commits : []), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/status/.test(b)) {
      return { code: 0, stdout: JSON.stringify({ state: "success", statuses: [] }), stderr: "" };
    }
    if (a === "api" && /\/protection$/.test(b)) {
      return { code: 1, stdout: JSON.stringify({ message: "Branch not protected", status: "404" }), stderr: "HTTP 404" };
    }
    if (a === "pr" && b === "merge") {
      return { code: 0, stdout: "✓ Squashed and merged pull request #42", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };
  return { run, calls, prRef: `${REPO}#42`, sha: SHA };
}

test("Phase A.1: buildFleetHierarchy uses cached threads without blocking on live Paseo RPC and merges case-variant projects", async () => {
  let liveRpcCalls = 0;
  const knownThreads = new Map([
    ["paseo:srv_1.a1", {
      key: "paseo:srv_1.a1",
      kind: "paseo",
      serverId: "srv_1",
      agentId: "a1",
      title: "BuildBetter staging QA",
      workspace: "BuildBetter",
      repo: "buildbetter-app/buildbetter",
      cwd: "/home/dev/buildbetter",
      agentStatus: "idle",
      state: "needs-human",
      lastActivityAt: "2026-11-30T00:00:00.000Z"
    }],
    ["paseo:srv_1.a2", {
      key: "paseo:srv_1.a2",
      kind: "paseo",
      serverId: "srv_1",
      agentId: "a2",
      title: "buildbetter feature branch",
      workspace: "buildbetter",
      repo: "buildbetter-app/buildbetter",
      cwd: "/home/dev/buildbetter",
      agentStatus: "running",
      state: "running",
      lastActivityAt: "2026-11-30T00:10:00.000Z"
    }]
  ]);
  const supervisor = {
    config: { paseo: { enabled: true } },
    knownThreads,
    lastThreads: knownThreads,
    getState: () => ({ cards: [], snapshot: { threads: [...knownThreads.values()] } }),
    store: { organization: () => ({ projects: [], threadAssignments: {} }) },
    noteSourceError: () => {}
  };
  const slowFactory = () => {
    liveRpcCalls += 1;
    return {
      connect: () => new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error("simulated slow paseo")), 120);
        t.unref?.();
      }),
      close: () => {}
    };
  };

  // Cold workspace inventory: returns immediately from warm threads while kicking off 1 non-blocking bg refresh
  const started = Date.now();
  const hierarchy = await buildFleetHierarchy(supervisor, { limit: 40, factory: slowFactory });
  assert.ok(Date.now() - started < 1000, "hierarchy must return immediately without waiting on hanging Paseo RPC");
  assert.equal(hierarchy.projects.length, 1, "BuildBetter and buildbetter should collapse into one project");
  assert.equal(hierarchy.projects[0].counts.total, 2);

  // Warm workspace inventory for active scope: does not start another live RPC
  // and does not leak archived-scope empty workspaces.
  supervisor._cachedWorkspaceInventoryByScope = {
    active: { at: Date.now(), emptyWorkspaces: [], hostLabels: [] },
    archived: { at: Date.now(), emptyWorkspaces: [{ name: "archived-only-repo", cwd: "/tmp/archived-only-repo", serverId: "srv_1", hostLabel: "local" }], hostLabels: [] }
  };
  supervisor._workspaceInventoryRefreshPromises = {};
  const beforeWarmCalls = liveRpcCalls;
  const activeHierarchy = await buildFleetHierarchy(supervisor, { limit: 40, includeArchived: false, factory: slowFactory });
  assert.equal(liveRpcCalls, beforeWarmCalls, "warm active workspace inventory must not trigger another live RPC");
  assert.equal(activeHierarchy.projects.some((p) => p.name === "archived-only-repo"), false, "archived-scope cache must never leak into active hierarchy");

  // syncThemesToPaseoLabels must refresh live Paseo workspace labels even when the active cache is warm
  let syncRefreshCalls = 0;
  const labelSupervisor = {
    config: { paseo: { enabled: true } },
    knownThreads: new Map([
      ["paseo:srv_1.a1", {
        key: "paseo:srv_1.a1",
        kind: "paseo",
        serverId: "srv_1",
        agentId: "a1",
        title: "Staging QA verification",
        workspace: "BuildBetter",
        repo: "buildbetter-app/buildbetter",
        cwd: "/home/dev/buildbetter",
        agentStatus: "running",
        state: "running",
        meta: { paseoWorkspaceId: "wks_1234abcd", paseoLabels: [] },
        lastActivityAt: "2026-11-30T00:00:00.000Z"
      }]
    ]),
    lastThreads: new Map(),
    _cachedWorkspaceInventoryByScope: {
      active: { at: Date.now(), emptyWorkspaces: [], hostLabels: [] }
    },
    getState: () => ({ cards: [], snapshot: { threads: [] } }),
    store: { organization: () => ({ projects: [], threadAssignments: {} }) },
    noteSourceError: () => {}
  };
  const liveLabelFactory = () => ({
    connect: async () => { syncRefreshCalls += 1; },
    close: async () => {},
    listHosts: async () => ({ hosts: [{ serverId: "srv_1", label: "buildbot3", isLocal: true }] }),
    listWorkspaces: async () => ({
      workspaces: [{
        id: "wks_1234abcd",
        name: "BuildBetter",
        cwd: "/home/dev/buildbetter",
        labels: [{ name: "BuildBetter / QA" }]
      }]
    }),
    listAgents: async () => ({
      agents: [{
        id: "a1",
        title: "Staging QA verification",
        cwd: "/home/dev/buildbetter",
        workspaceId: "wks_1234abcd",
        status: "running",
        updatedAt: "2026-11-30T00:10:00.000Z"
      }]
    })
  });
  const labelPlan = await syncThemesToPaseoLabels(labelSupervisor, { dryRun: true, factory: liveLabelFactory });
  assert.ok(syncRefreshCalls >= 1, "syncThemesToPaseoLabels must perform a live refresh before planning label updates");
  assert.equal(labelPlan.plannedCount, 0, "workspace that already received a live Paseo label must not be planned for re-labelling");
});

test("Phase A.2: opt-in allowAdminMergeOnOwnerApproval lets Merge waive REVIEW_REQUIRED after strict preflight while keeping default safe", async () => {
  // Default (allowAdminMerge=false): halts cleanly and never runs --admin
  const def = fakeAdminGh();
  const halted = await executeSafePrMerge({ prRef: def.prRef, expectedHeadSha: def.sha, run: def.run });
  assert.equal(halted.status, "halted");
  assert.equal(halted.reason, "review_required");
  assert.equal(def.calls.some((c) => c.includes("--admin")), false);

  // Opt-in enabled (allowAdminMerge=true): passes strict preflight and runs --admin
  const opt = fakeAdminGh();
  const merged = await executeSafePrMerge({
    prRef: opt.prRef,
    expectedHeadSha: opt.sha,
    allowAdminMerge: true,
    run: opt.run
  });
  assert.equal(merged.status, "merged");
  assert.equal(merged.adminMerged, true);
  assert.equal(opt.calls.some((c) => c.includes("merge") && c.includes("--admin")), true);

  // Opt-in enabled BUT CI failing: still halts and NEVER runs --admin
  const failRun = fakeAdminGh({
    view: { statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] },
    checks: { code: 0, stdout: JSON.stringify([{ name: "test", state: "FAILURE", bucket: "fail" }]), stderr: "" },
    checkRuns: [{ id: 1, name: "test", status: "completed", conclusion: "failure", app: { id: 15368 } }]
  });
  const blocked = await executeSafePrMerge({
    prRef: failRun.prRef,
    expectedHeadSha: failRun.sha,
    allowAdminMerge: true,
    run: failRun.run
  });
  assert.equal(blocked.status, "halted");
  assert.equal(failRun.calls.some((c) => c.includes("--admin")), false);
});

test("Phase A.2b: preferences and fleet_preferences tool expose mergePolicy and allowAdminMergeOnOwnerApproval", async () => {
  const base = defaultPreferences();
  assert.equal(base.allowAdminMergeOnOwnerApproval, false);

  const patched = applyPreferencePatch(base, { mergePolicy: "admin_when_owner_approves" });
  assert.equal(patched.mergePolicy, "admin_when_owner_approves");
  assert.equal(patched.allowAdminMergeOnOwnerApproval, true);

  // Explicit opt-out via boolean resets admin_when_owner_approves cleanly
  const optedOutBool = applyPreferencePatch(patched, { allowAdminMergeOnOwnerApproval: false });
  assert.equal(optedOutBool.allowAdminMergeOnOwnerApproval, false);
  assert.equal(optedOutBool.mergePolicy, "manual_confirm");

  // Switching mergePolicy back to manual_confirm disables allowAdminMergeOnOwnerApproval
  const optedOutPolicy = applyPreferencePatch(patched, { mergePolicy: "manual_confirm" });
  assert.equal(optedOutPolicy.allowAdminMergeOnOwnerApproval, false);
  assert.equal(optedOutPolicy.mergePolicy, "manual_confirm");

  // Explicit allowAdminMerge=false in executeSafePrMerge overrides mergePolicy
  const optOutRun = fakeAdminGh();
  const haltedOptOut = await executeSafePrMerge({
    prRef: optOutRun.prRef,
    expectedHeadSha: optOutRun.sha,
    mergePolicy: "admin_when_owner_approves",
    allowAdminMerge: false,
    run: optOutRun.run
  });
  assert.equal(haltedOptOut.status, "halted");
  assert.equal(haltedOptOut.reason, "review_required");
  assert.equal(optOutRun.calls.some((c) => c.includes("--admin")), false);

  // Secondary rate limit during admin preflight returns a structured rate-limited halt (never throws)
  let viewCount = 0;
  const baseGh = fakeAdminGh();
  const rateLimitedRun = async (bin, args) => {
    if (args[0] === "pr" && args[1] === "view") {
      viewCount += 1;
      if (viewCount >= 2) {
        return { code: 1, stdout: "", stderr: "GraphQL: API rate limit already exceeded for user ID 1." };
      }
    }
    return baseGh.run(bin, args);
  };
  const { GithubThrottle } = await import("../src/fleet/github-throttle.js");
  const rlOutcome = await executeSafePrMerge({
    prRef: baseGh.prRef,
    expectedHeadSha: baseGh.sha,
    allowAdminMerge: true,
    throttle: new GithubThrottle(),
    run: rateLimitedRun
  });
  assert.equal(rlOutcome.status, "halted");
  assert.equal(rlOutcome.reason, "github_rate_limited");
  assert.ok(rlOutcome.retryAt);

  // If PR merges between initial read and admin preflight, preserve status: "already_merged"
  let amViews = 0;
  const amBase = fakeAdminGh();
  const alreadyMergedRun = async (bin, args) => {
    if (args[0] === "pr" && args[1] === "view") {
      amViews += 1;
      if (amViews >= 2) {
        return {
          code: 0,
          stdout: JSON.stringify({
            state: "MERGED",
            isDraft: false,
            mergeStateStatus: "CLEAN",
            mergeable: "UNKNOWN",
            reviewDecision: "APPROVED",
            headRefOid: amBase.sha,
            baseRefName: "main",
            url: "https://github.com/acme/webapp/pull/42"
          }),
          stderr: ""
        };
      }
    }
    return amBase.run(bin, args);
  };
  const alreadyMergedOutcome = await executeSafePrMerge({
    prRef: amBase.prRef,
    expectedHeadSha: amBase.sha,
    allowAdminMerge: true,
    throttle: new GithubThrottle(),
    run: alreadyMergedRun
  });
  assert.equal(alreadyMergedOutcome.status, "already_merged");

  // If gh pr merge --admin fails and read-back shows MERGED at a DIFFERENT head SHA,
  // halt with head_changed instead of falsely reporting admin-merge success.
  const driftBase = fakeAdminGh();
  let driftViewCount = 0;
  const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
  const driftRun = async (bin, args) => {
    if (args[0] === "pr" && args[1] === "merge") {
      return { code: 1, stdout: "", stderr: "Head branch was modified" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      driftViewCount += 1;
      if (driftViewCount >= 3) {
        return {
          code: 0,
          stdout: JSON.stringify({
            state: "MERGED",
            isDraft: false,
            mergeStateStatus: "CLEAN",
            mergeable: "UNKNOWN",
            reviewDecision: "APPROVED",
            headRefOid: OTHER_SHA,
            baseRefName: "main",
            url: "https://github.com/acme/webapp/pull/42"
          }),
          stderr: ""
        };
      }
    }
    return driftBase.run(bin, args);
  };
  const driftOutcome = await executeSafePrMerge({
    prRef: driftBase.prRef,
    expectedHeadSha: driftBase.sha,
    allowAdminMerge: true,
    throttle: new GithubThrottle(),
    run: driftRun
  });
  assert.equal(driftOutcome.status, "halted");
  assert.equal(driftOutcome.reason, "head_changed");
  assert.equal(driftOutcome.headRefOid, OTHER_SHA);

  const normalized = normalizePreferences({ mergePolicy: "queue_when_green", allowAdminMergeOnOwnerApproval: true });
  assert.equal(normalized.allowAdminMergeOnOwnerApproval, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-a-pref-"));
  try {
    const store = new FleetStore({ dir });
    const sup = new FleetSupervisor({ dataDir: dir, store, config: { paseo: { enabled: false } } });
    const registry = new ToolRegistry();
    registry.pendingActions = new PendingActionStore({ dir });
    registerFleetTools(registry, sup);
    const owner = ownerPrincipal("owner", "owner");
    const res = await registry.invoke(
      "fleet_preferences",
      { allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" },
      { __owner: owner, __turn: { untrusted: false, intent: "enable admin merge when I approve", supervisorAutoApprove: true } }
    );
    assert.equal(res.ok, true);
    assert.equal(res.result.status, "updated");
    assert.equal(res.result.preferences.allowAdminMergeOnOwnerApproval, true);
    assert.equal(res.result.preferences.mergePolicy, "admin_when_owner_approves");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase A.3: reviewQuestions refuses to close an agent-ask posted AFTER an earlier attached PR merged", async () => {
  const question = {
    id: "fq_appfolio",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.dc66875d",
    prRef: "buildbetter-app/buildbetter#10287",
    title: "buildbetter #10287: choose AppFolio lifecycle",
    body: "Standing by on your choice (A, B, or C) for unblocking staging/v1.307.0-rc.0 past PR #10571.",
    options: ["Option A", "Option B", "Option C"],
    status: "open"
  };
  const verdicts = await reviewQuestions({
    questions: [question],
    contextFor: () => ({
      threads: [{
        key: "paseo:srv_1.dc66875d",
        title: "AppFolio Rubric Expectations Review",
        repo: "buildbetter-app/buildbetter",
        prRefs: ["buildbetter-app/buildbetter#10287"],
        lastAgentAt: "2026-11-29T17:39:38.000Z",
        lastAgentText: "Standing by on your choice (A, B, or C) for unblocking staging/v1.307.0-rc.0 past PR #10571.",
        lastUser: { at: "2026-11-29T17:36:23.000Z", text: "status?" }
      }],
      prs: [{
        ref: "buildbetter-app/buildbetter#10287",
        number: 10287,
        state: "MERGED",
        mergedAt: "2026-11-20T06:46:58.000Z",
        title: "Earlier batch PR"
      }]
    }),
    runModel: async () => ({
      reviews: [{
        id: "fq_appfolio",
        decision: "close",
        category: "stale",
        reason: "The lifecycle decision was attached to #10287, which merged on Nov 20.",
        title: null,
        options: null,
        duplicateOf: null,
        briefContext: null,
        briefSummary: null,
        briefDecision: null,
        recommendation: null,
        suggestedReplies: null
      }]
    })
  });
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].decision, "keep");
  assert.equal(verdicts[0].category, "live");
  assert.match(verdicts[0].reason, /guarded: agent asked after attached PR merged\/closed/i);

  // Conversely, an ask posted BEFORE the PR merged (even if the agent later posted a completion note) MAY close stale
  const preMergeQ = {
    ...question,
    id: "fq_premerge",
    agentAskedAt: "2026-11-19T10:00:00.000Z"
  };
  const preVerdicts = await reviewQuestions({
    questions: [preMergeQ],
    contextFor: () => ({
      threads: [{
        key: "paseo:srv_1.dc66875d",
        title: "Earlier PR review",
        repo: "buildbetter-app/buildbetter",
        prRefs: ["buildbetter-app/buildbetter#10287"],
        lastAgentAt: "2026-11-21T00:00:00.000Z",
        lastAgentText: "Done! PR #10287 merged."
      }],
      prs: [{
        ref: "buildbetter-app/buildbetter#10287",
        number: 10287,
        state: "MERGED",
        mergedAt: "2026-11-20T06:46:58.000Z",
        title: "Earlier batch PR"
      }]
    }),
    runModel: async () => ({
      reviews: [{
        id: "fq_premerge",
        decision: "close",
        category: "stale",
        reason: "PR #10287 merged on Nov 20.",
        title: null,
        options: null,
        duplicateOf: null,
        briefContext: null,
        briefSummary: null,
        briefDecision: null,
        recommendation: null,
        suggestedReplies: null
      }]
    })
  });
  assert.equal(preVerdicts[0].decision, "close");
  assert.equal(preVerdicts[0].category, "stale");
});

test("Phase A.3b: store review-close of an older ask never suppresses a newer agent ask on the same dedupeKey/baseKey", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-a-store-"));
  try {
    let nowMs = Date.parse("2026-11-29T18:00:00.000Z");
    const store = new FleetStore({ dir, now: () => nowMs });
    const q1 = store.upsertQuestion({
      dedupeKey: "ask:paseo:srv_1.t1",
      threadKey: "paseo:srv_1.t1",
      kind: "agent-ask",
      title: "Old ask",
      body: "Choose A or B",
      options: ["A", "B"],
      agentAskedAt: "2026-11-29T17:00:00.000Z"
    });
    assert.equal(q1.status, "open");
    store.closeByReview(q1.id, { category: "stale", reason: "old ask closed" });

    // Same ask timestamp stays suppressed
    nowMs = Date.parse("2026-11-29T18:05:00.000Z");
    const same = store.upsertQuestion({
      dedupeKey: "ask:paseo:srv_1.t1",
      threadKey: "paseo:srv_1.t1",
      kind: "agent-ask",
      title: "Old ask",
      body: "Choose A or B",
      options: ["A", "B"],
      agentAskedAt: "2026-11-29T17:00:00.000Z"
    });
    assert.equal(same.suppressed, true);

    // Newer agent message strictly after review-close MUST open a fresh question
    nowMs = Date.parse("2026-11-29T19:00:00.000Z");
    const newer = store.upsertQuestion({
      dedupeKey: "ask:paseo:srv_1.t1",
      threadKey: "paseo:srv_1.t1",
      kind: "agent-ask",
      title: "New ask after review close",
      body: "Standing by on C or D",
      options: ["C", "D"],
      agentAskedAt: "2026-11-29T18:30:00.000Z"
    });
    assert.equal(newer.suppressed, undefined);
    assert.equal(newer.status, "open");
    assert.equal(newer.title, "New ask after review close");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase A.4: awaiting_owner_confirmation marks executed=false/saved=false, create_skill verifies read-back, and natural owner directives pass", async () => {
  assert.equal(isSupervisorActionableDirective("Finish work on projects"), true);
  assert.equal(isSupervisorActionableDirective("Can we get this resubmitted and across the finish line?"), true);
  assert.equal(isSupervisorActionableDirective("Save that merge rule as a skill"), true);
  assert.equal(isSupervisorActionableDirective("What is the status of everything?"), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-phase-a-skill-"));
  try {
    const skills = new SkillRegistry({ dirs: [path.join(dir, "skills")] });
    const runtime = { dataDir: dir, skills };
    const registry = new ToolRegistry();
    registry.pendingActions = new PendingActionStore({ dir });
    registerCoreTools(registry, runtime);

    // Tainted passive query gets awaiting_owner_confirmation with explicit executed:false, saved:false
    const owner = ownerPrincipal("phone", "iphone-1");
    const gated = await registry.invoke(
      "create_skill",
      { name: "supervisor-merge-review", description: "Merge policy", instructions: "Review PR and admin merge on owner OK." },
      { __owner: owner, __turn: { untrusted: true, intent: "what is the status?", supervisorAutoApprove: true } }
    );
    assert.equal(gated.ok, true);
    assert.equal(gated.result.status, "awaiting_owner_confirmation");
    assert.equal(gated.result.executed, false);
    assert.equal(gated.result.saved, false);

    // Owner explicit directive saves and verifies read-back
    const saved = await registry.invoke(
      "create_skill",
      { name: "supervisor-merge-review", description: "Merge policy", instructions: "Review PR and admin merge on owner OK.", overwrite: true },
      { __owner: owner, __turn: { untrusted: true, intent: "Save that merge rule as a skill", supervisorAutoApprove: true } }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.result.verified, true);
    assert.equal(saved.result.name, "supervisor-merge-review");
    assert.ok(fs.existsSync(saved.result.path));
    assert.equal(skills.has("supervisor-merge-review"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
