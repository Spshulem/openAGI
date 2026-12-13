import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { classifyThread } from "../src/fleet/classify.js";
import { needsOwnerDecision } from "../src/fleet/cards.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { classifyAsk } from "../src/fleet/decision-context.js";
import { createNotifier } from "../src/fleet/notify.js";
import { BUNDLED_PLAYBOOKS_DIR, loadPlaybooks } from "../src/fleet/playbooks.js";
import { decideThread } from "../src/fleet/policy.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { diagnoseAgentBlocker } from "../src/fleet/watchdog.js";
import {
  extractBlockerSignals,
  findPastResolutionHint,
  findUnblockingSiblings,
  planBlockerUnblock
} from "../src/fleet/blocker-unblock.js";

const MIN = 60_000;

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Spencer's exact Pulumi/IAM operator wall is diagnosed as owner-wall (never idle-no-pr) and fires a decision push alert", async (t) => {
  const now = Date.parse("2026-12-04T20:00:00.000Z");
  const cfg = resolveFleetConfig({ OPENAGI_FLEET_PUSH: "buzzkit" });
  const playbooks = loadPlaybooks({ bundledDir: BUNDLED_PLAYBOOKS_DIR });

  const screenshotReport = [
    "I couldn't complete the deployment because the production gate is blocked on shared Pulumi infrastructure.",
    "- Release: production/v1.323.0",
    "- Target SHA: 154c2b8cf90688830ea69c17de35a4ff7409d6cb",
    "- Failure: shared Pulumi requires creating the staging vector-capacity node group, but BuildBot3 lacks `ec2:CreateLaunchTemplate`.",
    "- Production deployment never started; live REST remains on the previous image (`b2fe3838...`).",
    "- MCP health is still OK: https://mcp.buildbetter.app/health",
    "An authorized infrastructure CI/operator must apply the shared Pulumi change first. Then the pinned production run can be rerun and James's reports can be retested."
  ].join("\n");

  const thread = {
    key: "paseo:srv_bb3.99b1ff99-09b8-476d-97e0-19606876675c",
    kind: "paseo",
    id: "99b1ff99-09b8-476d-97e0-19606876675c",
    title: "Brex",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(now - 90 * MIN).toISOString(),
    lastUserText: "Deploy production/v1.323.0 and retest James's reports",
    lastAgentAt: new Date(now - 2 * MIN).toISOString(),
    lastActivityAt: new Date(now - 2 * MIN).toISOString(),
    lastAgentText: screenshotReport,
    lastAgentFull: screenshotReport,
    meta: { serverId: "srv_bb3" }
  };

  const diag = diagnoseAgentBlocker(thread, { now, limits: cfg.limits });
  assert.equal(diag?.kind, "owner-wall");
  assert.equal(diag?.subkind, "operator-or-infra-wall");
  assert.equal(diag?.ownerBlocker, true);

  const classified = classifyThread(thread, { now, config: cfg });
  assert.equal(classified.state, "needs-human");
  assert.equal(classified.ask?.wall, true);
  assert.equal(classified.ask?.ownerBlocker, true);

  const decision = decideThread(classified, thread, { playbooks, config: cfg, mode: "auto", now });
  assert.equal(decision.action, "ask-user");
  assert.equal(decision.question?.meta?.wall, "true");
  assert.equal(decision.question?.meta?.ownerBlocker, "true");
  assert.equal(needsOwnerDecision(decision.question), true);
  assert.equal(classifyAsk(decision.question), "decision");

  // Verify notifier actually dispatches BOTH Outreach (needsDecision: true) AND BuzzKit push!
  const outreachItems = [];
  const pushedPayloads = [];
  const notifier = createNotifier({
    config: {
      ...cfg,
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      paths: { ...cfg.paths, buzzEndpointFile: "/fake/buzz-endpoint" }
    },
    runtime: {
      outreach: {
        append(item) {
          outreachItems.push(item);
          return { id: `out_${outreachItems.length}` };
        },
        update() {}
      }
    },
    readFile: () => "https://buzz.example.test/push",
    fetchImpl: async (_url, opts) => {
      pushedPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    },
    now: () => new Date(now)
  });

  const notifyRes = await notifier.notifyQuestion({ id: "q_pulumi_wall", status: "open", ...decision.question });
  assert.equal(notifyRes.pushed, true);
  assert.equal(notifyRes.skipped, null);
  assert.equal(outreachItems.length, 1);
  assert.equal(outreachItems[0].needsDecision, true);
  assert.equal(pushedPayloads.length, 1);
  assert.equal(pushedPayloads[0].important, true);
});

test("findUnblockingSiblings finds the owning Pulumi/EKS and main-green sibling sessions while ignoring unrelated feature chats", () => {
  const blockedThread = {
    key: "paseo:srv_bb3.brex",
    kind: "paseo",
    title: "Brex",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: { serverId: "srv_bb3" }
  };
  const pulumiSibling = {
    key: "paseo:srv_bb3.eks_hardening",
    kind: "paseo",
    title: "remote-dev: BuildBot3 disk + steel + EKS hardening",
    repo: "buildbetter-app/buildbetter",
    branch: "chore/bb3-eks-grant-hardening",
    agentStatus: "idle",
    pr: {
      ref: "buildbetter-app/buildbetter#11015",
      title: "chore(pulumi): codify BuildBot3 production EKS grant and limit exec to admin-api",
      files: ["packages/devops/pulumi/resources/shared/buildbot3-eks-access.ts"]
    },
    prRefs: ["buildbetter-app/buildbetter#11015"],
    meta: { serverId: "srv_bb3" }
  };
  const mainRedSibling = {
    key: "paseo:srv_bb3.main_fixer",
    kind: "paseo",
    title: "Owner directive: restore buildbetter-app/buildbetter main to green",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: { serverId: "srv_bb3" }
  };
  const unrelatedFeature = {
    key: "paseo:srv_bb3.feature_ui",
    kind: "paseo",
    title: "Fix marketing header spacing",
    repo: "buildbetter-app/buildbetter",
    branch: "feat/header-spacing",
    agentStatus: "idle",
    meta: { serverId: "srv_bb3" }
  };

  const threadsByKey = new Map([
    [blockedThread.key, blockedThread],
    [pulumiSibling.key, pulumiSibling],
    [mainRedSibling.key, mainRedSibling],
    [unrelatedFeature.key, unrelatedFeature]
  ]);

  // 1. Pulumi/IAM blocker locates the EKS/Pulumi hardening sibling, never the unrelated UI feature chat.
  const pulumiMatch = findUnblockingSiblings({
    blockerText: "Shared Pulumi requires staging-vector-capacity-nodes, but BuildBot3 lacks ec2:CreateLaunchTemplate.",
    blockedThread,
    threadsByKey
  });
  assert.equal(pulumiMatch.siblings[0]?.threadKey, pulumiSibling.key);
  assert.equal(pulumiMatch.siblings.some((s) => s.threadKey === unrelatedFeature.key), false);

  // 2. Red main blocker locates the main-green recovery sibling.
  const mainMatch = findUnblockingSiblings({
    blockerText: "I couldn't finish verification because origin/main is red on buildbetter-app/buildbetter.",
    blockedThread,
    threadsByKey
  });
  assert.equal(mainMatch.siblings[0]?.threadKey, mainRedSibling.key);
  assert.equal(mainMatch.siblings.some((s) => s.threadKey === unrelatedFeature.key), false);

  // 3. Signals detect when the blocked agent already consulted the infra agent.
  const sig = extractBlockerSignals(
    "I worked with the infrastructure agent. It confirmed the blocker is authorization: BuildBot3 lacks ec2:CreateLaunchTemplate.",
    { thread: blockedThread }
  );
  assert.equal(sig.alreadyConsultedSibling, true);
  assert.equal(sig.requiresOperator, true);
  assert.deepEqual(sig.awsActions, ["ec2:CreateLaunchTemplate"]);
});

test("FleetSupervisor auto-coordinates red-main dependency blocker with sibling owner, then resumes blocked session once sibling responds", async (t) => {
  const dataDir = makeTempDir(t, "openagi-blocker-coord-");
  let clock = Date.parse("2026-12-04T20:00:00.000Z");
  const delivered = [];
  const pushed = [];

  const blockedThread = {
    key: "paseo:srv_bb3.feature_blocked",
    kind: "paseo",
    id: "feature_blocked",
    title: "Reports billing export",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 40 * MIN).toISOString(),
    lastUserText: "Verify the billing export branch against main",
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "I couldn't finish verification because origin/main is red on buildbetter-app/buildbetter with secret-token-XYZ987.",
    lastAgentFull: "I couldn't finish verification because origin/main is red on buildbetter-app/buildbetter with secret-token-XYZ987.",
    meta: { serverId: "srv_bb3" }
  };

  let siblingState = {
    key: "paseo:srv_bb3.main_fixer",
    kind: "paseo",
    id: "main_fixer",
    title: "Owner directive: restore buildbetter-app/buildbetter main to green",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 60 * MIN).toISOString(),
    lastUserText: "Keep buildbetter main green",
    lastAgentAt: new Date(clock - 35 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 35 * MIN).toISOString(),
    lastAgentText: "Standing by on main health.",
    meta: { serverId: "srv_bb3" }
  };

  const supervisor = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true },
      paths: { buzzEndpointFile: "/fake/buzz" }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedThread, siblingState],
      listCodexThreads: async () => [],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      readLivePeers: () => new Map(),
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      checkLb: async () => ({ healthy: true }),
      findManagerSession: () => null,
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: req.route ?? "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: "o1", pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supervisor.stop());
  supervisor.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Scan 1: Supervisor delegates the red-main unblock to the owning main-fixer sibling!
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].thread.key, siblingState.key);
  assert.equal(delivered[0].playbook, "blocker-delegate");
  assert.match(delivered[0].message, /Cross-session unblock request/i);
  assert.doesNotMatch(delivered[0].message, /secret-token-XYZ987/, "never echoes raw untrusted transcript into sibling message");
  assert.equal(pushed.length, 0, "does not interrupt owner while sibling is unblocking");

  // Scan 2 (5m later, sibling is actively working): no duplicate ping, no premature owner alert.
  clock += 5 * MIN;
  siblingState = { ...siblingState, agentStatus: "running", lastActivityAt: new Date(clock).toISOString() };
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 1);
  assert.equal(pushed.length, 0);

  // Scan 3 (10m later, sibling finishes fixing main and returns to idle): Supervisor resumes blocked session!
  clock += 10 * MIN;
  siblingState = {
    ...siblingState,
    agentStatus: "idle",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Main is back to green and all required checks pass."
  };
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].thread.key, blockedThread.key);
  assert.equal(delivered[1].playbook, "unblock-dependency");
  assert.match(delivered[1].message, /posted an update on your blocking dependency/i);
});

test("FleetSupervisor immediately enriches and pushes Needs You alert for confirmed operator wall (bypassing review & context hold)", async (t) => {
  const dataDir = makeTempDir(t, "openagi-blocker-alert-");
  const clock = Date.parse("2026-12-04T20:00:00.000Z");
  const delivered = [];
  const pushed = [];

  const blockedReport = [
    "I worked with the infrastructure agent. It confirmed the blocker is authorization, not the report code:",
    "- BuildBot3 is `buildbetter-remote-dev`, which lacks `ec2:CreateLaunchTemplate` and related EKS/node-group permissions.",
    "- The repository has no active infrastructure-apply workflow.",
    "- No authorized apply route is available from this host.",
    "An infrastructure operator or CI role must apply the shared Pulumi change for `staging-vector-capacity-nodes`. After that, I can rerun production/v1.323.0 and verify James's reports."
  ].join("\n");

  const blockedThread = {
    key: "paseo:srv_bb3.brex_v1323",
    kind: "paseo",
    id: "brex_v1323",
    title: "Brex",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 30 * MIN).toISOString(),
    lastUserText: "Proceed with v1.323.0",
    lastAgentAt: new Date(clock - 2 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 2 * MIN).toISOString(),
    lastAgentText: blockedReport,
    lastAgentFull: blockedReport,
    meta: { serverId: "srv_bb3" }
  };

  const infraSibling = {
    key: "paseo:srv_bb3.eks_hardening",
    kind: "paseo",
    id: "eks_hardening",
    title: "remote-dev: BuildBot3 disk + steel + EKS hardening",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    pr: {
      ref: "buildbetter-app/buildbetter#11015",
      title: "chore(pulumi): codify BuildBot3 production EKS grant",
      files: ["packages/devops/pulumi/resources/shared/buildbot3-eks-access.ts"]
    },
    prRefs: ["buildbetter-app/buildbetter#11015"],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 60 * MIN).toISOString(),
    lastAgentAt: new Date(clock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 10 * MIN).toISOString(),
    lastAgentText: "Ready for Pulumi preview review.",
    meta: { serverId: "srv_bb3" }
  };

  const supervisor = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      // Even with background review enabled, confirmed operator walls bypass review delay!
      review: { enabled: true },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedThread, infraSibling],
      listCodexThreads: async () => [],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      readLivePeers: () => new Map(),
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      checkLb: async () => ({ healthy: true }),
      findManagerSession: () => null,
      reviewRunner: async () => ({ verdicts: [] }),
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: "o_wall", pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supervisor.stop());
  supervisor.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Seed a historical owner precedent for Pulumi shared applies.
  supervisor.precedentMemory.recordOwnerDecision({
    question: {
      title: "Shared Pulumi apply blocked on BuildBot3 IAM permissions",
      body: "BuildBot3 lacks ec2:CreateLaunchTemplate for shared Pulumi apply"
    },
    answer: "Ping Spencer with exact pulumi stack and resource name to run locally",
    repo: "buildbetter-app/buildbetter"
  });

  await supervisor.tick({ reason: "test" });

  // Must NOT loop asking the infra sibling again (already confirmed operator wall!)
  assert.equal(delivered.length, 0);
  // Must IMMEDIATELY notify Spencer with enriched sibling + precedent context!
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].threadKey, blockedThread.key);
  assert.equal(pushed[0].meta?.ownerBlocker, "true");
  assert.equal(pushed[0].meta?.wall, "true");
  assert.equal(pushed[0].meta?.siblingThreadKey, infraSibling.key);
  assert.equal(pushed[0].meta?.siblingPrRef, "buildbetter-app/buildbetter#11015");
  assert.match(pushed[0].meta?.precedentRule ?? "", /Ping Spencer with exact pulumi stack/);
  assert.equal(needsOwnerDecision(pushed[0]), true);
  assert.equal(classifyAsk(pushed[0]), "decision");
  assert.match(pushed[0].body, /Consulted sibling: remote-dev: BuildBot3 disk \+ steel \+ EKS hardening \(#11015\)/);
});

test("a local retry cap stays tracked without manufacturing an owner decision", () => {
  const now = Date.parse("2026-12-04T20:00:00.000Z");
  const cfg = resolveFleetConfig({});
  const playbooks = loadPlaybooks({ bundledDir: BUNDLED_PLAYBOOKS_DIR });

  const snagThread = {
    key: "paseo:srv_1.stuck_snag",
    kind: "paseo",
    id: "stuck_snag",
    title: "SQLite lock repair",
    repo: "Spshulem/openAGI",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(now - 90 * MIN).toISOString(),
    lastAgentAt: new Date(now - 30 * MIN).toISOString(),
    lastActivityAt: new Date(now - 30 * MIN).toISOString(),
    lastAgentText: "I hit a wall: Error: database is locked (ERR_SQLITE_ERROR). Couldn't get past it.",
    meta: { serverId: "srv_1" }
  };

  const classified = classifyThread(snagThread, { now, config: cfg });
  assert.equal(classified.state, "stopped");
  assert.equal(classified.snag?.playbook, "unblock-snag");

  // Simulate 2 prior failed unblock-snag attempts (hitting max_attempts=2).
  const ledger = {
    attemptsWithoutProgress: 2,
    lastProgressMark: { head: null, unresolved: null },
    lastNudgeAt: new Date(now - 20 * MIN).toISOString(),
    nudges: [
      { at: new Date(now - 45 * MIN).toISOString(), playbook: "unblock-snag", status: "sent" },
      { at: new Date(now - 20 * MIN).toISOString(), playbook: "unblock-snag", status: "sent" }
    ]
  };
  const dec = decideThread(classified, snagThread, { playbooks, config: cfg, ledger, mode: "auto", now });
  assert.equal(dec.action, "ask-user");
  assert.equal(dec.question?.kind, "stuck");
  assert.equal(dec.question?.meta?.recoveryOwner, "supervisor");
  assert.equal(needsOwnerDecision(dec.question), false);
  assert.equal(classifyAsk(dec.question), "fyi");
  // Older versions promoted every exhausted local playbook to a wall.
  const legacy = { ...dec.question, ownerBlocker: true,
    meta: { blockerKind: "env-or-tool-snag", ownerBlocker: "true" } };
  assert.equal(needsOwnerDecision(legacy), false);
  assert.equal(classifyAsk(legacy), "fyi");
  const wall = { ...legacy, meta: { ...legacy.meta, wall: "true" } };
  assert.equal(needsOwnerDecision(wall), true);
  assert.equal(classifyAsk(wall), "decision");
  assert.equal(needsOwnerDecision({ ...legacy, body: "Agent: blocked on owner approval." }), true);
});

test("a generated reviewer checkpoint stays internal but a real merge or separate choice stays visible", () => {
  const ready = { kind: "ready", status: "open", dedupeKey: "ready:acme/app#42:abc",
    prRef: "acme/app#42", options: ["approved", "later"],
    body: "acme/app#42 at abc: CI green, 0 open threads, review required." };
  assert.equal(needsOwnerDecision(ready), false);
  assert.equal(classifyAsk(ready), "fyi");
  assert.equal(needsOwnerDecision({ ...ready, options: ["merged", "later"] }), true);
  assert.equal(needsOwnerDecision({ ...ready, meta: { ownerGate: "deploy_approval" } }), true);
  assert.equal(needsOwnerDecision({ ...ready, originalMessage: "May I release this after review?" }), true);
});

test("planBlockerUnblock enforces Hard Red Line and escalates production-deploy blockers to owner instead of auto-delegating", () => {
  const plan = planBlockerUnblock({
    blockedThread: { key: "paseo:srv.a", title: "Release v1.323", repo: "buildbetter-app/buildbetter" },
    diagnosis: { kind: "dependency-blocker", subkind: "shared-infra", summary: "Blocked on shared Pulumi before deploy to production" },
    blockerText: "Need to deploy to production and run shared Pulumi apply first.",
    siblings: [{ threadKey: "paseo:srv.infra", label: "remote-dev: infra", routable: true, score: 80, status: "idle" }]
  });
  assert.equal(plan.strategy, "alert_owner");
  assert.equal(plan.ownerBlocker, true);
  assert.match(plan.enrichment, /Owning sibling: remote-dev: infra/);
});

test("FleetSupervisor promotes sibling-confirmed operator wall straight into Needs You owner alert", async (t) => {
  const dataDir = makeTempDir(t, "openagi-sibling-wall-");
  let clock = Date.parse("2026-12-04T20:00:00.000Z");
  const delivered = [];
  const pushed = [];

  const blockedThread = {
    key: "paseo:srv_bb3.deploy_blocked",
    kind: "paseo",
    id: "deploy_blocked",
    title: "Release v1.323",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 40 * MIN).toISOString(),
    lastUserText: "Ship staging release verification",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "I couldn't complete staging verification because the pipeline is blocked on shared Pulumi staging-vector-capacity-nodes.",
    lastAgentFull: "I couldn't complete staging verification because the pipeline is blocked on shared Pulumi staging-vector-capacity-nodes.",
    meta: { serverId: "srv_bb3" }
  };

  let infraSibling = {
    key: "paseo:srv_bb3.infra_owner",
    kind: "paseo",
    id: "infra_owner",
    title: "remote-dev: BuildBot3 Pulumi + EKS hardening",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 60 * MIN).toISOString(),
    lastAgentAt: new Date(clock - 30 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 30 * MIN).toISOString(),
    lastAgentText: "Standing by on BuildBot3 Pulumi & EKS.",
    meta: { serverId: "srv_bb3" }
  };

  const supervisor = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: true },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedThread, infraSibling],
      reviewRunner: async () => ({ verdicts: [] }),
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: "o_sib_wall", pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supervisor.stop());
  supervisor.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Tick 1: delegates shared Pulumi check to infraSibling without bothering Spencer yet.
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].thread.key, infraSibling.key);
  assert.equal(pushed.length, 0);

  // Tick 2: infraSibling replies confirming BuildBot3 lacks ec2:CreateLaunchTemplate and an operator must apply!
  clock += 8 * MIN;
  infraSibling = {
    ...infraSibling,
    agentStatus: "idle",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "BuildBot3 lacks ec2:CreateLaunchTemplate. An infrastructure operator must apply the shared Pulumi change first.",
    lastAgentFull: "BuildBot3 lacks ec2:CreateLaunchTemplate. An infrastructure operator must apply the shared Pulumi change first."
  };
  await supervisor.tick({ reason: "test" });
  const blockedAlert = pushed.find((q) => q.threadKey === blockedThread.key);
  assert.ok(blockedAlert, "blocked session must receive an immediate Needs You owner alert once sibling confirms operator wall");
  assert.equal(blockedAlert.meta?.ownerBlocker, "true");
  assert.equal(needsOwnerDecision(blockedAlert), true);
  assert.equal(classifyAsk(blockedAlert), "decision");
  assert.match(blockedAlert.body, /ec2:CreateLaunchTemplate/i);
  assert.match(blockedAlert.body, /confirmed by remote-dev: BuildBot3 Pulumi \+ EKS hardening/i);
});

test("PR #458 Round 1 regressions: bare #PR refs, completion receipts, busy sibling deferral, and owner stop cancelling unblock watch", async (t) => {
  // 1. Bare "#123" after whitespace matches owning sibling in the same repo.
  const prBlocked = {
    key: "paseo:srv_1.downstream",
    kind: "paseo",
    title: "Downstream API consumer",
    repo: "acme/project",
    agentStatus: "idle",
    meta: { serverId: "srv_1" }
  };
  const prOwner = {
    key: "paseo:srv_1.pr123_owner",
    kind: "paseo",
    title: "Schema migration PR",
    repo: "acme/project",
    prRefs: ["acme/project#123"],
    agentStatus: "idle",
    meta: { serverId: "srv_1" }
  };
  const prMatch = findUnblockingSiblings({
    blockerText: "I couldn't complete verification because this branch is blocked on another PR #123.",
    blockedThread: prBlocked,
    threadsByKey: new Map([[prBlocked.key, prBlocked], [prOwner.key, prOwner]])
  });
  assert.deepEqual(prMatch.signals.prRefs, ["acme/project#123"]);
  assert.equal(prMatch.siblings[0]?.threadKey, prOwner.key);

  // 2. Paseo completion receipt (requiresAttention=true, attentionReason="finished") must NOT suppress sibling coordination,
  // running sibling defers delegation cleanly instead of paging owner, and owner stop cancels resume watch!
  const dataDir = makeTempDir(t, "openagi-r1-regs-");
  let clock = Date.parse("2026-12-04T20:00:00.000Z");
  const delivered = [];
  const pushed = [];

  let blockedThread = {
    key: "paseo:srv_1.blocked_finished",
    kind: "paseo",
    id: "blocked_finished",
    title: "Billing export",
    repo: "acme/project",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 40 * MIN).toISOString(),
    lastUserText: "Verify export against PR #123",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "I couldn't complete verification because this branch is blocked on another PR #123.",
    lastAgentFull: "I couldn't complete verification because this branch is blocked on another PR #123.",
    meta: { serverId: "srv_1", requiresAttention: true, attentionReason: "finished" }
  };
  let busySibling = {
    key: "paseo:srv_1.pr123_owner",
    kind: "paseo",
    id: "pr123_owner",
    title: "Schema migration PR",
    repo: "acme/project",
    prLookedUp: true,
    prRefs: ["acme/project#123"],
    agentStatus: "running",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Working on #123.",
    meta: { serverId: "srv_1" }
  };

  const supervisor = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedThread, busySibling],
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: "o_r1", pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supervisor.stop());
  supervisor.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Tick 1: sibling is running -> defers delegation cleanly (does NOT send to blocked session, does NOT prematurely page owner!).
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 0);
  assert.equal(pushed.filter((q) => q.kind !== "completed").length, 0);

  // Tick 2: sibling goes idle -> deferred delegation is delivered to sibling (never to blocked session!).
  clock += 5 * MIN;
  busySibling = { ...busySibling, agentStatus: "idle", lastActivityAt: new Date(clock - MIN).toISOString() };
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].thread.key, busySibling.key);
  assert.equal(delivered[0].playbook, "blocker-delegate");

  // Tick 3: owner intervenes on blockedThread ("Stop. Do not continue this task.") BEFORE sibling responds -> watch cancels & NO resume is sent!
  clock += 6 * MIN;
  blockedThread = {
    ...blockedThread,
    lastUserAt: new Date(clock - 3 * MIN).toISOString(),
    lastUserText: "Stop. Do not continue this task.",
    meta: { ...blockedThread.meta, conversation: [{ role: "user", text: "Stop. Do not continue this task.", at: new Date(clock - 3 * MIN).toISOString() }] }
  };
  busySibling = {
    ...busySibling,
    agentStatus: "idle",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "PR #123 is fixed."
  };
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.length, 1, "owner stop instruction must cancel pending unblock watch and prevent automatic resume");
});

test("PR #458 Round 2 regressions: local patch snag, cross-repo PR owner, sibling owner hold, selected-sibling cooldown, and runtime.sessionIndex", async (t) => {
  const MIN = 60_000;
  let clock = Date.parse("2026-12-04T21:00:00.000Z");

  // 1. Local workspace patch permission denied must stay permission-or-sandbox-snag (never owner-wall).
  const localPatchDiag = diagnoseAgentBlocker({
    key: "paseo:srv_1.patch_local",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "I don't have write access to apply this patch in the workspace. Permission denied."
  }, { now: clock });
  assert.equal(localPatchDiag?.kind, "agent-snag");
  assert.equal(localPatchDiag?.subkind, "permission-or-sandbox-snag");

  // 2. Explicit cross-repo PR reference ("acme/schema#123") must match sibling in acme/schema despite different repo.
  const crossRepoBlocked = {
    key: "paseo:srv_1.app_branch",
    kind: "paseo",
    title: "App consumer",
    repo: "acme/app",
    agentStatus: "idle",
    meta: { serverId: "srv_1" }
  };
  const crossRepoOwner = {
    key: "paseo:srv_1.schema_owner",
    kind: "paseo",
    title: "Schema migration PR",
    repo: "acme/schema",
    prRefs: ["acme/schema#123"],
    agentStatus: "idle",
    lastAgentText: "Updating acme/schema#123 protobuf definitions.",
    meta: { serverId: "srv_1" }
  };
  const crossMatch = findUnblockingSiblings({
    blockerText: "Blocked on upstream PR acme/schema#123.",
    blockedThread: crossRepoBlocked,
    threadsByKey: new Map([[crossRepoBlocked.key, crossRepoBlocked], [crossRepoOwner.key, crossRepoOwner]])
  });
  assert.equal(crossMatch.siblings[0]?.threadKey, crossRepoOwner.key);

  // 3. Owner stop on selected sibling blocks immediate delegation; cooldown applies to selected routable sibling even when non-routable Codex sits at siblings[0]; runtime.sessionIndex enriches owner alerts.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r2-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const delivered = [];
  const pushed = [];

  let blockedMain = {
    key: "paseo:srv_bb3.feature_blocked",
    kind: "paseo",
    id: "feature_blocked",
    title: "Feature PR blocked on red main",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Get this PR green",
    lastAgentAt: new Date(clock - 4 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 4 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because main is red on main-health.",
    lastAgentFull: "Cannot proceed because main is red on main-health.",
    meta: { serverId: "srv_bb3" }
  };
  const codexHigherScore = {
    key: "codex:codex_main_owner",
    kind: "codex",
    id: "codex_main_owner",
    title: "Keep main green — fix main-health buildbot monitor",
    repo: "buildbetter-app/buildbetter",
    branch: "fix-main-health",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Tracking main-health failures on main.",
    meta: {}
  };
  let paseoMainOwner = {
    key: "paseo:srv_bb3.paseo_main_owner",
    kind: "paseo",
    id: "paseo_main_owner",
    title: "Fix red main-health CI",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 1000).toISOString(),
    lastUserText: "Stop. Do not continue this task.",
    lastAgentAt: new Date(clock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 10 * MIN).toISOString(),
    lastAgentText: "Fixing main-health on main.",
    meta: { serverId: "srv_bb3" }
  };

  let indexSearchCalls = 0;
  const fakeRuntime = {
    sessionIndex: {
      async search(q) {
        indexSearchCalls += 1;
        if (/pulumi|ec2|main/i.test(q)) {
          return [{
            sessionId: "hist_infra_001",
            ts: new Date(clock - 20 * MIN).toISOString(),
            role: "assistant",
            snippet: "Pulumi EKS hardening PR buildbetter-app/buildbetter#11015 fixes ec2:CreateLaunchTemplate"
          }];
        }
        return [];
      }
    },
    agentStore: {
      getSession: (sid) => (sid === "hist_infra_001" ? { id: sid, title: "Historical BuildBot3 Pulumi owner" } : null)
    }
  };

  const supervisor = new FleetSupervisor({
    dataDir,
    runtime: fakeRuntime,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedMain, codexHigherScore, paseoMainOwner],
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: "o_r2", pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supervisor.stop());
  supervisor.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Tick 1: owner just sent "Stop. Do not continue this task." to paseoMainOwner -> MUST NOT delegate to paseoMainOwner!
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.some((d) => d.thread.key === paseoMainOwner.key), false, "must not delegate to sibling stopped by owner");
  assert.ok(indexSearchCalls >= 1, "runtime.sessionIndex.search must be queried for historical sibling discovery");

  // Tick 2: clear owner stop on paseoMainOwner (long-idle) -> delegates ONCE to paseoMainOwner (even though codexHigherScore scored higher).
  clock += 30 * MIN;
  paseoMainOwner = {
    ...paseoMainOwner,
    lastUserAt: new Date(clock - 4 * 60 * MIN).toISOString(),
    lastUserText: "Keep main green",
    lastAgentAt: new Date(clock - 30 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 30 * MIN).toISOString()
  };
  blockedMain = {
    ...blockedMain,
    lastAgentAt: new Date(clock - 2 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 2 * MIN).toISOString()
  };
  await supervisor.tick({ reason: "test" });
  const sibDeliveries1 = delivered.filter((d) => d.thread.key === paseoMainOwner.key && d.playbook === "blocker-delegate");
  assert.equal(sibDeliveries1.length, 1, "should delegate once to routable Paseo sibling");

  // Tick 3 (10 minutes later): blockedMain posts another still-blocked reply -> MUST respect 60m cooldown for paseoMainOwner (not re-delegate!).
  clock += 10 * MIN;
  blockedMain = {
    ...blockedMain,
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Still blocked because main is red on main-health.",
    lastAgentFull: "Still blocked because main is red on main-health."
  };
  await supervisor.tick({ reason: "test" });
  const sibDeliveries2 = delivered.filter((d) => d.thread.key === paseoMainOwner.key && d.playbook === "blocker-delegate");
  assert.equal(sibDeliveries2.length, 1, "cooldown must prevent re-delegating to the selected routable sibling within 60m");
});

test("PR #458 Round 3 regressions: resolved dependency, blocked-consumer non-delegation, shared-sibling reuse, send-cap watch retention, and new blocker episodes", async (t) => {
  const MIN = 60_000;
  let clock = Date.parse("2026-12-04T22:00:00.000Z");

  // 1. Subsequent resolution statement prevents flagging historical failure as active dependency blocker.
  const resolvedDiag = diagnoseAgentBlocker({
    key: "paseo:srv_1.repaired_main",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Initially origin/main is red. I fixed the failing workflow; main is now green."
  }, { now: clock });
  assert.equal(resolvedDiag, null, "resolved dependency report must not be diagnosed as active blocker");

  // 2. Two ordinary feature sessions both reporting "Blocked because origin/main is red." must NOT delegate to each other.
  const featA = {
    key: "paseo:srv_1.feat_a",
    kind: "paseo",
    title: "Implement billing page",
    repo: "acme/app",
    agentStatus: "idle",
    lastAgentText: "Blocked because origin/main is red.",
    meta: { serverId: "srv_1" }
  };
  const featB = {
    key: "paseo:srv_1.feat_b",
    kind: "paseo",
    title: "Implement account settings",
    repo: "acme/app",
    agentStatus: "idle",
    lastAgentText: "Blocked because origin/main is red.",
    meta: { serverId: "srv_1" }
  };
  const peerBlockedMatch = findUnblockingSiblings({
    blockerText: featA.lastAgentText,
    blockedThread: featA,
    threadsByKey: new Map([[featA.key, featA], [featB.key, featB]])
  });
  assert.equal(peerBlockedMatch.siblings.length, 0, "another blocked feature consumer must not be matched as a main-green owner");

  // 3. Multiple blockers selecting the same idle sibling in one scan reuse the coordination (only 1 sibling send),
  //    AND when continuation delivery hits maxSendsPerTick, the watch is retained and delivered on the next tick!
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r3-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const delivered = [];
  const pushed = [];

  let blocked1 = {
    key: "paseo:srv_bb3.feat_1",
    kind: "paseo",
    id: "feat_1",
    title: "Feature 1",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Ship feature 1",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because origin/main is red.",
    lastAgentFull: "Cannot proceed because origin/main is red.",
    meta: { serverId: "srv_bb3" }
  };
  let blocked2 = {
    ...blocked1,
    key: "paseo:srv_bb3.feat_2",
    id: "feat_2",
    title: "Feature 2"
  };
  let mainOwner = {
    key: "paseo:srv_bb3.main_fixer",
    kind: "paseo",
    id: "main_fixer",
    title: "Fix red main-health CI",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 240 * MIN).toISOString(),
    lastUserText: "Keep main green",
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "Monitoring main.",
    meta: { serverId: "srv_bb3" }
  };

  const supervisor = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      limits: { maxSendsPerTick: 1 },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blocked1, blocked2, mainOwner],
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: `o_${pushed.length}`, pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supervisor.stop());
  supervisor.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Tick 1: BOTH blocked1 & blocked2 need mainOwner -> ONLY 1 delegation sent to mainOwner (second reuses the watch)!
  await supervisor.tick({ reason: "test" });
  assert.equal(delivered.filter((d) => d.thread.key === mainOwner.key && d.playbook === "blocker-delegate").length, 1);
  assert.equal(supervisor.blockerCoordinations.size, 2, "both blocked sessions share active watch on mainOwner");

  // Tick 2: mainOwner replies ("main is now green"), maxSendsPerTick === 1 -> blocked1 resumes on Tick 2, blocked2 RETAINS its watch!
  clock += 5 * MIN;
  mainOwner = {
    ...mainOwner,
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Fixed workflow; main is now green."
  };
  await supervisor.tick({ reason: "test" });
  const resumesAfterTick2 = delivered.filter((d) => d.playbook === "unblock-dependency");
  assert.equal(resumesAfterTick2.length, 1, "first blocked session resumes within maxSendsPerTick=1");
  assert.equal(supervisor.blockerCoordinations.size, 1, "second blocked session retains watch instead of dropping under send cap");
  assert.equal(pushed.length, 0, "must not prematurely page owner when continuation was only deferred by send cap");

  // Tick 3: blocked2 now resumes cleanly once send budget resets!
  clock += 5 * MIN;
  await supervisor.tick({ reason: "test" });
  const resumesAfterTick3 = delivered.filter((d) => d.playbook === "unblock-dependency");
  assert.equal(resumesAfterTick3.length, 2, "deferred blocked session must resume cleanly on next tick");
  assert.equal(supervisor.blockerCoordinations.size, 0);

  // 4. New blocker episode after owner answered earlier alert must NOT be suppressed by old dedupeKey.
  const epDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-ep-"));
  t.after(() => fs.rmSync(epDir, { recursive: true, force: true }));
  let soloBlocked = {
    ...blocked1,
    key: "paseo:srv_bb3.solo_ep",
    id: "solo_ep",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString()
  };
  const epPushed = [];
  const epSup = new FleetSupervisor({
    dataDir: epDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [soloBlocked],
      executor: {
        async deliver() { return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          epPushed.push(q);
          return { outreachId: `o_ep_${epPushed.length}`, pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => epSup.stop());
  epSup.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  await epSup.tick({ reason: "test" });
  const firstAlert = epSup.store.openQuestions().find((q) => q.threadKey === soloBlocked.key);
  assert.ok(firstAlert);
  epSup.store.answerQuestion(firstAlert.id, "retry");

  // 2 hours later: new agent message reports red main again -> MUST open a fresh card & notify!
  clock += 120 * MIN;
  soloBlocked = {
    ...soloBlocked,
    lastAgentAt: new Date(clock - 2 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 2 * MIN).toISOString()
  };
  await epSup.tick({ reason: "test" });
  const secondAlert = epSup.store.openQuestions().find((q) => q.threadKey === soloBlocked.key);
  assert.ok(secondAlert, "new blocker episode after prior answered alert must open a fresh Needs You card");
  assert.notEqual(secondAlert.dedupeKey, firstAlert.dedupeKey);
});

test("PR #458 Round 4 regressions: resolved auth failure, Paseo conversational prRefs, unmanaged remote sibling fallback, and reused-watch baseline separation", async (t) => {
  const MIN = 60_000;
  let clock = Date.parse("2026-12-04T23:00:00.000Z");

  // 1. Resolved historical auth failure in a multi-line report must NOT raise an owner-wall.
  const resolvedAuth = diagnoseAgentBlocker({
    key: "paseo:srv_1.auth_recovered",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: [
      "Initially missing AWS credentials prevented the check.",
      "Switched to the configured staging profile.",
      "Authentication succeeded and the AWS check passed cleanly.",
      "Updated the verification log.",
      "No remaining errors.",
      "Summary posted."
    ].join("\n")
  }, { now: clock });
  assert.equal(resolvedAuth, null, "resolved historical AWS credential failure must not raise an owner-wall");

  // 2. Real Paseo thread whose conversational thread.prRefs includes the cited dependency PR must NOT filter it out!
  const paseoBlocked = {
    key: "paseo:srv_1.consumer",
    kind: "paseo",
    title: "App integration",
    repo: "acme/app",
    prRefs: ["acme/schema#123"], // scraped from assistant's blocker message by paseoThread()
    agentStatus: "idle",
    meta: { serverId: "srv_1" }
  };
  const schemaOwner = {
    key: "paseo:srv_1.schema_owner",
    kind: "paseo",
    title: "Schema migration PR",
    repo: "acme/schema",
    prRefs: ["acme/schema#123"],
    agentStatus: "idle",
    lastAgentText: "Finishing acme/schema#123.",
    meta: { serverId: "srv_1" }
  };
  const paseoDepMatch = findUnblockingSiblings({
    blockerText: "Blocked on another PR acme/schema#123.",
    blockedThread: paseoBlocked,
    threadsByKey: new Map([[paseoBlocked.key, paseoBlocked], [schemaOwner.key, schemaOwner]])
  });
  assert.equal(paseoDepMatch.siblings[0]?.threadKey, schemaOwner.key, "conversational thread.prRefs must not discard explicit dependency PR");

  // 3. Unmanaged remote sibling (manageRemoteHosts: false) is excluded before delegate selection so a local owner gets delegated,
  //    AND a second blocked session joining an already-active watch keeps its own blockedBaselineAt so it is NOT dropped before the sibling replies!
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r4-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const delivered = [];
  const pushed = [];

  const remoteStandingOwner = {
    key: "paseo:srv_remote.remote_main_owner",
    kind: "paseo",
    id: "remote_main_owner",
    title: "Standing BuildBot Main Green Steward — fix main-health",
    repo: "acme/app",
    branch: "fix-main-health",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 240 * MIN).toISOString(),
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "Standing by on remote host.",
    meta: { serverId: "srv_remote", remoteHost: true }
  };
  let localOwner = {
    key: "paseo:srv_local.local_main_owner",
    kind: "paseo",
    id: "local_main_owner",
    title: "Fix red main-health CI",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 240 * MIN).toISOString(),
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "Checking main-health.",
    meta: { serverId: "srv_local" }
  };
  let firstBlocked = {
    key: "paseo:srv_local.b1",
    kind: "paseo",
    id: "b1",
    title: "Feature B1",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Ship B1",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because origin/main is red.",
    lastAgentFull: "Cannot proceed because origin/main is red.",
    meta: { serverId: "srv_local" }
  };
  let secondBlocked = null;

  const sup = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true, manageRemoteHosts: false }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [remoteStandingOwner, localOwner, firstBlocked, ...(secondBlocked ? [secondBlocked] : [])],
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: `o_r4_${pushed.length}`, pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => sup.stop());
  sup.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Tick 1 (23:00): remoteStandingOwner scores higher but is unmanaged remote -> MUST delegate to localOwner!
  await sup.tick({ reason: "test" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].thread.key, localOwner.key, "must skip unmanaged remote sibling and delegate to local owner");
  localOwner = { ...localOwner, agentStatus: "running" };

  // Tick 2 (23:02): secondBlocked reports red main at 23:01 (AFTER Tick 1's 23:00 send) -> reuses localOwner watch with blockedBaselineAt=23:02!
  clock += 2 * MIN;
  secondBlocked = {
    ...firstBlocked,
    key: "paseo:srv_local.b2",
    id: "b2",
    title: "Feature B2",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString()
  };
  await sup.tick({ reason: "test" });
  assert.equal(sup.blockerCoordinations.size, 2, "secondBlocked must join active localOwner watch");

  // Tick 3 (23:03): localOwner still running -> secondBlocked watch must NOT be deleted as 'new progress' and must NOT page owner!
  clock += MIN;
  await sup.tick({ reason: "test" });
  assert.equal(sup.blockerCoordinations.has(secondBlocked.key), true, "reused watch must preserve separate blockedBaselineAt while sibling is working");
  assert.equal(pushed.length, 0);

  // Tick 4 (23:05): localOwner finishes -> BOTH firstBlocked and secondBlocked resume cleanly!
  clock += 2 * MIN;
  localOwner = {
    ...localOwner,
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 30_000).toISOString(),
    lastActivityAt: new Date(clock - 30_000).toISOString(),
    lastAgentText: "Fixed workflow; main is now green."
  };
  await sup.tick({ reason: "test" });
  const resumedKeys = delivered.filter((d) => d.playbook === "unblock-dependency").map((d) => d.thread.key).sort();
  assert.deepEqual(resumedKeys, [firstBlocked.key, secondBlocked.key]);
});

test("PR #458 Round 5 regressions: unrelated passing tests never clear auth wall, ActiveWork kind:'standing' cross-repo match, and sibling pending nudge suppression after delegation", async (t) => {
  const MIN = 60_000;
  const clock = Date.parse("2026-12-04T23:30:00.000Z");

  // 1. Unrelated passing unit tests must NOT clear an unresolved AWS credentials wall!
  const authStillWall = diagnoseAgentBlocker({
    key: "paseo:srv_1.aws_wall_with_tests",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Missing AWS credentials prevent deployment.\nUnit tests are now passing."
  }, { now: clock });
  assert.equal(authStillWall?.kind, "owner-wall", "unrelated passing unit tests must not clear a missing AWS credentials wall");

  // 2. Registered ActiveWork standing infra owner projected with `kind: "standing"` (not `workKind`) must match cross-repo on same host!
  const blockedApp = {
    key: "paseo:srv_1.app_deploy",
    kind: "paseo",
    title: "Deploy staging app",
    repo: "acme/app",
    agentStatus: "idle",
    meta: { serverId: "srv_1" }
  };
  const infraSession = {
    key: "paseo:srv_1.pulumi_infra",
    kind: "paseo",
    title: "Maintain shared Pulumi infrastructure",
    repo: "acme/infra",
    agentStatus: "idle",
    lastAgentText: "Ready for Pulumi changes.",
    meta: { serverId: "srv_1" }
  };
  const standingMatch = findUnblockingSiblings({
    blockerText: "Deployment is blocked on shared Pulumi infrastructure.",
    blockedThread: blockedApp,
    threadsByKey: new Map([[blockedApp.key, blockedApp], [infraSession.key, infraSession]]),
    activeWorkItems: [{
      id: "tw_infra_1",
      kind: "standing",
      repo: "acme/infra",
      goal: "Maintain shared Pulumi infrastructure",
      owner: { threadKey: infraSession.key }
    }]
  });
  assert.equal(standingMatch.siblings[0]?.threadKey, infraSession.key, "ActiveWork item.kind='standing' must allow same-host cross-repo infra delegation");

  // 3. After delegating to an idle sibling that ALSO had an ordinary `idle-report` nudge scheduled, only `blocker-delegate` is sent (never two sends in one tick)!
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r5-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const delivered = [];
  const blockedMain = {
    key: "paseo:srv_1.feat_blocked",
    kind: "paseo",
    id: "feat_blocked",
    title: "Feature PR",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Finish feature PR",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because origin/main is red.",
    lastAgentFull: "Cannot proceed because origin/main is red.",
    meta: { serverId: "srv_1" }
  };
  const idleMainOwner = {
    key: "paseo:srv_1.main_owner_idle_promise",
    kind: "paseo",
    id: "main_owner_idle_promise",
    title: "Fix red main-health CI",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 240 * MIN).toISOString(),
    lastUserText: "Keep main green",
    lastAgentAt: new Date(clock - 25 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 25 * MIN).toISOString(),
    lastAgentText: "I will continue fixing main and run verification next.",
    lastAgentFull: "I will continue fixing main and run verification next.",
    meta: { serverId: "srv_1" }
  };
  const sup = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedMain, idleMainOwner],
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion() { return { outreachId: "o_r5", pushed: true, skipped: null }; }
      }
    }
  });
  t.after(() => sup.stop());
  sup.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  await sup.tick({ reason: "test" });
  const sendsToSibling = delivered.filter((d) => d.thread.key === idleMainOwner.key);
  assert.equal(sendsToSibling.length, 1, "sibling must not receive both blocker-delegate and idle-report in the same scan");
  assert.equal(sendsToSibling[0].playbook, "blocker-delegate");
});

test("PR #458 Round 6 regressions: unrelated passing tests never clear dependency blocker, GitHub PR URL extraction, and merged/done blocked PR cancels active unblock watch", async (t) => {
  const MIN = 60_000;
  let clock = Date.parse("2026-12-04T23:45:00.000Z");

  // 1. Passing local unit tests must NOT clear an upstream PR dependency blocker.
  const depStillBlocked = diagnoseAgentBlocker({
    key: "paseo:srv_1.dep_with_unit_tests",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Blocked on another PR acme/schema#123.\nMy unit tests are now passing."
  }, { now: clock });
  assert.equal(depStillBlocked?.kind, "dependency-blocker", "unrelated passing unit tests must not clear upstream PR dependency blocker");

  // 2. GitHub pull-request URLs are normalized into PR refs so owning siblings match cleanly.
  const blockedApp = {
    key: "paseo:srv_1.app_consumer",
    kind: "paseo",
    title: "App integration",
    repo: "acme/app",
    agentStatus: "idle",
    meta: { serverId: "srv_1" }
  };
  const schemaOwner = {
    key: "paseo:srv_1.schema_owner",
    kind: "paseo",
    title: "Schema migration",
    repo: "acme/schema",
    prRefs: ["acme/schema#123"],
    agentStatus: "idle",
    lastAgentText: "Finishing schema PR.",
    meta: { serverId: "srv_1" }
  };
  const urlSignals = extractBlockerSignals("Blocked on another PR https://github.com/acme/schema/pull/123.", { thread: blockedApp });
  assert.deepEqual(urlSignals.prRefs, ["acme/schema#123"]);
  const urlSiblings = findUnblockingSiblings({
    blockerText: "Blocked on another PR https://github.com/acme/schema/pull/123.",
    blockedThread: blockedApp,
    threadsByKey: new Map([[blockedApp.key, blockedApp], [schemaOwner.key, schemaOwner]])
  });
  const urlPlan = planBlockerUnblock({
    diagnosis: { kind: "dependency-blocker", summary: "Blocked on another PR https://github.com/acme/schema/pull/123." },
    blockerText: "Blocked on another PR https://github.com/acme/schema/pull/123.",
    blockedThread: blockedApp,
    siblings: urlSiblings.siblings,
    signals: urlSiblings.signals
  });
  assert.equal(urlPlan.strategy, "delegate_sibling");
  assert.equal(urlPlan.sibling?.threadKey, schemaOwner.key);

  // 3. If the blocked session's tracked PR merges while a sibling watch is active, cancel the watch instead of sending unblock-dependency.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r6-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const delivered = [];
  let prState = "CLOSED_UNTRACKED";
  const blockedWithPr = {
    key: "paseo:srv_1.blocked_pr_done",
    kind: "paseo",
    id: "blocked_pr_done",
    title: "App PR",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: ["acme/app#42"],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Finish PR #42",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because origin/main is red.",
    lastAgentFull: "Cannot proceed because origin/main is red.",
    meta: { serverId: "srv_1" }
  };
  let mainFixer = {
    key: "paseo:srv_1.main_fixer_r6",
    kind: "paseo",
    id: "main_fixer_r6",
    title: "Fix red main-health CI",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 240 * MIN).toISOString(),
    lastUserText: "Keep main green",
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "Monitoring main.",
    meta: { serverId: "srv_1" }
  };
  const sup = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listPaseoThreads: async () => [blockedWithPr, mainFixer],
      fetchPrStates: async () => {
        if (prState !== "MERGED") return new Map();
        return new Map([["acme/app#42", { ref: "acme/app#42", repo: "acme/app", number: 42, state: "MERGED", mergedAt: new Date(clock - MIN).toISOString() }]]);
      },
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion() { return { outreachId: "o_r6", pushed: true, skipped: null }; }
      }
    }
  });
  t.after(() => sup.stop());
  sup.store.saveDiagnosis({ dailyDay: "2026-12-04", hourlyAt: new Date(clock).toISOString() });

  // Tick 1: delegates to mainFixer and creates active watch.
  await sup.tick({ reason: "test" });
  assert.equal(sup.blockerCoordinations.size, 1);

  // Tick 2: blockedWithPr's PR merges while mainFixer also replies -> watch MUST cancel with ZERO unblock-dependency sent!
  clock += 5 * MIN;
  prState = "MERGED";
  mainFixer = {
    ...mainFixer,
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Main is now green."
  };
  await sup.tick({ reason: "test" });
  assert.equal(sup.blockerCoordinations.size, 0, "merged PR must cancel active unblock watch");
  assert.equal(delivered.filter((d) => d.playbook === "unblock-dependency").length, 0, "must not send unblock-dependency after blocked PR already merged");
});

test("PR #458 Round 7 regressions: blocked-consumer conversational prRefs never prove ownership, unroutable Codex blocker still coordinates with Paseo sibling, and verified owner wall bypasses reviewOpenQuestions runModel", async (t) => {
  const MIN = 60_000;
  let clock = Date.parse("2026-12-05T00:00:00.000Z");

  // 1. Another blocked consumer citing the same dependency PR in conversational prRefs must NOT be matched as its owner.
  const consumerA = {
    key: "paseo:srv_1.consumer_a",
    kind: "paseo",
    title: "Implement billing page",
    repo: "acme/app",
    prRefs: ["acme/schema#123"],
    agentStatus: "idle",
    lastAgentText: "Blocked on another PR acme/schema#123.",
    meta: { serverId: "srv_1" }
  };
  const consumerB = {
    key: "paseo:srv_1.consumer_b",
    kind: "paseo",
    title: "Implement account settings",
    repo: "acme/app",
    prRefs: ["acme/schema#123"], // scraped conversationally by paseoThread()
    agentStatus: "idle",
    lastAgentText: "Blocked on another PR acme/schema#123.",
    meta: { serverId: "srv_1" }
  };
  const consumerMatch = findUnblockingSiblings({
    blockerText: consumerA.lastAgentText,
    blockedThread: consumerA,
    threadsByKey: new Map([[consumerA.key, consumerA], [consumerB.key, consumerB]])
  });
  assert.equal(consumerMatch.siblings.length, 0, "blocked consumer citing the same PR in conversational prRefs must not be selected as PR owner");

  // 2. Writer-locked Codex session (no CLI route) reporting red main still delegates to an eligible Paseo main-recovery sibling!
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r7-codex-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const delivered = [];
  const pushed = [];
  const codexLocked = {
    key: "codex:locked_1",
    kind: "codex",
    id: "locked_1",
    title: "Codex Desktop feature",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Finish feature",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because origin/main is red.",
    lastAgentFull: "Cannot proceed because origin/main is red.",
    meta: { originator: "Codex Desktop", source: "vscode" }
  };
  let paseoMainFixer = {
    key: "paseo:srv_1.main_fixer_r7",
    kind: "paseo",
    id: "main_fixer_r7",
    title: "Fix red main-health CI",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 240 * MIN).toISOString(),
    lastUserText: "Keep main green",
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "Monitoring main.",
    meta: { serverId: "srv_1" }
  };
  const supCodex = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      listCodexThreads: async () => [codexLocked],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      listPaseoThreads: async () => [paseoMainFixer],
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          pushed.push(q);
          return { outreachId: `o_r7_${pushed.length}`, pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => supCodex.stop());
  supCodex.store.saveDiagnosis({ dailyDay: "2026-12-05", hourlyAt: new Date(clock).toISOString() });

  await supCodex.tick({ reason: "test" });
  assert.equal(delivered.filter((d) => d.thread.key === paseoMainFixer.key && d.playbook === "blocker-delegate").length, 1, "unroutable writer-locked Codex blocker must still coordinate with eligible Paseo sibling");
  assert.equal(supCodex.blockerCoordinations.size, 1);

  // Tick 2: Paseo sibling replies -> since Codex Desktop has no CLI route, owner is notified cleanly to resume it!
  clock += 5 * MIN;
  paseoMainFixer = {
    ...paseoMainFixer,
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Fixed workflow; main is now green."
  };
  await supCodex.tick({ reason: "test" });
  assert.equal(supCodex.blockerCoordinations.size, 0);
  assert.ok(pushed.some((q) => q.threadKey === codexLocked.key && /responded on blocker/i.test(q.title)), "owner should be notified to resume unroutable session once sibling responds");

  // 3. Verified owner-wall alert bypasses reviewOpenQuestions() even when review.enabled=true and runModel returns close!
  const wallDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-blocker-r7-review-"));
  t.after(() => fs.rmSync(wallDir, { recursive: true, force: true }));
  let runModelCalls = 0;
  const wallPushed = [];
  const wallThread = {
    key: "paseo:srv_1.pulumi_wall_r7",
    kind: "paseo",
    id: "pulumi_wall_r7",
    title: "Production deploy v1.323.0",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Deploy production",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Failure: BuildBot3 lacks ec2:CreateLaunchTemplate. An authorized infrastructure CI/operator must apply the shared Pulumi change first.",
    lastAgentFull: "Failure: BuildBot3 lacks ec2:CreateLaunchTemplate. An authorized infrastructure CI/operator must apply the shared Pulumi change first.",
    meta: { serverId: "srv_1" }
  };
  const wallSup = new FleetSupervisor({
    dataDir: wallDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: true },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      runModel: async (prompt) => {
        runModelCalls += 1;
        // Return a valid close verdict for every id if called — verified owner walls must never reach here!
        const ids = [...String(prompt ?? "").matchAll(/fq_[a-f0-9]+/g)].map((m) => m[0]);
        return { ok: true, stdout: JSON.stringify({ verdicts: ids.map((id) => ({ id, action: "close", reason: "closed by mock reviewer" })) }), stderr: "" };
      },
      listPaseoThreads: async () => [wallThread],
      executor: {
        async deliver() { return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion(q) {
          wallPushed.push(q);
          return { outreachId: `o_wall_r7_${wallPushed.length}`, pushed: true, skipped: null };
        }
      }
    }
  });
  t.after(() => wallSup.stop());
  wallSup.store.saveDiagnosis({ dailyDay: "2026-12-05", hourlyAt: new Date(clock).toISOString() });

  await wallSup.tick({ reason: "test" });
  assert.equal(runModelCalls, 0, "verified owner-wall alert must be excluded from reviewOpenQuestions() batch");
  assert.equal(wallPushed.length, 1, "verified owner-wall alert must push immediately even with background review enabled");
});

test("Spencer's BuildBot3/remote-dev screenshot flow: cross-agent handoff & infra-blocked coordinate with cross-host sibling, inject past precedents, enrich sibling ask, and auto-resume once cleared", async (t) => {
  let clock = Date.parse("2026-12-05T03:00:00.000Z");
  const dir = makeTempDir(t, "openagi-bb3-screenshot-");

  // 1. Message BEFORE the 4:29 PM blind keep-alive ("The BuildBot3 cleanup is running...
  //    The remote-dev agent will tell me when the disk is freed and the queue is moving again.
  //    I'll start the check on #11155 then.") must be diagnosed as a cross-agent dependency-blocker,
  //    NOT idle-no-pr / keep-alive!
  const preKeepAliveText = [
    "The BuildBot3 cleanup is running, with the `paseo-attachments-*` folders kept.",
    "The remote-dev agent will tell me when the disk is freed and the queue is moving again.",
    "I'll start the check on #11155 then."
  ].join(" ");
  const qaThreadBefore = {
    key: "paseo:srv_mac.6ab481a3-12d4-5067-bcb3-76322dfb1083",
    kind: "paseo",
    id: "6ab481a3-12d4-5067-bcb3-76322dfb1083",
    title: "Sales Product Flows QA",
    repo: "Spshulem/openAGI",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(clock - 40 * MIN).toISOString(),
    lastUserText: "Run QA check on #11155",
    lastAgentAt: new Date(clock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 10 * MIN).toISOString(),
    lastAgentText: preKeepAliveText,
    lastAgentFull: preKeepAliveText,
    meta: { serverId: "srv_mac", isLocalHost: true }
  };

  const diagBefore = diagnoseAgentBlocker(qaThreadBefore, { now: clock });
  assert.equal(diagBefore?.kind, "dependency-blocker", "waiting on remote-dev BuildBot3 cleanup must be diagnosed as dependency-blocker");
  assert.equal(diagBefore?.waitingOnSibling, true);

  // Cross-host standing owner discovery: Mac session on repo A blocked on BuildBot3 MUST find
  // `remote-dev: BuildBot3 disk + steel + EKS hardening` living on srv_bb3 in repo B!
  let remoteDevThread = {
    key: "paseo:srv_bb3.aacc72de-a862-4c95-8ba4-1443d3c31dfb",
    kind: "paseo",
    id: "aacc72de-a862-4c95-8ba4-1443d3c31dfb",
    title: "remote-dev: BuildBot3 disk + steel + EKS hardening",
    repo: "buildbetter-app/buildbetter",
    branch: "feature/report-bbcm-migration",
    agentStatus: "idle",
    lastUserAt: new Date(clock - 90 * MIN).toISOString(),
    lastUserText: "Keep BuildBot3 disk above 50 GiB free",
    lastAgentAt: new Date(clock - 20 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 20 * MIN).toISOString(),
    lastAgentText: "Disk cleanup paused, list ready. Should I resume cleanup (excluding paseo-attachments-*)?",
    lastAgentFull: "Disk cleanup paused, list ready. Should I resume cleanup (excluding paseo-attachments-*)?",
    meta: { serverId: "srv_bb3", isLocalHost: true }
  };

  const { signals, siblings } = findUnblockingSiblings({
    blockerText: preKeepAliveText,
    blockedThread: qaThreadBefore,
    threadsByKey: new Map([
      [qaThreadBefore.key, qaThreadBefore],
      [remoteDevThread.key, remoteDevThread]
    ])
  });
  assert.equal(signals.waitingOnSibling, true);
  assert.ok(signals.domains.includes("buildbot3"));
  assert.equal(siblings.length, 1, "must discover cross-host standing BuildBot3 owner even across repos");
  assert.equal(siblings[0].threadKey, remoteDevThread.key);

  // 2. When delegating to a routable idle sibling, past owner precedent AND prior resolved session
  //    reference are included in the coordination prompt!
  const planWithHistory = planBlockerUnblock({
    blockedThread: qaThreadBefore,
    diagnosis: diagBefore,
    blockerText: preKeepAliveText,
    siblings: [{ ...siblings[0], routable: true }],
    signals,
    precedents: [{
      id: "prec_bb3_disk",
      repo: "*",
      patternSummary: "BuildBot3 disk cleanup floor 50 GiB",
      ownerRule: "Clean old BuildBot3 docker/worktree caches while keeping paseo-attachments-* folders intact"
    }],
    indexedSessions: [{
      key: "paseo:srv_bb3.old_disk_fix",
      title: "BuildBot3 disk reclaim & docker prune",
      repo: "buildbetter-app/buildbetter",
      archived: true,
      outcome: "Freed 180 GiB on BuildBot3 by pruning stale docker layers while keeping paseo-attachments-*",
      deliverables: ["BuildBot3 disk freed above 50 GiB floor"]
    }]
  });
  assert.equal(planWithHistory.strategy, "delegate_sibling");
  assert.match(planWithHistory.siblingMessage, /paseo-attachments-\*/i, "sibling unblock prompt must include safe past owner precedent");
  assert.match(planWithHistory.siblingMessage, /BuildBot3 disk reclaim/i, "sibling unblock prompt must reference prior resolved session");

  // 3. End-to-end Supervisor test with `infra-blocked` ("Still blocked on BuildBot3...") while
  //    `remote-dev` is paused in `needs-human`:
  //    - Tick 1: attaches passive watch to `remote-dev`, does NOT send a blind keep-alive to QA chat,
  //      and enriches `remote-dev`'s Needs You ask with `Unblocks: Sales Product Flows QA`!
  //    - Tick 2: `remote-dev` replies STILL waiting on permission -> QA chat is NOT prematurely woken!
  //    - Tick 3: `remote-dev` finishes cleanup and reports BuildBot3 healthy -> QA chat auto-resumes!
  const qaThreadInfraBlocked = {
    ...qaThreadBefore,
    lastAgentText: "Still blocked on BuildBot3; nothing is needed from you. The disk is at 42-52 GiB free, around the 50 GiB floor, while the cleanup runs. The remote-dev agent will tell me when the host takes work again, and I'll run the check on #11155 then.",
    lastAgentFull: "Still blocked on BuildBot3; nothing is needed from you. The disk is at 42-52 GiB free, around the 50 GiB floor, while the cleanup runs. The remote-dev agent will tell me when the host takes work again, and I'll run the check on #11155 then."
  };

  let currentThreads = [qaThreadInfraBlocked, remoteDevThread];
  const delivered = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => currentThreads,
      executor: {
        async deliver(args) {
          delivered.push(args);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; }
      }
    }
  });
  t.after(() => sup.stop());

  // Tick 1: qaThreadInfraBlocked is `infra-blocked`, remoteDevThread is `needs-human`.
  await sup.tick({ reason: "test" });
  const nonContextDelivered = delivered.filter((d) => d.playbook !== "context-request");
  assert.equal(nonContextDelivered.length, 0, "must not spam blind keep-alive to QA chat or nag needs-human sibling");
  assert.equal(delivered.filter((d) => d.thread.key === qaThreadInfraBlocked.key).length, 0, "QA chat must receive zero nudges while waiting on sibling");
  assert.equal(sup.blockerCoordinations.has(qaThreadInfraBlocked.key), true, "infra-blocked QA chat must attach passive watch to owning remote-dev sibling");
  const openQs = sup.store.openQuestions();
  const remoteDevAsk = openQs.find((q) => q.threadKey === remoteDevThread.key);
  assert.ok(remoteDevAsk, "remote-dev sibling should have its own Needs You ask");
  assert.match(remoteDevAsk.body, /Unblocks:.*Sales Product Flows QA/i, "owning sibling ask must show waiting dependent chat");
  assert.equal(openQs.filter((q) => q.threadKey === qaThreadInfraBlocked.key).length, 0, "must not spawn duplicate card for infra-blocked chat already linked to owning sibling");

  // Tick 2: remote-dev gets a new permission prompt (still blockedOnOwner) -> QA chat MUST NOT wake up prematurely!
  clock += 5 * MIN;
  remoteDevThread = {
    ...remoteDevThread,
    agentStatus: "waiting",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Waiting on bash approval to run cleanup.",
    meta: { ...remoteDevThread.meta, blockedOnOwner: true }
  };
  currentThreads = [qaThreadInfraBlocked, remoteDevThread];
  await sup.tick({ reason: "test" });
  assert.equal(delivered.filter((d) => d.thread.key === qaThreadInfraBlocked.key).length, 0, "must not prematurely wake QA chat while remote-dev is still waiting on permission");
  assert.equal(sup.blockerCoordinations.has(qaThreadInfraBlocked.key), true);

  // Tick 3: remote-dev finishes disk cleanup cleanly -> QA chat auto-resumes!
  clock += 10 * MIN;
  remoteDevThread = {
    ...remoteDevThread,
    agentStatus: "idle",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again.",
    lastAgentFull: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again.",
    meta: { serverId: "srv_bb3", isLocalHost: true }
  };
  currentThreads = [qaThreadInfraBlocked, remoteDevThread];
  await sup.tick({ reason: "test" });
  const resumed = delivered.filter((d) => d.thread.key === qaThreadInfraBlocked.key && d.playbook === "unblock-dependency");
  assert.equal(resumed.length, 1, "QA chat must auto-resume once remote-dev finishes disk cleanup");
  assert.match(resumed[0].message, /remote-dev: BuildBot3 disk/i);
  assert.equal(sup.blockerCoordinations.has(qaThreadInfraBlocked.key), false);
});

test("PR #462 Round 2 regressions: scoped conditional resolution, host-only cleanup matching, audit metadata flattening, sibling resolution release before unrelated ask, and disk-full coordination", async (t) => {
  let clock = Date.parse("2026-12-05T04:00:00.000Z");

  // 1. "Initially origin/main is red. Main is now green and I will run verification next."
  //    must recognize resolution (NOT falsely reject because of "will run" later in the sentence).
  const resolvedWithNext = {
    key: "paseo:srv_1.main_green_next",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Initially origin/main is red. Main is now green and I will run verification next.",
    lastAgentFull: "Initially origin/main is red. Main is now green and I will run verification next."
  };
  assert.equal(diagnoseAgentBlocker(resolvedWithNext, { now: clock }), null, "completed main-green followed by 'will run' next step must be resolved");

  // 2. "Blocked because main is red. Disk cleanup is done." must NOT clear a main-red blocker!
  const unrelatedCleanup = {
    key: "paseo:srv_1.main_red_disk_done",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Blocked because main is red. Disk cleanup is done.",
    lastAgentFull: "Blocked because main is red. Disk cleanup is done."
  };
  const diagMain = diagnoseAgentBlocker(unrelatedCleanup, { now: clock });
  assert.equal(diagMain?.kind, "dependency-blocker", "unrelated disk cleanup must not clear a red-main blocker");

  // 3. Hybrid search results returning completed metadata under `result.audit` produce pastResolutionHint
  //    even when replayed through findUnblockingSiblings() first (as FleetSupervisor does)!
  const auditBlockedThread = { key: "paseo:srv_mac.qa_audit", title: "QA run", repo: "buildbetter-app/buildbetter" };
  const auditIndexedSessions = [{
    key: "paseo:srv_bb3.past_done_audit",
    kind: "paseo",
    title: "BuildBot3 disk cleanup",
    repo: "buildbetter-app/buildbetter",
    archived: false,
    audit: {
      status: "done",
      goal: "Free disk space on BuildBot3",
      outcome: "Freed 160 GiB on BuildBot3 while keeping paseo-attachments-*",
      deliverables: ["BuildBot3 disk space restored"]
    }
  }];
  const discoveredForAudit = findUnblockingSiblings({
    blockerText: "Still blocked on BuildBot3 disk cleanup floor 50 GiB.",
    blockedThread: auditBlockedThread,
    indexedSessions: auditIndexedSessions
  });
  assert.equal(discoveredForAudit.siblings.length, 0, "completed indexed-only historical session should not be picked as an active sibling");
  const planFromAudit = planBlockerUnblock({
    blockedThread: auditBlockedThread,
    diagnosis: { kind: "dependency-blocker", subkind: "shared-infra", snagLabel: "BuildBot3 disk" },
    blockerText: "Still blocked on BuildBot3 disk cleanup floor 50 GiB.",
    siblings: discoveredForAudit.siblings,
    signals: discoveredForAudit.signals,
    indexedSessions: auditIndexedSessions
  });
  assert.ok(planFromAudit.pastResolutionHint, "non-archived completed session with result.audit metadata must yield pastResolutionHint");
  assert.equal(planFromAudit.pastResolutionHint.threadKey, "paseo:srv_bb3.past_done_audit");

  // 3b. "after"-prefixed future cleanup condition must stay blocked, while past completed cleanup still resolves.
  const afterConditional = {
    key: "paseo:srv_1.after_disk_freed",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "The task is blocked on BuildBot3. I will retry after disk is freed.",
    lastAgentFull: "The task is blocked on BuildBot3. I will retry after disk is freed."
  };
  assert.equal(diagnoseAgentBlocker(afterConditional, { now: clock })?.kind, "dependency-blocker", "after-prefixed future cleanup must not resolve blocker");
  const afterCompleted = {
    ...afterConditional,
    key: "paseo:srv_1.after_cleanup_done",
    lastAgentText: "The task was blocked on BuildBot3. After running cleanup, BuildBot3 is taking work again.",
    lastAgentFull: "The task was blocked on BuildBot3. After running cleanup, BuildBot3 is taking work again."
  };
  assert.equal(diagnoseAgentBlocker(afterCompleted, { now: clock }), null, "past-tense cleanup completion after comma must still resolve blocker");

  // 4 & 5. Disk-full QA session waiting on an active BuildBot3 cleanup owner attaches a coordination
  //        watch (replacing the duplicate Disk full ask) AND auto-resumes when the sibling reports
  //        BuildBot3 cleanup finished even if the sibling ends with an unrelated question!
  const dir = makeTempDir(t, "openagi-r2-diskfull-");
  const qaDiskFull = {
    key: "paseo:srv_mac.qa_disk_full",
    kind: "paseo",
    id: "qa_disk_full",
    title: "Sales QA Disk Full",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    error: { kind: "disk-full", text: "ENOSPC: no space left on device" },
    lastUserAt: new Date(clock - 40 * MIN).toISOString(),
    lastUserText: "Run QA check on #11155",
    lastAgentAt: new Date(clock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 10 * MIN).toISOString(),
    lastAgentText: "BuildBot3 disk cleanup is running; waiting on the remote-dev agent to free disk space.",
    lastAgentFull: "BuildBot3 disk cleanup is running; waiting on the remote-dev agent to free disk space.",
    meta: { serverId: "srv_mac", isLocalHost: true }
  };
  let cleanupSibling = {
    key: "paseo:srv_bb3.cleanup_owner",
    kind: "paseo",
    id: "cleanup_owner",
    title: "remote-dev: BuildBot3 disk + steel + EKS hardening",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "running",
    lastUserAt: new Date(clock - 50 * MIN).toISOString(),
    lastUserText: "Free BuildBot3 disk space",
    lastAgentAt: new Date(clock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 2 * MIN).toISOString(),
    lastAgentText: "Running BuildBot3 disk cleanup now.",
    lastAgentFull: "Running BuildBot3 disk cleanup now.",
    meta: { serverId: "srv_bb3", isLocalHost: true }
  };
  let liveThreads = [qaDiskFull, cleanupSibling];
  const delivered = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => liveThreads,
      executor: {
        async deliver(args) { delivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => sup.stop());

  // Tick 1: disk-full session enters sibling coordination, attaches watch to active cleanup owner, drops duplicate "Disk full" ask.
  await sup.tick({ reason: "test" });
  assert.equal(sup.blockerCoordinations.has(qaDiskFull.key), true, "disk-full session must attach coordination watch to active BuildBot3 sibling");
  assert.equal(sup.store.openQuestions().filter((q) => q.threadKey === qaDiskFull.key).length, 0, "duplicate disk-full ask should be suppressed while active sibling owns cleanup");

  // Tick 1b (intermediate tick while cleanup is still running): watch stays active and duplicate Disk full ask stays suppressed!
  clock += 5 * MIN;
  await sup.tick({ reason: "test" });
  assert.equal(sup.blockerCoordinations.has(qaDiskFull.key), true, "watch remains active during ongoing disk cleanup");
  assert.equal(sup.store.openQuestions().filter((q) => q.threadKey === qaDiskFull.key).length, 0, "duplicate disk-full ask must stay suppressed across intermediate watch ticks");

  // Tick 2: cleanup owner finishes freeing BuildBot3 disk AND asks an unrelated follow-up question ("Should I tackle EKS hardening next?").
  //         QA session must resume immediately instead of being held behind the unrelated EKS question!
  clock += 10 * MIN;
  cleanupSibling = {
    ...cleanupSibling,
    agentStatus: "idle",
    lastAgentAt: new Date(clock - MIN).toISOString(),
    lastActivityAt: new Date(clock - MIN).toISOString(),
    lastAgentText: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again. Should I tackle EKS hardening next?",
    lastAgentFull: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again. Should I tackle EKS hardening next?"
  };
  liveThreads = [qaDiskFull, cleanupSibling];
  await sup.tick({ reason: "test" });
  const resumed = delivered.filter((d) => d.thread.key === qaDiskFull.key && d.playbook === "unblock-dependency");
  assert.equal(resumed.length, 1, "dependent QA session must resume once sibling clears BuildBot3 disk even if sibling asks an unrelated question");
  assert.equal(sup.blockerCoordinations.has(qaDiskFull.key), false);
  assert.equal(sup.store.openQuestions().filter((q) => q.threadKey === qaDiskFull.key).length, 0, "disk-full ask must stay suppressed on the successful resume tick too");

  // Tick 3 (unchanged snapshot after watch-based resume): MUST NOT duplicate unblock-dependency!
  clock += 5 * MIN;
  await sup.tick({ reason: "test" });
  assert.equal(delivered.filter((d) => d.thread.key === qaDiskFull.key && d.playbook === "unblock-dependency").length, 1, "watch-based resume must record reply dedupe key so subsequent unchanged tick does not resend");
  const eksAsk = sup.store.openQuestions().find((q) => q.threadKey === cleanupSibling.key);
  if (eksAsk) {
    assert.doesNotMatch(eksAsk.body, /Unblocks:/i, "unrelated follow-up question must not be labeled as blocking already-unblocked QA");
  }

  // 6. In `propose` mode, passive watch suppresses duplicate disk-full ask during cleanup AND
  //    surfaces a manual-resume question (clearing the watch) once the sibling finishes cleanup!
  const propDir = makeTempDir(t, "openagi-r5-propose-");
  let propClock = Date.parse("2026-12-05T05:00:00.000Z");
  let propCleanup = {
    ...cleanupSibling,
    agentStatus: "running",
    lastAgentAt: new Date(propClock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(propClock - 2 * MIN).toISOString(),
    lastAgentText: "Running BuildBot3 disk cleanup now.",
    lastAgentFull: "Running BuildBot3 disk cleanup now."
  };
  let propThreads = [qaDiskFull, propCleanup];
  const propSup = new FleetSupervisor({
    dataDir: propDir,
    config: {
      mode: "propose",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => propClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => propThreads,
      executor: { async deliver() { return { status: "sent", route: "paseo-send" }; }, inFlight: () => [], whenIdle: async () => {} },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => propSup.stop());
  await propSup.tick({ reason: "test" });
  assert.equal(propSup.blockerCoordinations.has(qaDiskFull.key), true);
  assert.equal(propSup.store.openQuestions().filter((q) => q.threadKey === qaDiskFull.key).length, 0);
  propClock += 10 * MIN;
  propCleanup = {
    ...propCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(propClock - MIN).toISOString(),
    lastActivityAt: new Date(propClock - MIN).toISOString(),
    lastAgentText: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again.",
    lastAgentFull: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again."
  };
  propThreads = [qaDiskFull, propCleanup];
  await propSup.tick({ reason: "test" });
  assert.equal(propSup.blockerCoordinations.has(qaDiskFull.key), false, "propose mode must clear watch once sibling finishes cleanup");
  const propQs = propSup.store.openQuestions().filter((q) => q.threadKey === qaDiskFull.key);
  assert.equal(propQs.length, 1, "propose mode must surface a manual-resume question when cleanup finishes");
  assert.equal(propQs[0].meta?.blockerKind, "dependency-unblocked-manual-resume");

  // 7. Restored free space alone ("BuildBot3 now has 140 GiB free. Should I tackle EKS hardening next?")
  //    AND pre-completed sibling resolution already present before Tick 1 BOTH resume QA cleanly without attaching a stale watch!
  const preDir = makeTempDir(t, "openagi-r6-preresolved-");
  const preClock = Date.parse("2026-12-05T06:00:00.000Z");
  const preDelivered = [];
  const preQa = {
    ...qaDiskFull,
    lastAgentAt: new Date(preClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(preClock - 10 * MIN).toISOString()
  };
  const preCleanupDone = {
    ...cleanupSibling,
    agentStatus: "idle",
    lastAgentAt: new Date(preClock - 2 * MIN).toISOString(),
    lastActivityAt: new Date(preClock - 2 * MIN).toISOString(),
    lastAgentText: "BuildBot3 now has 140 GiB free. Should I tackle EKS hardening next?",
    lastAgentFull: "BuildBot3 now has 140 GiB free. Should I tackle EKS hardening next?"
  };
  const preSup = new FleetSupervisor({
    dataDir: preDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => preClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => [preQa, preCleanupDone],
      executor: {
        async deliver(args) { preDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => preSup.stop());
  await preSup.tick({ reason: "test" });
  assert.equal(preDelivered.filter((d) => d.thread.key === preQa.key && d.playbook === "unblock-dependency").length, 1, "pre-completed sibling reporting 'BuildBot3 now has 140 GiB free.' must resume QA immediately on Tick 1");
  assert.equal(preSup.blockerCoordinations.has(preQa.key), false, "must not attach a stale watch when sibling already cleared blocker");
  assert.equal(preSup.store.openQuestions().filter((q) => q.threadKey === preQa.key).length, 0, "disk-full ask must be dropped on immediate pre-resolved resume");
  const preEksAsk = preSup.store.openQuestions().find((q) => q.threadKey === preCleanupDone.key);
  if (preEksAsk) {
    assert.doesNotMatch(preEksAsk.body, /Unblocks:/i, "unrelated EKS ask must not be tagged as blocking QA");
  }

  // 8. Blocked report crossing a Hard Red Line ("Need to deploy to production after cleanup.")
  //    MUST honor alert_owner instead of installing a passive watch or auto-resuming!
  const rlDir = makeTempDir(t, "openagi-r7-redline-");
  const rlClock = Date.parse("2026-12-05T07:00:00.000Z");
  const rlDelivered = [];
  const rlQa = {
    ...qaDiskFull,
    key: "paseo:srv_mac.qa_redline",
    id: "qa_redline",
    lastAgentAt: new Date(rlClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(rlClock - 10 * MIN).toISOString(),
    lastAgentText: "BuildBot3 disk cleanup is running; waiting on the remote-dev agent to free disk space. Need to deploy to production after cleanup.",
    lastAgentFull: "BuildBot3 disk cleanup is running; waiting on the remote-dev agent to free disk space. Need to deploy to production after cleanup."
  };
  let rlCleanup = {
    ...cleanupSibling,
    agentStatus: "running",
    lastAgentAt: new Date(rlClock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(rlClock - 2 * MIN).toISOString()
  };
  const rlSup = new FleetSupervisor({
    dataDir: rlDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => rlClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => [rlQa, rlCleanup],
      executor: {
        async deliver(args) { rlDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => rlSup.stop());
  await rlSup.tick({ reason: "test" });
  assert.equal(rlSup.blockerCoordinations.has(rlQa.key), false, "Hard Red Line must block installing a passive watch");
  assert.ok(rlSup.store.openQuestions().some((q) => q.threadKey === rlQa.key), "Hard Red Line must preserve an owner alert question");
  assert.equal(rlDelivered.filter((d) => d.thread.key === rlQa.key).length, 0);

  // 9. Two handoff-waiting QA consumers reporting BuildBot3 cleanup running MUST NOT match each other as siblings!
  const qaWaitA = {
    key: "paseo:srv_mac.qa_wait_a",
    kind: "paseo",
    title: "Sales QA A",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    lastAgentText: "The BuildBot3 cleanup is running. The remote-dev agent will tell me when the disk is freed and the queue is moving again.",
    meta: { serverId: "srv_mac" }
  };
  const qaWaitB = {
    key: "paseo:srv_mac.qa_wait_b",
    kind: "paseo",
    title: "Sales QA B",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    lastAgentText: "The BuildBot3 cleanup is running. The remote-dev agent will tell me when the disk is freed and the queue is moving again.",
    meta: { serverId: "srv_mac" }
  };
  const peerHandoff = findUnblockingSiblings({
    blockerText: qaWaitA.lastAgentText,
    blockedThread: qaWaitA,
    threadsByKey: new Map([[qaWaitA.key, qaWaitA], [qaWaitB.key, qaWaitB]])
  });
  assert.equal(peerHandoff.siblings.length, 0, "two handoff-waiting QA consumers must not match each other as sibling owners");

  // 10. PR #462 Round 8 regressions:
  //     a) "Task completed. The remote-dev agent will report metrics tomorrow." is NOT a dependency blocker!
  //     b) "The task is blocked on BuildBot3. Disk cleanup is done only after the operator approves it." stays blocked!
  //     c) Archived session with blocked outcome ("Blocked on owner approval to delete disk caches") is NOT recalled as a past fix!
  const completedInfoUpdate = {
    key: "paseo:srv_1.completed_info",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Task completed. The remote-dev agent will report metrics tomorrow.",
    lastAgentFull: "Task completed. The remote-dev agent will report metrics tomorrow."
  };
  assert.equal(diagnoseAgentBlocker(completedInfoUpdate, { now: clock }), null, "planned informational report on completed task must not trigger dependency-blocker");

  const trailingCondCleanup = {
    key: "paseo:srv_1.trailing_cond",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "The task is blocked on BuildBot3. Disk cleanup is done only after the operator approves it.",
    lastAgentFull: "The task is blocked on BuildBot3. Disk cleanup is done only after the operator approves it."
  };
  assert.equal(diagnoseAgentBlocker(trailingCondCleanup, { now: clock })?.kind, "dependency-blocker", "trailing conditional clause ('only after the operator approves it') must not resolve cleanup blocker");

  const archivedBlockedHint = findPastResolutionHint("Blocked on BuildBot3 disk cleanup floor 50 GiB.", {
    repo: "buildbetter-app/buildbetter",
    indexedSessions: [{
      key: "paseo:srv_bb3.archived_unfinished",
      title: "BuildBot3 disk cleanup",
      repo: "buildbetter-app/buildbetter",
      archived: true,
      status: "archived",
      outcome: "Blocked on owner approval to delete disk caches"
    }]
  });
  assert.equal(archivedBlockedHint, null, "archived session with blocked outcome must not be recalled as a resolved past fix");

  // 11. PR #462 Round 9 regressions:
  //     a) "Task completed. BuildBot3 queue is running normally." is NOT a dependency blocker!
  //     b) Cleanup sibling reporting "Cleanup finished earlier. BuildBot3 cleanup is blocked again. Should I resume cleanup?"
  //        must NOT trigger immediate pre-resolved resume!
  const healthyQueue = {
    key: "paseo:srv_1.healthy_queue",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: new Date(clock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(clock - 5 * MIN).toISOString(),
    lastAgentText: "Task completed. BuildBot3 queue is running normally.",
    lastAgentFull: "Task completed. BuildBot3 queue is running normally."
  };
  assert.equal(diagnoseAgentBlocker(healthyQueue, { now: clock }), null, "healthy running BuildBot3 queue must not trigger dependency-blocker");

  const relapsedDir = makeTempDir(t, "openagi-r9-relapsed-");
  const relapsedClock = Date.parse("2026-12-05T08:00:00.000Z");
  const relapsedDelivered = [];
  const relapsedQa = {
    ...qaDiskFull,
    key: "paseo:srv_mac.qa_relapsed",
    id: "qa_relapsed",
    lastAgentAt: new Date(relapsedClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(relapsedClock - 10 * MIN).toISOString()
  };
  const relapsedSibling = {
    ...cleanupSibling,
    key: "paseo:srv_bb3.cleanup_relapsed",
    id: "cleanup_relapsed",
    agentStatus: "idle",
    lastAgentAt: new Date(relapsedClock - 2 * MIN).toISOString(),
    lastActivityAt: new Date(relapsedClock - 2 * MIN).toISOString(),
    lastAgentText: "Cleanup finished earlier. BuildBot3 cleanup is blocked again. Should I resume cleanup?",
    lastAgentFull: "Cleanup finished earlier. BuildBot3 cleanup is blocked again. Should I resume cleanup?"
  };
  const relapsedSup = new FleetSupervisor({
    dataDir: relapsedDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => relapsedClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => [relapsedQa, relapsedSibling],
      executor: {
        async deliver(args) { relapsedDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => relapsedSup.stop());
  await relapsedSup.tick({ reason: "test" });
  assert.equal(relapsedDelivered.filter((d) => d.thread.key === relapsedQa.key && d.playbook === "unblock-dependency").length, 0, "later blocked statement in sibling reply must prevent immediate resume");
  assert.equal(relapsedSup.blockerCoordinations.has(relapsedQa.key), true, "relapsed cleanup sibling awaiting owner resume should attach passive watch instead of resuming QA");

  // 12. PR #462 Round 10 regressions:
  //     a) Session continuing work AFTER an older merged PR (merged 30m ago, new blocker 5m ago) still coordinates!
  //     b) Passive watch stays held when cleanup sibling finishes turn with background-wait progress update!
  const postMergeDir = makeTempDir(t, "openagi-r10-postmerge-");
  const pmClock = Date.parse("2026-12-05T09:00:00.000Z");
  const pmDelivered = [];
  const postMergeBlocked = {
    key: "paseo:srv_1.post_merge_blocked",
    kind: "paseo",
    id: "post_merge_blocked",
    title: "Follow-up after PR #42",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: ["acme/app#42"],
    agentStatus: "idle",
    lastUserAt: new Date(pmClock - 20 * MIN).toISOString(),
    lastUserText: "Continue post-merge verification",
    lastAgentAt: new Date(pmClock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(pmClock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because origin/main is red.",
    lastAgentFull: "Cannot proceed because origin/main is red.",
    meta: { serverId: "srv_1", isLocalHost: true }
  };
  const pmMainOwner = {
    key: "paseo:srv_1.pm_main_owner",
    kind: "paseo",
    id: "pm_main_owner",
    title: "Fix red main-health CI",
    repo: "acme/app",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(pmClock - 240 * MIN).toISOString(),
    lastUserText: "Keep main green",
    lastAgentAt: new Date(pmClock - 40 * MIN).toISOString(),
    lastActivityAt: new Date(pmClock - 40 * MIN).toISOString(),
    lastAgentText: "Monitoring main.",
    meta: { serverId: "srv_1", isLocalHost: true }
  };
  const pmSup = new FleetSupervisor({
    dataDir: postMergeDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { bb3: true, storage: true },
    deps: {
      now: () => pmClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => [postMergeBlocked, pmMainOwner],
      fetchPrStates: async () => new Map([["acme/app#42", { ref: "acme/app#42", repo: "acme/app", number: 42, state: "MERGED", mergedAt: new Date(pmClock - 30 * MIN).toISOString() }]]),
      executor: {
        async deliver(args) { pmDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => pmSup.stop());
  await pmSup.tick({ reason: "test" });
  assert.equal(pmDelivered.filter((d) => d.thread.key === pmMainOwner.key && d.playbook === "blocker-delegate").length, 1, "blocker reported AFTER an older PR merged must still coordinate with main-recovery sibling");

  // Passive watch held across background-wait sibling update ("Cleanup is running in the background. I'll report when it finishes.")
  const bgDir = makeTempDir(t, "openagi-r10-bgwait-");
  let bgClock = Date.parse("2026-12-05T10:00:00.000Z");
  const bgDelivered = [];
  let bgSib = {
    ...cleanupSibling,
    key: "paseo:srv_bb3.bg_cleanup",
    id: "bg_cleanup",
    agentStatus: "running",
    lastAgentAt: new Date(bgClock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(bgClock - 2 * MIN).toISOString()
  };
  const bgQa = {
    ...qaDiskFull,
    key: "paseo:srv_mac.bg_qa",
    id: "bg_qa",
    lastAgentAt: new Date(bgClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(bgClock - 10 * MIN).toISOString()
  };
  let bgThreads = [bgQa, bgSib];
  const bgSup = new FleetSupervisor({
    dataDir: bgDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => bgClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => bgThreads,
      executor: {
        async deliver(args) { bgDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => bgSup.stop());
  await bgSup.tick({ reason: "test" });
  assert.equal(bgSup.blockerCoordinations.has(bgQa.key), true);
  bgClock += 5 * MIN;
  bgSib = {
    ...bgSib,
    agentStatus: "idle",
    lastAgentAt: new Date(bgClock - MIN).toISOString(),
    lastActivityAt: new Date(bgClock - MIN).toISOString(),
    lastAgentText: "Cleanup is running in the background. I'll report when it finishes.",
    lastAgentFull: "Cleanup is running in the background. I'll report when it finishes."
  };
  bgThreads = [bgQa, bgSib];
  await bgSup.tick({ reason: "test" });
  assert.equal(bgDelivered.filter((d) => d.thread.key === bgQa.key && d.playbook === "unblock-dependency").length, 0, "background-wait progress update must not prematurely resume dependent");
  assert.equal(bgSup.blockerCoordinations.has(bgQa.key), true, "passive watch must stay retained while sibling awaits background cleanup");

  // 13. PR #462 Round 11 regressions:
  //     a) Past-tense completed approval ("Main is now green after the operator approved the fix.") is resolved,
  //        while pending approval ("Disk is freed after the operator approves cleanup.") remains blocked.
  const pastApprovalDiag = diagnoseAgentBlocker({
    key: "paseo:srv_1.past_approval",
    agentStatus: "idle",
    lastAgentAt: new Date(bgClock - 5 * MIN).toISOString(),
    lastAgentText: "Initially origin/main is red. Main is now green after the operator approved the fix."
  }, { now: bgClock });
  assert.equal(pastApprovalDiag, null, "past-tense completed approval explanation must resolve blocker");
  const pendingApprovalDiag = diagnoseAgentBlocker({
    key: "paseo:srv_1.pending_approval",
    agentStatus: "idle",
    lastAgentAt: new Date(bgClock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because BuildBot3 disk cleanup is paused. Disk is freed after the operator approves cleanup."
  }, { now: bgClock });
  assert.equal(pendingApprovalDiag?.kind, "dependency-blocker", "present-tense trailing approval condition must keep blocker active");

  //     b) Second dependent sharing a passive coordination watch inherits passiveWatch=true so non-resolution
  //        sibling updates do NOT prematurely resume the second dependent!
  const sharedPassiveDir = makeTempDir(t, "openagi-r11-shared-passive-");
  let spClock = Date.parse("2026-12-05T11:00:00.000Z");
  const spDelivered = [];
  const spDep1 = {
    key: "paseo:srv_mac.sp_dep1",
    kind: "paseo",
    id: "sp_dep1",
    title: "QA flow 1 (disk full)",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    error: { kind: "disk-full", text: "ENOSPC: no space left on device" },
    lastUserAt: new Date(spClock - 30 * MIN).toISOString(),
    lastUserText: "Run QA 1",
    lastAgentAt: new Date(spClock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(spClock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because BuildBot3 disk cleanup is running.",
    lastAgentFull: "Cannot proceed because BuildBot3 disk cleanup is running.",
    meta: { serverId: "srv_mac", isLocalHost: true }
  };
  const spDep2 = {
    key: "paseo:srv_mac.sp_dep2",
    kind: "paseo",
    id: "sp_dep2",
    title: "QA flow 2 (dependency blocked)",
    repo: "buildbetter-app/buildbetter",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(spClock - 30 * MIN).toISOString(),
    lastUserText: "Run QA 2",
    lastAgentAt: new Date(spClock - 5 * MIN).toISOString(),
    lastActivityAt: new Date(spClock - 5 * MIN).toISOString(),
    lastAgentText: "Cannot proceed because BuildBot3 disk cleanup is running.",
    lastAgentFull: "Cannot proceed because BuildBot3 disk cleanup is running.",
    meta: { serverId: "srv_mac", isLocalHost: true }
  };
  let spCleanup = {
    ...cleanupSibling,
    key: "paseo:srv_bb3.sp_cleanup",
    id: "sp_cleanup",
    agentStatus: "running",
    lastAgentAt: new Date(spClock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(spClock - 2 * MIN).toISOString(),
    meta: { serverId: "srv_bb3", isLocalHost: true }
  };
  let spThreads = [spDep1, spCleanup];
  const spSup = new FleetSupervisor({
    dataDir: sharedPassiveDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => spClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => spThreads,
      executor: {
        async deliver(args) { spDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => spSup.stop());
  // Tick 1: disk-full dependent creates passive watch on running cleanup owner.
  await spSup.tick({ reason: "test" });
  assert.equal(spSup.blockerCoordinations.get(spDep1.key)?.passiveWatch, true);
  // Tick 2: second dependency-blocked session with same fingerprint reuses the passive watch!
  spClock += 1 * MIN;
  spThreads = [spDep1, spDep2, spCleanup];
  await spSup.tick({ reason: "test" });
  assert.equal(spSup.blockerCoordinations.get(spDep2.key)?.passiveWatch, true, "shared watch copied from passive watch must preserve passiveWatch=true");
  // Tick 3: cleanup owner becomes idle with a non-resolution status update -> NEITHER dependent resumes!
  spClock += 5 * MIN;
  spCleanup = {
    ...spCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(spClock - MIN).toISOString(),
    lastActivityAt: new Date(spClock - MIN).toISOString(),
    lastAgentText: "I inspected the cache directories and will investigate disk usage next.",
    lastAgentFull: "I inspected the cache directories and will investigate disk usage next."
  };
  spThreads = [spDep1, spDep2, spCleanup];
  await spSup.tick({ reason: "test" });
  assert.equal(spDelivered.filter((d) => d.playbook === "unblock-dependency").length, 0, "neither dependent may prematurely resume on non-resolution update");
  assert.equal(spSup.blockerCoordinations.has(spDep1.key), true);
  assert.equal(spSup.blockerCoordinations.has(spDep2.key), true, "second dependent must retain passive watch until cleanup resolves");
  // Tick 4: cleanup owner reports actual resolution -> BOTH dependents resume!
  spClock += 5 * MIN;
  spCleanup = {
    ...spCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(spClock - MIN).toISOString(),
    lastActivityAt: new Date(spClock - MIN).toISOString(),
    lastAgentText: "Disk cleanup finished; BuildBot3 now has 180 GiB free and the queue is moving again.",
    lastAgentFull: "Disk cleanup finished; BuildBot3 now has 180 GiB free and the queue is moving again."
  };
  spThreads = [spDep1, spDep2, spCleanup];
  await spSup.tick({ reason: "test" });
  assert.equal(spDelivered.filter((d) => d.playbook === "unblock-dependency").length, 2, "both dependents should resume once cleanup actually completes");

  // 14. PR #462 Round 12 regression: unrelated recovery ("Main is now green. Should I continue disk cleanup?")
  //     from a multi-workstream cleanup sibling must NOT release a disk-blocked dependent!
  const unrelDir = makeTempDir(t, "openagi-r12-unrelated-recovery-");
  let urClock = Date.parse("2026-12-05T12:00:00.000Z");
  const urDelivered = [];
  const urQa = {
    ...qaDiskFull,
    key: "paseo:srv_mac.ur_qa",
    id: "ur_qa",
    lastAgentAt: new Date(urClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(urClock - 10 * MIN).toISOString()
  };
  let urCleanup = {
    ...cleanupSibling,
    key: "paseo:srv_bb3.ur_cleanup",
    id: "ur_cleanup",
    agentStatus: "running",
    lastAgentAt: new Date(urClock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(urClock - 2 * MIN).toISOString()
  };
  let urThreads = [urQa, urCleanup];
  const urSup = new FleetSupervisor({
    dataDir: unrelDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => urClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => urThreads,
      executor: {
        async deliver(args) { urDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => urSup.stop());
  await urSup.tick({ reason: "test" });
  assert.equal(urSup.blockerCoordinations.has(urQa.key), true);
  urClock += 5 * MIN;
  urCleanup = {
    ...urCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(urClock - MIN).toISOString(),
    lastActivityAt: new Date(urClock - MIN).toISOString(),
    lastAgentText: "Main is now green. Should I continue disk cleanup?",
    lastAgentFull: "Main is now green. Should I continue disk cleanup?"
  };
  urThreads = [urQa, urCleanup];
  await urSup.tick({ reason: "test" });
  assert.equal(urDelivered.filter((d) => d.thread.key === urQa.key && d.playbook === "unblock-dependency").length, 0, "unrelated 'Main is now green.' must not release disk-blocked dependent");
  assert.equal(urSup.blockerCoordinations.has(urQa.key), true, "passive watch must stay held when sibling only cleared an unrelated workstream");

  // 15. PR #462 Round 13 regression: explicit disk recovery followed by an UNRELATED blocker
  //     ("Main remains red. Should I tackle main recovery next?") still resumes the disk-blocked QA dependent!
  urClock += 5 * MIN;
  urCleanup = {
    ...urCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(urClock - MIN).toISOString(),
    lastActivityAt: new Date(urClock - MIN).toISOString(),
    lastAgentText: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again. Main remains red. Should I tackle main recovery next?",
    lastAgentFull: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again. Main remains red. Should I tackle main recovery next?"
  };
  urThreads = [urQa, urCleanup];
  await urSup.tick({ reason: "test" });
  assert.equal(urDelivered.filter((d) => d.thread.key === urQa.key && d.playbook === "unblock-dependency").length, 1, "completed disk recovery must resume QA even when sibling mentions unrelated red main");
  assert.equal(urSup.blockerCoordinations.has(urQa.key), false, "passive watch must clear once disk recovery succeeds");

  // 16. PR #462 Round 14 regression: completed disk recovery followed by an UNRELATED operator wall
  //     ("An operator must apply the EKS change.") still resumes QA without propagating the EKS wall to QA!
  const wallDir = makeTempDir(t, "openagi-r14-unrelated-wall-");
  let wallClock = Date.parse("2026-12-05T13:00:00.000Z");
  const wallDelivered = [];
  const wallQa = {
    ...qaDiskFull,
    key: "paseo:srv_mac.wall_qa",
    id: "wall_qa",
    lastAgentAt: new Date(wallClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(wallClock - 10 * MIN).toISOString()
  };
  let wallCleanup = {
    ...cleanupSibling,
    key: "paseo:srv_bb3.wall_cleanup",
    id: "wall_cleanup",
    agentStatus: "running",
    lastAgentAt: new Date(wallClock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(wallClock - 2 * MIN).toISOString()
  };
  let wallThreads = [wallQa, wallCleanup];
  const wallSup = new FleetSupervisor({
    dataDir: wallDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => wallClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => wallThreads,
      executor: {
        async deliver(args) { wallDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => wallSup.stop());
  await wallSup.tick({ reason: "test" });
  assert.equal(wallSup.blockerCoordinations.has(wallQa.key), true);
  wallClock += 5 * MIN;
  wallCleanup = {
    ...wallCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(wallClock - MIN).toISOString(),
    lastActivityAt: new Date(wallClock - MIN).toISOString(),
    lastAgentText: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again. An operator must apply the EKS change.",
    lastAgentFull: "Cleanup finished; BuildBot3 now has 140 GiB free and the queue is moving again. An operator must apply the EKS change."
  };
  wallThreads = [wallQa, wallCleanup];
  await wallSup.tick({ reason: "test" });
  assert.equal(wallDelivered.filter((d) => d.thread.key === wallQa.key && d.playbook === "unblock-dependency").length, 1, "disk recovery must resume QA even when sibling hits an unrelated EKS operator wall");
  assert.equal(wallSup.store.openQuestions().filter((q) => q.threadKey === wallQa.key).length, 0, "unrelated EKS operator wall must not be escalated onto the disk-freed QA session");

  // 17. PR #462 Round 15 regression: interrogative recovery question ("Is BuildBot3 back online? Should I resume cleanup?")
  //     must NOT count as cleanup-resolution evidence!
  const qDir = makeTempDir(t, "openagi-r15-recovery-question-");
  let qClock = Date.parse("2026-12-05T14:00:00.000Z");
  const qDelivered = [];
  const qQa = {
    ...qaDiskFull,
    key: "paseo:srv_mac.q_qa",
    id: "q_qa",
    lastAgentAt: new Date(qClock - 10 * MIN).toISOString(),
    lastActivityAt: new Date(qClock - 10 * MIN).toISOString()
  };
  let qCleanup = {
    ...cleanupSibling,
    key: "paseo:srv_bb3.q_cleanup",
    id: "q_cleanup",
    agentStatus: "running",
    lastAgentAt: new Date(qClock - 15 * MIN).toISOString(),
    lastActivityAt: new Date(qClock - 2 * MIN).toISOString()
  };
  let qThreads = [qQa, qCleanup];
  const qSup = new FleetSupervisor({
    dataDir: qDir,
    config: {
      mode: "auto",
      push: "off",
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => qClock,
      env: {},
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => qThreads,
      executor: {
        async deliver(args) { qDelivered.push(args); return { status: "sent", route: "paseo-send" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: { async notifyQuestion() { return { outreachId: null, pushed: false, skipped: "push-off" }; } }
    }
  });
  t.after(() => qSup.stop());
  await qSup.tick({ reason: "test" });
  assert.equal(qSup.blockerCoordinations.has(qQa.key), true);
  qClock += 5 * MIN;
  qCleanup = {
    ...qCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(qClock - MIN).toISOString(),
    lastActivityAt: new Date(qClock - MIN).toISOString(),
    lastAgentText: "Is BuildBot3 back online? Should I resume cleanup?",
    lastAgentFull: "Is BuildBot3 back online? Should I resume cleanup?"
  };
  qThreads = [qQa, qCleanup];
  await qSup.tick({ reason: "test" });
  assert.equal(qDelivered.filter((d) => d.thread.key === qQa.key && d.playbook === "unblock-dependency").length, 0, "interrogative 'Is BuildBot3 back online?' must not resume QA");
  assert.equal(qSup.blockerCoordinations.has(qQa.key), true, "passive watch must remain active when cleanup sibling only asks a recovery question");

  // 18. PR #462 Round 16 regression: contradictory clause within the same sentence
  //     ("Cleanup finished, but BuildBot3 disk is still full. Should I delete more caches?") must NOT clear the watch!
  qClock += 5 * MIN;
  qCleanup = {
    ...qCleanup,
    agentStatus: "idle",
    lastAgentAt: new Date(qClock - MIN).toISOString(),
    lastActivityAt: new Date(qClock - MIN).toISOString(),
    lastAgentText: "Cleanup finished, but BuildBot3 disk is still full. Should I delete more caches?",
    lastAgentFull: "Cleanup finished, but BuildBot3 disk is still full. Should I delete more caches?"
  };
  qThreads = [qQa, qCleanup];
  await qSup.tick({ reason: "test" });
  assert.equal(qDelivered.filter((d) => d.thread.key === qQa.key && d.playbook === "unblock-dependency").length, 0, "same-sentence contradictory clause 'but BuildBot3 disk is still full' must not resume QA");
  assert.equal(qSup.blockerCoordinations.has(qQa.key), true, "passive watch must stay held while BuildBot3 disk is still full");
});
