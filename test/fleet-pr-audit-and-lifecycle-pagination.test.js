import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditOpenPrs, classifyOpenPr, normalizeAuditPrNode } from "../src/fleet/pr-audit.js";
import { buildSessionLifecycleAudit } from "../src/fleet/session-lifecycle.js";
import { FleetSessionIndex } from "../src/fleet/session-index.js";
import { SupervisorWalkthrough, walkthroughItems } from "../src/fleet/walkthrough.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";

const NOW = Date.parse("2026-12-05T03:00:00.000Z");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePrNode({
  repo = "acme/app",
  number,
  title,
  headRefName = `feat/pr-${number}`,
  isDraft = false,
  mergeable = "MERGEABLE",
  mergeStateStatus = "CLEAN",
  reviewDecision = null,
  ciState = "SUCCESS",
  unresolved = 0,
  totalThreads = unresolved,
  changedFiles = 3,
  repoArchived = false,
  updatedAt = "2026-12-04T22:00:00.000Z"
}) {
  return {
    number,
    title,
    url: `https://github.com/${repo}/pull/${number}`,
    isDraft,
    createdAt: updatedAt,
    updatedAt,
    headRefName,
    baseRefName: "main",
    mergeable,
    mergeStateStatus,
    reviewDecision,
    changedFiles,
    additions: 12,
    deletions: 4,
    author: { login: "Spshulem" },
    repository: { nameWithOwner: repo, isArchived: repoArchived },
    reviewThreads: {
      totalCount: totalThreads,
      nodes: Array.from({ length: Math.min(totalThreads, 20) }, (_, i) => ({ isResolved: i >= unresolved }))
    },
    commits: {
      nodes: [{ commit: { oid: `deadbeef${number}`, committedDate: updatedAt, statusCheckRollup: ciState ? { state: ciState } : null } }]
    }
  };
}

test("auditOpenPrs paginates GraphQL across repos, matches sessions by PR ref/branch/mention, classifies buckets, caches, and supports offset pagination", async (t) => {
  const dir = tmpDir("pr-audit-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sessionIndex = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => sessionIndex.close());
  await sessionIndex.indexThreads([
    {
      key: "paseo:srv_bb3.sess_ready",
      kind: "paseo",
      title: "Ship parser fix",
      repo: "acme/app",
      branch: "feat/pr-101",
      agentStatus: "idle",
      prRefs: ["acme/app#101"],
      lastActivityAt: "2026-12-04T20:00:00.000Z"
    },
    {
      key: "paseo:srv_bb3.sess_branch_match",
      kind: "paseo",
      title: "Fix red CI on recorder",
      repo: "acme/recorder",
      branch: "fix/recorder-ci",
      agentStatus: "idle",
      prRefs: [],
      lastActivityAt: "2026-12-04T18:00:00.000Z"
    },
    {
      key: "paseo:srv_bb3.sess_main_generic",
      kind: "paseo",
      title: "Unrelated session on main",
      repo: "acme/app",
      branch: "main",
      agentStatus: "idle",
      prRefs: [],
      lastActivityAt: "2026-12-04T19:00:00.000Z"
    }
  ], { embedBudget: 0 });

  const page1Nodes = [
    makePrNode({ repo: "acme/app", number: 101, title: "Fix parser edge cases", headRefName: "feat/pr-101", mergeStateStatus: "CLEAN", ciState: "SUCCESS" }),
    makePrNode({ repo: "acme/recorder", number: 45, title: "Fix recorder startup crash", headRefName: "fix/recorder-ci", mergeStateStatus: "BLOCKED", ciState: "FAILURE" }),
    makePrNode({ repo: "acme/app", number: 102, title: "Empty already-merged cleanup", headRefName: "chore/empty", changedFiles: 0 }),
    makePrNode({ repo: "acme/app", number: 103, title: "Orphaned feature without agent", headRefName: "feat/orphan", mergeStateStatus: "BLOCKED", ciState: "FAILURE" })
  ];
  const page2Nodes = [
    makePrNode({ repo: "acme/app", number: 90, title: "Fix parser edge cases", headRefName: "feat/pr-90-old", mergeStateStatus: "BLOCKED", ciState: "FAILURE" }),
    makePrNode({ repo: "acme/app", number: 88, title: "Stale conflicting branch", headRefName: "main", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", ciState: "FAILURE", updatedAt: "2026-10-01T00:00:00.000Z" }),
    makePrNode({ repo: "acme/app", number: 104, title: "Behind base branch PR", headRefName: "feat/behind", mergeStateStatus: "BEHIND", ciState: "SUCCESS" })
  ];

  let ghCalls = 0;
  const fakeRun = async (_bin, args) => {
    ghCalls += 1;
    if (args[0] === "api" && args[1] === "user") {
      return { code: 0, stdout: "Spshulem\n", stderr: "" };
    }
    const qArg = args.find((a) => a.startsWith("q=")) || "";
    const cursorArg = args.find((a) => a.startsWith("cursor=")) || "";
    if (qArg.includes("user:Spshulem")) {
      return { code: 0, stdout: JSON.stringify({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }), stderr: "" };
    }
    if (!cursorArg) {
      return { code: 0, stdout: JSON.stringify({ data: { search: { issueCount: 7, pageInfo: { hasNextPage: true, endCursor: "c_page_2" }, nodes: page1Nodes } } }), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ data: { search: { issueCount: 7, pageInfo: { hasNextPage: false, endCursor: null }, nodes: page2Nodes } } }), stderr: "" };
  };

  const supervisor = {
    now: () => NOW,
    config: { bins: { gh: "gh" } },
    sessionIndex,
    allDiscoveredThreads: new Map([
      ["paseo:srv_bb3.sess_ready", { key: "paseo:srv_bb3.sess_ready", title: "Ship parser fix", agentStatus: "idle", lastActivityAt: "2026-12-04T20:00:00.000Z" }],
      ["paseo:srv_bb3.sess_branch_match", { key: "paseo:srv_bb3.sess_branch_match", title: "Fix red CI on recorder", agentStatus: "idle", lastActivityAt: "2026-11-10T18:00:00.000Z" }],
      ["paseo:srv_bb3.sess_main_generic", { key: "paseo:srv_bb3.sess_main_generic", title: "Unrelated session on main", agentStatus: "idle", lastActivityAt: "2026-12-04T19:00:00.000Z" }]
    ]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    activeWork: { state: { items: [] } },
    store: { state: { snapshot: { threads: [] }, questions: [], terminalPrs: {}, lastPrReads: {} }, openQuestions: () => [], sessionTags: () => ({}), preferences: () => ({}) },
    deps: { run: fakeRun }
  };

  const res1 = await auditOpenPrs(supervisor, { scope: "mine", limit: 3, offset: 0 });
  assert.equal(res1.total, 7);
  assert.equal(res1.totalMatching, 7);
  assert.equal(res1.cached, false);
  assert.equal(res1.incomplete, false);
  assert.equal(res1.hasMore, true);
  assert.equal(res1.nextOffset, 3);
  assert.equal(res1.prs.length, 3);
  assert.equal(res1.counts.ready_to_merge, 1, "only acme/app#101 is ready_to_merge (BEHIND #104 excluded)");
  assert.equal(res1.counts.needs_agent_fix, 1, "acme/recorder#45 matched via branch");
  assert.equal(res1.counts.close_candidate, 3, "0-file #102 + duplicate #90 + stale conflicting #88");
  assert.equal(res1.counts.orphaned_no_agent, 2, "#103 and BEHIND #104 have no live agent");
  assert.equal(res1.agentCoverage.withLiveAgent, 2, "generic 'main' branch must NOT attach sess_main_generic to PR #88");
  assert.equal(res1.agentCoverage.orphaned, 5);
  assert.equal(res1.countsByRepo[0].repo, "acme/app");

  // Page 2 uses cache (zero extra gh calls!) and returns remaining rows cleanly
  const callsAfterFirst = ghCalls;
  const res2 = await auditOpenPrs(supervisor, { scope: "mine", limit: 10, offset: 3 });
  assert.equal(ghCalls, callsAfterFirst, "pagination must hit the 5-minute PR audit cache without re-querying GitHub");
  assert.equal(res2.cached, true);
  assert.equal(res2.prs.length, 4);
  assert.equal(res2.hasMore, false);
  assert.equal(res2.nextOffset, null);

  // Generic branch 'main' must NOT associate sess_main_generic with PR #88
  const pr88 = [...res1.prs, ...res2.prs].find((p) => p.ref === "acme/app#88");
  assert.equal(pr88.hasLiveAgent, false);
  assert.equal(pr88.auditStatus, "close_candidate");

  // PR #45 matched sess_branch_match by non-default branch, AND fed back into
  // supervisor.lastPrAuditByRef so buildSessionLifecycleAudit NEVER misclassifies
  // the 25-day-old sess_branch_match as ready_to_archive!
  const lc = buildSessionLifecycleAudit(supervisor, { now: NOW, limit: 10 });
  const branchSess = lc.sessions.find((s) => s.key === "paseo:srv_bb3.sess_branch_match");
  assert.ok(branchSess);
  assert.equal(branchSess.lifecycleStatus, "stalled_needs_nudge", "older session owning an OPEN PR via branch must NOT be misclassified as ready_to_archive");
  assert.equal(branchSess.prRef, "acme/recorder#45");
  assert.equal(branchSess.repo, "acme/recorder");
  assert.equal(branchSess.branch, "fix/recorder-ci");
  assert.ok(lc.countsByHost.length >= 1);
  assert.ok(lc.countsByRepo.length >= 1);
  assert.ok(lc.countsByReason.length >= 1);

  // Verify lifecycle offset pagination & repo/query filtering
  const lcPage1 = buildSessionLifecycleAudit(supervisor, { now: NOW, offset: 0, limit: 2 });
  assert.equal(lcPage1.totalMatching, 3);
  assert.equal(lcPage1.sessions.length, 2);
  assert.equal(lcPage1.hasMore, true);
  assert.equal(lcPage1.nextOffset, 2);
  const lcPage2 = buildSessionLifecycleAudit(supervisor, { now: NOW, offset: 2, limit: 2 });
  assert.equal(lcPage2.sessions.length, 1);
  assert.equal(lcPage2.hasMore, false);
  assert.equal(lcPage2.nextOffset, null);
  const lcRepo = buildSessionLifecycleAudit(supervisor, { now: NOW, repo: "recorder", limit: 10 });
  assert.equal(lcRepo.totalMatching, 1);
  assert.equal(lcRepo.sessions[0].key, "paseo:srv_bb3.sess_branch_match");
});

test("classifyOpenPr excludes UNSTABLE/BEHIND/uninspected threads from ready_to_merge", () => {
  const unstable = normalizeAuditPrNode(makePrNode({ number: 201, title: "Unstable PR", mergeStateStatus: "UNSTABLE", ciState: "SUCCESS" }), { now: NOW });
  assert.notEqual(classifyOpenPr(unstable, { associatedSessions: [{ key: "s1" }] }).status, "ready_to_merge");

  const manyThreads = normalizeAuditPrNode(makePrNode({ number: 202, title: "25 threads PR", unresolved: 0, totalThreads: 25, mergeStateStatus: "CLEAN", ciState: "SUCCESS" }), { now: NOW });
  assert.equal(manyThreads.hasUninspectedThreads, true);
  assert.notEqual(classifyOpenPr(manyThreads, { associatedSessions: [{ key: "s1" }] }).status, "ready_to_merge");
});

test("walkthrough handles >40 Needs You cards without silent truncation and ActiveWork supports offset pagination", async (t) => {
  const dir = tmpDir("walkthrough-aw-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cards = Array.from({ length: 55 }, (_, i) => ({
    id: `card_${i + 1}`,
    headline: `Decision ${i + 1}`,
    needsYou: true,
    options: ["Approve", "Defer"]
  }));
  const items = walkthroughItems({ cards, questions: [] });
  assert.equal(items.length, 55, "walkthrough must not truncate 55 Needs You cards at 40");
  const wt = new SupervisorWalkthrough({ dataDir: dir, now: () => NOW });
  wt.mutate("start", undefined, { cards, questions: [] });
  const view = wt.read({ cards, questions: [] });
  assert.equal(view.total, 55);
  assert.equal(view.totalAvailable, 55);
  assert.equal(view.truncated, false);

  // ActiveWork offset pagination
  const aw = new ActiveWorkManager({ dir, now: () => NOW });
  for (let i = 0; i < 7; i += 1) {
    aw.trackWork({ project: "app", goal: `Goal ${i + 1}`, doneCriteria: `Done ${i + 1}` });
  }
  const p1 = aw.getActiveWork({ offset: 0, limit: 3 });
  assert.equal(p1.items.length, 3);
  assert.equal(p1.totalMatching, 7);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextOffset, 3);
  const p2 = aw.getActiveWork({ offset: 3, limit: 3 });
  assert.equal(p2.items.length, 3);
  assert.equal(p2.hasMore, true);
  assert.equal(p2.nextOffset, 6);
  const p3 = aw.getActiveWork({ offset: 6, limit: 3 });
  assert.equal(p3.items.length, 1);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextOffset, null);
});

test("fleet_pr_audit and paginated fleet_session_lifecycle wire end-to-end through tools, routes, and RemoteFleetCapability", async () => {
  const captured = [];
  const mockSupervisor = {
    getState: () => ({ mode: "auto", questions: [], actions: [], snapshot: { threads: [] } }),
    getSessionLifecycleAudit: async (opts) => {
      captured.push({ fn: "lifecycle", opts });
      return { total: 5, totalUnarchived: 5, totalMatching: 5, offset: opts.offset ?? 0, limit: opts.limit ?? 40, hasMore: false, nextOffset: null, counts: {}, sessions: [] };
    },
    auditOpenPrs: async (opts) => {
      captured.push({ fn: "pr_audit", opts });
      return { total: 10, totalMatching: 2, offset: opts.offset ?? 0, limit: opts.limit ?? 50, hasMore: false, nextOffset: null, counts: { ready_to_merge: 2 }, prs: [] };
    }
  };

  // Tool registry check
  const registry = new ToolRegistry();
  registerFleetTools(registry, mockSupervisor);
  assert.ok(registry.has("fleet_pr_audit"));
  const toolRes = await registry.get("fleet_pr_audit").handler({ scope: "mine", status: "ready_to_merge", offset: 10, limit: 25 }, {});
  assert.equal(toolRes.total, 10);
  assert.equal(captured[0].opts.offset, 10);
  assert.equal(captured[0].opts.status, "ready_to_merge");

  // RemoteFleetCapability check (distiller-a270 -> buildbot3 relay path)
  const cap = createFleetCapability(mockSupervisor);
  const remotePr = await cap.invoke("request", {
    method: "GET",
    path: "/fleet/api/prs/audit",
    body: { scope: "repo", repo: "acme/app", status: "orphaned_no_agent", onlyOrphaned: true, offset: 5, limit: 20 }
  });
  assert.equal(remotePr.response.status, 200);
  assert.equal(captured[1].opts.repo, "acme/app");
  assert.equal(captured[1].opts.onlyOrphaned, true);
  assert.equal(captured[1].opts.offset, 5);

  const remoteLc = await cap.invoke("request", {
    method: "GET",
    path: "/fleet/api/sessions/lifecycle",
    body: { status: "ready_to_archive", repo: "buildbetter", query: "qa", offset: 200, limit: 100 }
  });
  assert.equal(remoteLc.response.status, 200);
  assert.equal(captured[2].opts.repo, "buildbetter");
  assert.equal(captured[2].opts.query, "qa");
  assert.equal(captured[2].opts.offset, 200);

  // Direct route handler check
  const route = createFleetRoute({ supervisor: mockSupervisor });
  assert.equal(typeof route, "function");
});
