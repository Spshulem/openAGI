import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditOpenPrs, buildSessionJoinMaps, classifyOpenPr, extractPreviewUrls, matchSessionsForPr, normalizeAuditPrNode } from "../src/fleet/pr-audit.js";
import { GithubThrottle } from "../src/fleet/github-throttle.js";
import { buildSessionLifecycleAudit } from "../src/fleet/session-lifecycle.js";
import { FleetSessionIndex } from "../src/fleet/session-index.js";
import { SupervisorWalkthrough, walkthroughItems } from "../src/fleet/walkthrough.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";

const NOW = Date.parse("2026-12-05T03:00:00.000Z");

test("an old shared checkout PR cannot claim unrelated native sessions after a restart", () => {
  const repo = "acme/app";
  const rows = ["codex:a", "claude:b", "codex:c"].map((key, i) => ({
    key, repo, prRefs: [], lastActivityAt: "2026-11-01T03:00:00Z", agentStatus: "idle",
    ...(i === 2 ? { prRefs: ["acme/app#87"] } : {})
  }));
  const supervisor = {
    allDiscoveredThreads: new Map(rows.map(t => [t.key, t])),
    sessionIndex: { listSessionsSync: () => rows.map(t => ({
      key: t.key, repo, prRefs: ["acme/app#87"], transcriptPath: "/local/" + t.key,
      transcriptExcerpt: t.key === "claude:b" ? "I opened https://github.com/acme/app/pull/87" : "No issue here"
    })) }
  };
  const listed = buildSessionLifecycleAudit(supervisor, { now: NOW }).sessions;
  const unrelated = listed.find(s => s.key === "codex:a");
  assert.equal(unrelated.prRef, null);
  assert.notEqual(unrelated.lifecycleStatus, "ready_to_archive");
  const owners = matchSessionsForPr({ ref: "acme/app#87", repo, number: 87 }, buildSessionJoinMaps(supervisor, { now: NOW }));
  assert.deepEqual(owners.map(t => t.key).sort(), ["claude:b", "codex:c"]);
  assert.equal(listed.find(s => s.key === "claude:b").prRef, "acme/app#87");
});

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

test("PR #461 Round 2 regressions: unknown mergeability blocked from ready_to_merge, fresh reopened audit beats older CLOSED cache, and paseo-migrated identities excluded", async (t) => {
  // 1. Unknown mergeability / mergeState must NEVER be classified ready_to_merge, even when CI is SUCCESS.
  const unknownMergeable = normalizeAuditPrNode(
    makePrNode({ number: 301, title: "Green CI unknown mergeability", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", ciState: "SUCCESS" }),
    { now: NOW }
  );
  const ownedUnknown = classifyOpenPr(unknownMergeable, { associatedSessions: [{ key: "paseo:srv_bb3.live1" }] });
  assert.notEqual(ownedUnknown.status, "ready_to_merge", "UNKNOWN mergeability with live session must not recommend merge");
  assert.equal(ownedUnknown.status, "needs_review_or_decision");
  assert.match(ownedUnknown.reason, /mergeability unknown/i);

  const orphanUnknown = classifyOpenPr(unknownMergeable, { associatedSessions: [] });
  assert.notEqual(orphanUnknown.status, "ready_to_merge", "UNKNOWN mergeability without session must not recommend merge");
  assert.equal(orphanUnknown.status, "orphaned_no_agent");
  assert.match(orphanUnknown.reason, /mergeability unknown/i);

  const unknownStateOnly = normalizeAuditPrNode(
    makePrNode({ number: 302, title: "Green CI mergeable but UNKNOWN mergeState", mergeable: "MERGEABLE", mergeStateStatus: "UNKNOWN", ciState: "SUCCESS" }),
    { now: NOW }
  );
  assert.notEqual(classifyOpenPr(unknownStateOnly, { associatedSessions: [{ key: "paseo:srv_bb3.live1" }] }).status, "ready_to_merge");

  // 2. Fresh OPEN audit record must NOT be overwritten by older persisted/in-memory CLOSED reads;
  //    conversely, a fresher MERGED live read must beat an older OPEN audit record.
  const olderAt = "2026-12-01T00:00:00.000Z";
  const auditAt = Date.parse("2026-12-04T12:00:00.000Z");
  const newerAt = Date.parse("2026-12-05T02:00:00.000Z");
  const mockSupLifecycle = {
    now: () => NOW,
    allDiscoveredThreads: new Map([
      [
        "paseo:srv_bb3.reopened_owner",
        {
          key: "paseo:srv_bb3.reopened_owner",
          title: "Reopened PR session",
          repo: "acme/app",
          branch: "main",
          agentStatus: "idle",
          lastActivityAt: "2026-11-20T00:00:00.000Z",
          prRefs: ["acme/app#401"]
        }
      ],
      [
        "paseo:srv_bb3.fresh_merged_owner",
        {
          key: "paseo:srv_bb3.fresh_merged_owner",
          title: "Freshly merged PR session",
          repo: "acme/app",
          branch: "feat/fresh-merged",
          agentStatus: "idle",
          lastActivityAt: "2026-11-20T00:00:00.000Z",
          prRefs: ["acme/app#402"]
        }
      ]
    ]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrAuditByRef: new Map([
      ["acme/app#401", { ref: "acme/app#401", repo: "acme/app", state: "OPEN", headRef: "feat/reopened", headOid: "newhead401", fetchedAt: auditAt, updatedAt: "2026-12-04T11:00:00.000Z", _fromPrAudit: true }],
      ["acme/app#402", { ref: "acme/app#402", repo: "acme/app", state: "OPEN", headRef: "feat/fresh-merged", headOid: "head402", fetchedAt: auditAt, updatedAt: "2026-12-04T11:00:00.000Z", _fromPrAudit: true }]
    ]),
    lastPrReads: new Map([
      ["acme/app#401", { ref: "acme/app#401", state: "CLOSED", closedAt: olderAt, readAt: olderAt, headOid: "oldhead401" }],
      ["acme/app#402", { ref: "acme/app#402", state: "MERGED", mergedAt: new Date(newerAt).toISOString(), readAt: new Date(newerAt).toISOString(), headOid: "head402" }]
    ]),
    lastPrs: new Map([
      ["paseo:srv_bb3.reopened_owner", { ref: "acme/app#401", state: "CLOSED", closedAt: olderAt, readAt: olderAt, headOid: "oldhead401" }],
      ["acme/app#401", { ref: "acme/app#401", state: "CLOSED", closedAt: olderAt, readAt: olderAt, headOid: "oldhead401" }]
    ]),
    prReadAt: new Map([
      ["acme/app#401", Date.parse(olderAt)],
      ["acme/app#402", newerAt]
    ]),
    activeWork: { state: { items: [] } },
    store: {
      state: {
        snapshot: { threads: [] },
        questions: [],
        terminalPrs: { "acme/app#401": { state: "CLOSED", closedAt: olderAt } },
        lastPrReads: { "acme/app#401": { ref: "acme/app#401", state: "CLOSED", closedAt: olderAt, readAt: olderAt } }
      },
      openQuestions: () => [],
      sessionTags: () => ({}),
      preferences: () => ({})
    }
  };
  const lc = buildSessionLifecycleAudit(mockSupLifecycle, { now: NOW, limit: 20 });
  const reopenedRow = lc.sessions.find((s) => s.key === "paseo:srv_bb3.reopened_owner");
  assert.ok(reopenedRow);
  assert.equal(reopenedRow.prState, "OPEN", "fresher OPEN audit state must beat older cached CLOSED reads");
  assert.equal(reopenedRow.lifecycleStatus, "stalled_needs_nudge", "reopened PR session must not be marked ready_to_archive");

  const mergedRow = lc.sessions.find((s) => s.key === "paseo:srv_bb3.fresh_merged_owner");
  assert.ok(mergedRow);
  assert.equal(mergedRow.prState, "MERGED", "fresher MERGED live read must beat older OPEN audit state");
  assert.equal(mergedRow.lifecycleStatus, "ready_to_archive");

  // 3. Migrated legacy Codex/Claude identities (excluded: "paseo-migrated" or aliased by Paseo)
  //    must NEVER count as live PR owners — even if also present in knownThreads or sessionIndex!
  const dir = tmpDir("pr-audit-migrated-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionIndex = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => sessionIndex.close());
  await sessionIndex.indexThreads([
    {
      key: "codex:legacy_migrated_1",
      kind: "codex",
      title: "Legacy migrated Codex thread",
      repo: "acme/app",
      branch: "feat/pr-501",
      agentStatus: "idle",
      prRefs: ["acme/app#501"],
      lastActivityAt: "2026-12-04T20:00:00.000Z"
    },
    {
      key: "claude:legacy_alias_2",
      kind: "claude",
      title: "Legacy aliased Claude thread",
      repo: "acme/app",
      branch: "feat/pr-502",
      agentStatus: "idle",
      prRefs: ["acme/app#502"],
      lastActivityAt: "2026-12-04T20:00:00.000Z"
    }
  ], { embedBudget: 0 });

  const migratedSup = {
    now: () => NOW,
    config: { bins: { gh: "gh" } },
    sessionIndex,
    allDiscoveredThreads: new Map([
      [
        "paseo:srv_bb3.migrated_holder",
        {
          key: "paseo:srv_bb3.migrated_holder",
          kind: "paseo",
          title: "Migrated Paseo chat (archived)",
          archived: true,
          meta: { aliases: ["claude:legacy_alias_2"] },
          lastActivityAt: "2026-12-04T21:00:00.000Z"
        }
      ]
    ]),
    knownThreads: new Map([
      [
        "codex:legacy_migrated_1",
        {
          key: "codex:legacy_migrated_1",
          kind: "codex",
          title: "Legacy migrated Codex thread",
          repo: "acme/app",
          branch: "feat/pr-501",
          excluded: "paseo-migrated",
          prRefs: ["acme/app#501"],
          lastActivityAt: "2026-12-04T20:00:00.000Z"
        }
      ]
    ]),
    lastThreads: new Map(),
    activeWork: { state: { items: [{ id: "aw_1", prRef: "acme/app#501", owner: { threadKey: "codex:legacy_migrated_1" } }] } },
    store: { state: { snapshot: { threads: [] }, questions: [], terminalPrs: {}, lastPrReads: {} }, openQuestions: () => [], sessionTags: () => ({}), preferences: () => ({}) },
    deps: {
      run: async (_bin, args) => {
        if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: "Spshulem\n", stderr: "" };
        const qArg = args.find((a) => a.startsWith("q=")) || "";
        if (qArg.includes("user:Spshulem")) {
          return { code: 0, stdout: JSON.stringify({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }), stderr: "" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              search: {
                issueCount: 2,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  makePrNode({ repo: "acme/app", number: 501, title: "PR with only migrated codex owner", headRefName: "feat/pr-501", mergeStateStatus: "BLOCKED", ciState: "FAILURE" }),
                  makePrNode({ repo: "acme/app", number: 502, title: "PR with only aliased claude owner", headRefName: "feat/pr-502", mergeStateStatus: "BLOCKED", ciState: "FAILURE" })
                ]
              }
            }
          }),
          stderr: ""
        };
      }
    }
  };
  const auditRes = await auditOpenPrs(migratedSup, { scope: "mine", force: true });
  assert.equal(auditRes.total, 2);
  assert.equal(auditRes.agentCoverage.withLiveAgent, 0, "paseo-migrated and aliased legacy identities must never count as live PR owners");
  assert.equal(auditRes.agentCoverage.orphaned, 2);
  assert.equal(auditRes.counts.orphaned_no_agent, 2);
  for (const row of auditRes.prs) {
    assert.equal(row.hasLiveAgent, false);
    assert.equal(row.associatedSessions.length, 0);
  }
});

test("PR #461 Round 3 regressions: configured readiness gates enforced, fresher failing audit invalidates cached green CI, transcript mentions carry to lifecycle, and author-filtered sweeps prune closed PRs", async (t) => {
  // 1. Repo with configured required check (buildbetter-app/buildbetter -> BuildBot3 full verification):
  //    green aggregate CI WITHOUT the required check must NOT be classified ready_to_merge!
  const missingGateNode = makePrNode({
    repo: "buildbetter-app/buildbetter",
    number: 9901,
    title: "PR missing BuildBot3 full verification",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ciState: "SUCCESS"
  });
  missingGateNode.commits.nodes[0].commit.statusCheckRollup.contexts = {
    pageInfo: { hasNextPage: false },
    nodes: [{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }]
  };
  const prMissingGate = normalizeAuditPrNode(missingGateNode, { now: NOW });
  assert.equal(prMissingGate.gates.length, 1);
  assert.equal(prMissingGate.gates[0].state, null);
  const clsMissing = classifyOpenPr(prMissingGate, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.equal(clsMissing.status, "needs_agent_fix", "missing required gate must not be ready_to_merge");
  assert.match(clsMissing.reason, /required check missing/i);

  // When BuildBot3 full verification IS passing in contexts -> ready_to_merge!
  const passingGateNode = makePrNode({
    repo: "buildbetter-app/buildbetter",
    number: 9902,
    title: "PR with BuildBot3 full verification green",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ciState: "SUCCESS"
  });
  passingGateNode.commits.nodes[0].commit.statusCheckRollup.contexts = {
    pageInfo: { hasNextPage: false },
    nodes: [{ __typename: "CheckRun", name: "BuildBot3 full verification", status: "COMPLETED", conclusion: "SUCCESS" }]
  };
  const prPassingGate = normalizeAuditPrNode(passingGateNode, { now: NOW });
  assert.equal(classifyOpenPr({ ...prPassingGate, qa: { required: false } }, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] }).status, "ready_to_merge");

  // 2. Fresher audit reporting FAILURE + BLOCKED on the SAME open PR head must invalidate
  //    older full-read SUCCESS CI so lifecycle never classifies the session as ready_to_merge!
  const olderReadAt = "2026-12-04T10:00:00.000Z";
  const newerAuditMs = Date.parse("2026-12-05T02:00:00.000Z");
  const ciInvalidationSup = {
    now: () => NOW,
    allDiscoveredThreads: new Map([
      [
        "paseo:srv_bb3.ci_regressed",
        {
          key: "paseo:srv_bb3.ci_regressed",
          title: "PR whose CI just failed",
          repo: "acme/app",
          branch: "feat/ci-regressed",
          agentStatus: "idle",
          lastActivityAt: "2026-12-04T20:00:00.000Z",
          prRefs: ["acme/app#701"]
        }
      ]
    ]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrAuditByRef: new Map([
      [
        "acme/app#701",
        {
          ref: "acme/app#701",
          repo: "acme/app",
          state: "OPEN",
          headRef: "feat/ci-regressed",
          headOid: "samehead701",
          mergeable: "MERGEABLE",
          mergeState: "BLOCKED",
          ciState: "FAILURE",
          ci: { state: "FAILURE" },
          unresolvedThreads: 0,
          fetchedAt: newerAuditMs,
          _fromPrAudit: true
        }
      ]
    ]),
    lastPrReads: new Map([
      [
        "acme/app#701",
        {
          ref: "acme/app#701",
          repo: "acme/app",
          state: "OPEN",
          headRef: "feat/ci-regressed",
          headOid: "samehead701",
          mergeable: "MERGEABLE",
          mergeState: "CLEAN",
          ci: { state: "SUCCESS", failing: [], pending: [] },
          unresolvedThreads: 0,
          readAt: olderReadAt
        }
      ]
    ]),
    lastPrs: new Map(),
    prReadAt: new Map([["acme/app#701", Date.parse(olderReadAt)]]),
    activeWork: { state: { items: [] } },
    store: {
      state: { snapshot: { threads: [] }, questions: [], terminalPrs: {}, lastPrReads: {} },
      openQuestions: () => [],
      sessionTags: () => ({}),
      preferences: () => ({})
    }
  };
  const lcCi = buildSessionLifecycleAudit(ciInvalidationSup, { now: NOW, limit: 10 });
  const regressedRow = lcCi.sessions.find((s) => s.key === "paseo:srv_bb3.ci_regressed");
  assert.ok(regressedRow);
  assert.notEqual(regressedRow.lifecycleStatus, "ready_to_merge", "fresher failing audit must invalidate stale green CI read");
  assert.equal(regressedRow.lifecycleStatus, "stalled_needs_nudge");

  // 3. Transcript-mention PR association ("Opened PR #812" on generic branch `main`)
  //    carries cleanly from auditOpenPrs() into buildSessionLifecycleAudit()!
  // 4. Author-filtered complete sweep prunes closed/merged PRs for that author while keeping other authors!
  const dir = tmpDir("pr-audit-r3-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionIndex = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => sessionIndex.close());
  await sessionIndex.indexThreads([
    {
      key: "paseo:srv_bb3.mention_owner",
      kind: "paseo",
      title: "Fix checkout flow",
      repo: "acme/app",
      branch: "main",
      agentStatus: "idle",
      prRefs: [],
      lastAgentText: "Opened PR #812 for the checkout fix.",
      lastActivityAt: "2026-11-10T10:00:00.000Z"
    }
  ], { embedBudget: 0 });

  let phase = 1;
  const supR3 = {
    now: () => NOW,
    config: { bins: { gh: "gh" } },
    sessionIndex,
    allDiscoveredThreads: new Map([
      [
        "paseo:srv_bb3.mention_owner",
        {
          key: "paseo:srv_bb3.mention_owner",
          title: "Fix checkout flow",
          repo: "acme/app",
          branch: "main",
          agentStatus: "idle",
          prRefs: [],
          lastActivityAt: "2026-11-10T10:00:00.000Z"
        }
      ]
    ]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrAuditByRef: new Map([
      ["acme/app#813", { ref: "acme/app#813", repo: "acme/app", author: "otherdev", state: "OPEN", headRef: "feat/other", _fromPrAudit: true, _auditScope: "repo", fetchedAt: NOW - 1000 }]
    ]),
    activeWork: { state: { items: [] } },
    store: { state: { snapshot: { threads: [] }, questions: [], terminalPrs: {}, lastPrReads: {} }, openQuestions: () => [], sessionTags: () => ({}), preferences: () => ({}) },
    deps: {
      run: async () => ({
        code: 0,
        stdout: JSON.stringify({
          data: {
            search: {
              issueCount: phase === 1 ? 1 : 0,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: phase === 1
                ? [makePrNode({ repo: "acme/app", number: 812, title: "Checkout fix", headRefName: "feat/checkout-812", mergeStateStatus: "BLOCKED", ciState: "FAILURE" })]
                : []
            }
          }
        }),
        stderr: ""
      })
    }
  };

  // Phase 1: author-filtered audit finds PR #812 and associates mention_owner via transcript mention.
  const r3Audit1 = await auditOpenPrs(supR3, { scope: "repo", repo: "acme/app", author: "Spshulem", refresh: true });
  assert.equal(r3Audit1.prs.length, 1);
  assert.equal(r3Audit1.prs[0].hasLiveAgent, true);
  assert.equal(r3Audit1.prs[0].associatedSessions[0].key, "paseo:srv_bb3.mention_owner");
  const lcWithMention = buildSessionLifecycleAudit(supR3, { now: NOW, limit: 10 });
  const mentionRow1 = lcWithMention.sessions.find((s) => s.key === "paseo:srv_bb3.mention_owner");
  assert.equal(mentionRow1.prRef, "acme/app#812", "transcript-mention PR association must carry into lifecycle audit");
  assert.equal(mentionRow1.lifecycleStatus, "stalled_needs_nudge", "dormant session owning open PR via transcript mention must not be ready_to_archive");

  // Phase 2: PR #812 closes; refreshed complete author-filtered sweep returns 0 PRs ->
  //          prunes Spshulem's closed PR #812 while preserving otherdev's #813!
  phase = 2;
  await auditOpenPrs(supR3, { scope: "repo", repo: "acme/app", author: "Spshulem", refresh: true });
  assert.equal(supR3.lastPrAuditByRef.has("acme/app#812"), false, "author-filtered complete sweep must prune stale closed PRs for that author");
  assert.equal(supR3.lastPrAuditByRef.has("acme/app#813"), true, "author-filtered sweep must preserve other authors' cached PR records");
  const lcAfterClose = buildSessionLifecycleAudit(supR3, { now: NOW, limit: 10 });
  const mentionRow2 = lcAfterClose.sessions.find((s) => s.key === "paseo:srv_bb3.mention_owner");
  assert.equal(mentionRow2.lifecycleStatus, "ready_to_archive", "once author's PR #812 is pruned, dormant session becomes ready_to_archive");
});

test("PR #461 Round 4 regressions: SKIPPED/NEUTRAL required checks block ready_to_merge and configured uiPathPrefixes hold merge until UI QA is verified", () => {
  // 1. Required check with SKIPPED or NEUTRAL conclusion must NOT satisfy readiness gate!
  const skippedNode = makePrNode({
    repo: "buildbetter-app/buildbetter",
    number: 9951,
    title: "PR with skipped required check",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ciState: "SUCCESS"
  });
  skippedNode.commits.nodes[0].commit.statusCheckRollup.contexts = {
    pageInfo: { hasNextPage: false },
    nodes: [{ __typename: "CheckRun", name: "BuildBot3 full verification", status: "COMPLETED", conclusion: "SKIPPED" }]
  };
  const prSkipped = normalizeAuditPrNode(skippedNode, { now: NOW });
  assert.equal(prSkipped.gates[0].state, "SKIPPED");
  const clsSkipped = classifyOpenPr(prSkipped, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.equal(clsSkipped.status, "needs_agent_fix", "SKIPPED required check must never be ready_to_merge");
  assert.match(clsSkipped.reason, /required check skipped/i);

  const neutralNode = makePrNode({
    repo: "buildbetter-app/buildbetter",
    number: 9952,
    title: "PR with neutral required check",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ciState: "SUCCESS"
  });
  neutralNode.commits.nodes[0].commit.statusCheckRollup.contexts = {
    pageInfo: { hasNextPage: false },
    nodes: [{ __typename: "CheckRun", name: "BuildBot3 full verification", status: "COMPLETED", conclusion: "NEUTRAL" }]
  };
  const prNeutral = normalizeAuditPrNode(neutralNode, { now: NOW });
  assert.equal(prNeutral.gates[0].state, "NEUTRAL");
  assert.equal(classifyOpenPr(prNeutral, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] }).status, "needs_agent_fix");

  // 2. Repo with configured uiPathPrefixes must NOT recommend merge until UI QA is verified!
  const uiConfig = { uiPathPrefixes: { "acme/ui-app": ["ui/"] } };
  const uiUnverifiedNode = makePrNode({
    repo: "acme/ui-app",
    number: 9953,
    title: "Update checkout UI",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ciState: "SUCCESS"
  });
  const prUiUnverified = normalizeAuditPrNode(uiUnverifiedNode, { now: NOW, config: uiConfig });
  assert.equal(prUiUnverified.uiQaPolicyConfigured, true);
  const clsUnverified = classifyOpenPr(prUiUnverified, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.notEqual(clsUnverified.status, "ready_to_merge", "unverified UI QA repo must not recommend merge");
  assert.equal(clsUnverified.status, "needs_review_or_decision");
  assert.match(clsUnverified.reason, /UI QA unverified/i);

  // Explicit missing UI QA -> needs_agent_fix; verified freshOnHead UI QA -> ready_to_merge!
  const clsMissingQa = classifyOpenPr({ ...prUiUnverified, qa: { required: true, freshOnHead: false } }, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.equal(clsMissingQa.status, "needs_agent_fix");
  assert.match(clsMissingQa.reason, /Current head commit has no verified UI QA \/ visual preview yet/i);

  const clsFreshQa = classifyOpenPr({ ...prUiUnverified, qa: { required: true, freshOnHead: true } }, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.equal(clsFreshQa.status, "ready_to_merge");
});

test("normalizeAuditPrNode and classifyOpenPr enforce current-head Codex review before ready_to_merge", async () => {
  const staleSummary = [
    "<!-- codex-pull-request-review-summary -->",
    "| Task | Status | Commit | Details |",
    "| 📝 **Code Review** | ✅ **Completed** 2m ago | `dead111` | New commits |"
  ].join("\n");
  const headSummary = [
    "<!-- codex-pull-request-review-summary -->",
    "| Task | Status | Commit | Details |",
    "| 📝 **Code Review** | ✅ **Completed** 1m ago | `beef222` | New commits |"
  ].join("\n");

  const staleNode = normalizeAuditPrNode({
    repository: { nameWithOwner: "acme/api", isArchived: false },
    number: 811,
    title: "Stale Codex review PR",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    changedFiles: 2,
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [{ body: staleSummary }] },
    commits: { nodes: [{ commit: { oid: "beef2229999", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
  });
  assert.equal(staleNode.codexReview?.reviewedHead, false);
  assert.equal(staleNode.codexReview?.sha, "dead111");
  const clsStale = classifyOpenPr(staleNode, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.equal(clsStale.status, "needs_agent_fix");
  assert.match(clsStale.reason, /Codex review not on head/i);

  const truncatedNode = normalizeAuditPrNode({
    repository: { nameWithOwner: "acme/api", isArchived: false },
    number: 812,
    title: "Truncated comments without Codex summary on last page",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    changedFiles: 2,
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: true }, nodes: [{ body: "LGTM" }] },
    commits: { nodes: [{ commit: { oid: "beef2229999", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
  });
  assert.equal(truncatedNode.codexReview?.reviewedHead, false);
  const clsTrunc = classifyOpenPr(truncatedNode, { associatedSessions: [{ key: "paseo:srv_bb3.s1" }] });
  assert.equal(clsTrunc.status, "needs_review_or_decision");
  assert.match(clsTrunc.reason, /Codex review unverified/i);

  // Full same-head read with stale Codex summary blocks merge even if audit had no comments;
  // full same-head read with verified Codex review resolves truncated audit comments.
  const searchPayload = {
    data: {
      search: {
        issueCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            repository: { nameWithOwner: "acme/api", isArchived: false },
            number: 813,
            title: "Green PR with stale full-read Codex review",
            isDraft: false,
            headRefName: "fix/stale-codex",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "APPROVED",
            changedFiles: 2,
            reviewThreads: { totalCount: 0, nodes: [] },
            comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            commits: { nodes: [{ commit: { oid: "cafe3339999", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
          },
          {
            repository: { nameWithOwner: "acme/api", isArchived: false },
            number: 814,
            title: "Green PR with current-head Codex summary",
            isDraft: false,
            headRefName: "fix/fresh-codex",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "APPROVED",
            changedFiles: 2,
            reviewThreads: { totalCount: 0, nodes: [] },
            comments: { pageInfo: { hasPreviousPage: false }, nodes: [{ body: headSummary }] },
            commits: { nodes: [{ commit: { oid: "beef2229999", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
          }
        ]
      }
    }
  };
  const supervisor = {
    allDiscoveredThreads: new Map([
      ["paseo:srv_bb3.s813", { key: "paseo:srv_bb3.s813", title: "s813", repo: "acme/api", branch: "fix/stale-codex", prRefs: ["acme/api#813"] }],
      ["paseo:srv_bb3.s814", { key: "paseo:srv_bb3.s814", title: "s814", repo: "acme/api", branch: "fix/fresh-codex", prRefs: ["acme/api#814"] }]
    ]),
    lastPrReads: new Map([
      ["acme/api#813", { ref: "acme/api#813", headOid: "cafe3339999", codexReview: { reviewedHead: false, sha: "0000aaa" } }],
      // Older stale full read on #814 must NOT override fresh audit confirmation on beef2229999
      ["acme/api#814", { ref: "acme/api#814", headOid: "beef2229999", codexReview: { reviewedHead: false, sha: "dead111" } }]
    ]),
    lastPrs: new Map()
  };
  const res = await auditOpenPrs(supervisor, {
    scope: "repo",
    repo: "acme/api",
    refresh: true,
    run: async () => ({ code: 0, stdout: JSON.stringify(searchPayload), stderr: "" })
  });
  const byNum = new Map(res.prs.map((p) => [p.number, p]));
  assert.equal(byNum.get(813).auditStatus, "needs_agent_fix");
  assert.match(byNum.get(813).reason, /Codex review not on head/i);
  assert.equal(byNum.get(814).auditStatus, "ready_to_merge");
});

test("buildSessionLifecycleAudit preserves unread review threads when merging newer partial audit over older clean full read", () => {
  const t1 = "2026-12-05T01:00:00Z";
  const t2 = "2026-12-05T02:00:00Z";
  const thread = {
    key: "paseo:srv_bb3.threads-trunc",
    title: "PR with newly added threads beyond first 20",
    repo: "acme/api",
    branch: "feat/many-threads",
    agentStatus: "idle",
    prRefs: ["acme/api#901"],
    lastActivityAt: t2
  };
  const olderFullRead = {
    ref: "acme/api#901",
    repo: "acme/api",
    number: 901,
    state: "OPEN",
    isDraft: false,
    headOid: "abc12345",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    reviewDecision: "APPROVED",
    ci: { state: "SUCCESS" },
    unresolvedThreads: 0,
    threadsTruncated: false,
    fetchedAt: t1
  };
  const newerPartialAudit = {
    ref: "acme/api#901",
    repo: "acme/api",
    number: 901,
    state: "OPEN",
    isDraft: false,
    headOid: "abc12345",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    reviewDecision: "APPROVED",
    ciState: "SUCCESS",
    ci: { state: "SUCCESS" },
    unresolvedThreads: 0,
    hasUninspectedThreads: true,
    _fromPrAudit: true,
    fetchedAt: t2
  };
  const audit = buildSessionLifecycleAudit({
    allDiscoveredThreads: new Map([[thread.key, thread]]),
    lastPrReads: new Map([["acme/api#901", olderFullRead]]),
    lastPrAuditByRef: new Map([["acme/api#901", newerPartialAudit]]),
    lastPrs: new Map(),
    store: { state: { snapshot: { threads: [] }, cards: [] } }
  });
  assert.equal(audit.sessions.length, 1);
  assert.notEqual(audit.sessions[0].lifecycle, "ready_to_merge", "newer audit with hasUninspectedThreads must NOT inherit older threadsTruncated=false as ready_to_merge");
});

test("PR #461 Round 6 regressions: canonicalize stale thread-key PR aliases before indexing and preserve collected PRs when a later scope query fails", async () => {
  // 1. Older OPEN alias in lastPrs under thread key + newer CLOSED by-ref read in lastPrReads
  //    must NOT index the closed PR as open in openPrsByRepoBranch / openPrsByRepoNum.
  const t1 = "2026-12-05T01:00:00Z";
  const t2 = "2026-12-05T03:00:00Z";
  const dormantSession = {
    key: "paseo:srv_bb3.dormant_branch_only",
    title: "Dormant branch-associated session",
    repo: "acme/api",
    branch: "feat/closed-pr-alias",
    agentStatus: "idle",
    prRefs: [],
    lastActivityAt: "2026-11-01T00:00:00Z"
  };
  const olderOpenAlias = {
    ref: "acme/api#955",
    repo: "acme/api",
    number: 955,
    headRef: "feat/closed-pr-alias",
    state: "OPEN",
    isDraft: false,
    headOid: "abc1234",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    reviewDecision: "APPROVED",
    ci: { state: "SUCCESS" },
    unresolvedThreads: 0,
    fetchedAt: t1
  };
  const newerClosedByRef = {
    ...olderOpenAlias,
    state: "CLOSED",
    closedAt: t2,
    fetchedAt: t2
  };
  const lifecycle = buildSessionLifecycleAudit({
    allDiscoveredThreads: new Map([[dormantSession.key, dormantSession]]),
    lastPrs: new Map([["paseo:srv_bb3.other_deferred_key", olderOpenAlias]]),
    lastPrReads: new Map([["acme/api#955", newerClosedByRef]]),
    store: { state: { snapshot: { threads: [] }, cards: [] } }
  });
  assert.equal(lifecycle.sessions.length, 1);
  assert.notEqual(lifecycle.sessions[0].lifecycle, "ready_to_merge", "stale OPEN thread-key alias must not make a branch-matched session ready_to_merge when canonical by-ref PR is CLOSED");

  // 2. Default `mine` scope: first query (`author:login`) collects page 1 then hits rate limit on page 2;
  //    second query (`user:login`) fails immediately -> collected PRs from query 1 MUST be preserved as incomplete!
  let callCount = 0;
  const sup = {
    _ghViewerLogin: "spshulem",
    githubThrottle: new GithubThrottle(),
    allDiscoveredThreads: new Map([
      ["paseo:srv_bb3.s960", { key: "paseo:srv_bb3.s960", title: "s960", repo: "acme/api", branch: "feat/p1", prRefs: ["acme/api#960"] }]
    ]),
    lastPrAuditByRef: new Map([
      ["acme/api#959", { ref: "acme/api#959", repo: "acme/api", number: 959, state: "OPEN", _auditScope: "mine", _auditAuthor: "spshulem" }]
    ])
  };
  const res = await auditOpenPrs(sup, {
    scope: "mine",
    refresh: true,
    run: async (_bin, args) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              search: {
                issueCount: 2,
                pageInfo: { hasNextPage: true, endCursor: "c1" },
                nodes: [{
                  repository: { nameWithOwner: "acme/api", isArchived: false },
                  number: 960,
                  title: "Collected before secondary rate limit",
                  isDraft: false,
                  headRefName: "feat/p1",
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  reviewDecision: "APPROVED",
                  changedFiles: 1,
                  reviewThreads: { totalCount: 0, nodes: [] },
                  comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                  commits: { nodes: [{ commit: { oid: "deadbeef1", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
                }]
              }
            }
          }),
          stderr: ""
        };
      }
      return { code: 1, stdout: "", stderr: "You have exceeded a secondary rate limit" };
    }
  });
  assert.equal(res.incomplete, true, "rate limit on later page/query marks audit incomplete");
  assert.equal(res.total, 1, "collected PRs from earlier query must be preserved instead of discarded");
  assert.equal(res.prs[0].ref, "acme/api#960");
  assert.equal(sup.lastPrAuditByRef.has("acme/api#959"), true, "incomplete audit must not prune previously audited PRs");
  assert.equal(sup.lastPrAuditByRef.has("acme/api#960"), true, "collected PRs must still enrich lastPrAuditByRef");

  // 3. Preserving scope membership across mine -> repo -> empty refreshed mine sweeps:
  //    PR discovered in mine and re-audited in repo MUST still be pruned when a subsequent complete mine sweep returns empty!
  const prNode970 = {
    repository: { nameWithOwner: "org/app", isArchived: false },
    number: 970,
    title: "PR that later closes",
    author: { login: "spshulem" },
    isDraft: false,
    headRefName: "feat/mine-then-repo",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    changedFiles: 1,
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { oid: "cafe0970", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
  };
  let phase = "mine1";
  const scopeSup = {
    _ghViewerLogin: "spshulem",
    allDiscoveredThreads: new Map([
      ["paseo:srv_bb3.s970", { key: "paseo:srv_bb3.s970", title: "s970", repo: "org/app", branch: "feat/mine-then-repo", prRefs: ["org/app#970"] }]
    ])
  };
  const scopeRun = async () => ({
    code: 0,
    stdout: JSON.stringify({
      data: {
        search: {
          issueCount: phase === "mine2" ? 0 : 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: phase === "mine2" ? [] : [prNode970]
        }
      }
    }),
    stderr: ""
  });
  await auditOpenPrs(scopeSup, { scope: "mine", refresh: true, run: scopeRun });
  assert.equal(scopeSup.lastPrAuditByRef.has("org/app#970"), true);
  phase = "repo";
  await auditOpenPrs(scopeSup, { scope: "repo", repo: "org/app", refresh: true, run: scopeRun });
  assert.equal(scopeSup.lastPrAuditByRef.has("org/app#970"), true);
  phase = "mine2";
  const afterClose = await auditOpenPrs(scopeSup, { scope: "mine", refresh: true, run: scopeRun });
  assert.equal(afterClose.total, 0);
  assert.equal(scopeSup.lastPrAuditByRef.has("org/app#970"), false, "complete refreshed mine sweep must prune PR previously re-audited under repo scope");

  // 4. PR #461 Round 8 regressions:
  //    a) author: "bob" audit must NOT be pruned by a default mine audit for viewer "alice"
  //    b) complete refreshed audit pruning a closed PR invalidates older OPEN lastPrReads so lifecycle doesn't return ready_to_merge
  //    c) standalone "#123" transcript mention ("Opened #123 for this fix") associates PR in BOTH pr-audit and session-lifecycle!
  const bobPrNode = {
    repository: { nameWithOwner: "otherorg/lib", isArchived: false },
    number: 501,
    title: "Bob PR outside Alice repos",
    author: { login: "bob" },
    isDraft: false,
    headRefName: "bob/feature",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    changedFiles: 2,
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { oid: "b0b0501", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
  };
  const aliceSup = {
    _ghViewerLogin: "alice",
    githubThrottle: new GithubThrottle(),
    allDiscoveredThreads: new Map([
      ["paseo:srv_bb3.bob_s", { key: "paseo:srv_bb3.bob_s", title: "Bob session", repo: "otherorg/lib", branch: "bob/feature", prRefs: ["otherorg/lib#501"], lastActivityAt: "2026-10-01T00:00:00Z" }],
      ["paseo:srv_bb3.alice_closed", { key: "paseo:srv_bb3.alice_closed", title: "Alice closed PR", repo: "alice/app", branch: "alice/closed", prRefs: ["alice/app#502"], lastActivityAt: "2026-10-01T00:00:00Z" }],
      ["paseo:srv_bb3.hash_mention", { key: "paseo:srv_bb3.hash_mention", title: "Hash mention session", repo: "alice/app", branch: "main", prRefs: [], transcriptExcerpt: "Opened #503 for this fix", lastActivityAt: "2026-10-01T00:00:00Z" }]
    ]),
    lastPrReads: new Map([
      ["alice/app#502", {
        ref: "alice/app#502",
        repo: "alice/app",
        number: 502,
        author: "alice",
        state: "OPEN",
        isDraft: false,
        headOid: "a11ce502",
        mergeable: "MERGEABLE",
        mergeState: "CLEAN",
        reviewDecision: "APPROVED",
        ci: { state: "SUCCESS" },
        unresolvedThreads: 0,
        fetchedAt: "2026-12-05T01:00:00Z"
      }]
    ]),
    store: { state: { snapshot: { threads: [] }, cards: [] } }
  };
  await auditOpenPrs(aliceSup, {
    scope: "mine",
    author: "bob",
    refresh: true,
    now: Date.parse("2026-12-05T02:00:00Z"),
    run: async () => ({ code: 0, stdout: JSON.stringify({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [bobPrNode] } } }), stderr: "" })
  });
  assert.equal(aliceSup.lastPrAuditByRef.has("otherorg/lib#501"), true);

  const hashPrNode = {
    repository: { nameWithOwner: "alice/app", isArchived: false },
    number: 503,
    title: "Hash mentioned PR",
    author: { login: "alice" },
    isDraft: false,
    headRefName: "alice/hash-fix",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    changedFiles: 1,
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { oid: "a11ce503", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }
  };
  const aliceAudit = await auditOpenPrs(aliceSup, {
    scope: "mine",
    refresh: true,
    now: Date.parse("2026-12-05T03:00:00Z"),
    run: async () => ({ code: 0, stdout: JSON.stringify({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [hashPrNode] } } }), stderr: "" })
  });
  assert.equal(aliceSup.lastPrAuditByRef.has("otherorg/lib#501"), true, "Alice default mine sweep must NOT prune Bob's author-filtered PR outside Alice repos");
  const pr503 = aliceAudit.prs.find((p) => p.ref === "alice/app#503");
  assert.equal(pr503?.hasLiveAgent, true, "standalone '#503' transcript mention must match session in auditOpenPrs");
  assert.equal(pr503?.associatedSessions?.[0]?.key, "paseo:srv_bb3.hash_mention");

  const lifecycleAfterPrune = buildSessionLifecycleAudit(aliceSup, { now: Date.parse("2026-12-05T03:05:00Z") });
  const byKey = new Map(lifecycleAfterPrune.sessions.map((s) => [s.key, s]));
  assert.notEqual(byKey.get("paseo:srv_bb3.alice_closed")?.lifecycleStatus, "ready_to_merge", "complete refreshed sweep must invalidate stale OPEN full read for closed PR #502");
  assert.equal(byKey.get("paseo:srv_bb3.bob_s")?.lifecycleStatus, "stalled_needs_nudge", "Bob's open PR must stay open after Alice's default mine sweep");
  assert.notEqual(byKey.get("paseo:srv_bb3.hash_mention")?.lifecycleStatus, "ready_to_archive", "standalone '#503' mention must protect session from archival in lifecycle audit");
});

test("pr-audit extracts previewUrl/previewUrls newest-first, supports sort=updated, and runs mine queries concurrently with sort:updated-desc", async () => {
  const comments = [
    { body: "Older deploy: https://old-preview.vercel.app/home" },
    { body: "Dashboard: https://vercel.com/buildbetter/bb-website/HRQPfigQVPBUa2jCPXCuE4vri42a\nPreview: [link](https://bb-website-git-hero.vercel.app/)" }
  ];
  const urls = extractPreviewUrls(comments);
  assert.deepEqual(urls, [
    "https://bb-website-git-hero.vercel.app/",
    "https://old-preview.vercel.app/home"
  ]);

  const seenQueries = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const sup = {
    _ghViewerLogin: "Spshulem",
    allDiscoveredThreads: new Map(),
    store: { state: { snapshot: { threads: [] }, cards: [] } }
  };

  const res = await auditOpenPrs(sup, {
    scope: "mine",
    sort: "updated",
    refresh: true,
    now: NOW,
    run: async (_bin, args) => {
      const qArg = args.find((a) => a.startsWith("q=")) || "";
      seenQueries.push(qArg);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      const nodes = qArg.includes("author:")
        ? [{
            ...makePrNode({ number: 366, title: "Older ready PR", updatedAt: "2026-12-01T00:00:00.000Z", ciState: "SUCCESS", mergeStateStatus: "CLEAN" }),
            comments: { pageInfo: { hasPreviousPage: false }, nodes: comments }
          }]
        : [{
            ...makePrNode({ number: 387, title: "Newest draft PR", isDraft: true, updatedAt: "2026-12-05T02:00:00.000Z" }),
            comments: { pageInfo: { hasPreviousPage: false }, nodes: [{ body: "Live: https://plug-site.netlify.app/" }] }
          }];
      return {
        code: 0,
        stdout: JSON.stringify({ data: { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }),
        stderr: ""
      };
    }
  });

  assert.equal(seenQueries.length, 2);
  assert.ok(seenQueries.every((q) => q.includes("sort:updated-desc")), `expected sort:updated-desc in ${JSON.stringify(seenQueries)}`);
  assert.equal(maxInFlight, 2, "mine queries should execute concurrently");
  assert.deepEqual(res.prs.map((p) => p.number), [387, 366], "sort=updated must place newest draft PR ahead of older ready PR");
  assert.equal(res.prs[0].previewUrl, "https://plug-site.netlify.app/");
  assert.equal(res.prs[1].previewUrl, "https://bb-website-git-hero.vercel.app/");
  assert.equal(res.prs[1].previewUrls.length, 2);
});
