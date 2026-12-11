import test from "node:test";
import assert from "node:assert/strict";

import { buildCanonicalPortfolio, isActiveWorkWaitingOnApproval } from "../src/fleet/portfolio.js";

const NOW = Date.parse("2026-12-11T00:00:00.000Z");

test("1. Portfolio emits normalized unique matchers on every project bucket for Mac/iOS search", () => {
  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        {
          name: "SIWC",
          pinned: true,
          repo: "buildbetter-app/buildbetter",
          matchers: [
            "Sign in with ChatGPT",
            "buildbetter-app/buildbetter#11122",
            "  sign in with chatgpt  ",
            "",
            null,
            "SIWC"
          ]
        },
        {
          name: "siwc",
          matchers: ["ChatGPT OAuth", "SIWC"]
        },
        {
          name: "OpenAGI",
          pinned: true,
          repo: "Spshulem/openAGI"
        }
      ]
    },
    snapshot: {
      at: new Date(NOW).toISOString(),
      mode: "auto",
      threads: [
        {
          key: "paseo:s1.discovered",
          title: "Unconfigured repo task",
          repo: "buildbetter-app/scratch-tool",
          state: "running",
          lastActivityAt: new Date(NOW - 60_000).toISOString()
        }
      ]
    }
  });

  const siwc = portfolio.projects.find((p) => p.id === "siwc");
  assert.ok(siwc);
  assert.deepEqual(siwc.matchers, [
    "Sign in with ChatGPT",
    "buildbetter-app/buildbetter#11122",
    "SIWC",
    "ChatGPT OAuth"
  ]);

  // Simulate Mac/iOS search query "sign in with ChatGPT" matching against name + matchers
  const query = "sign in with ChatGPT".toLowerCase();
  const hits = portfolio.projects.filter((p) =>
    p.name.toLowerCase().includes(query)
    || (p.matchers ?? []).some((m) => m.toLowerCase().includes(query))
  );
  assert.deepEqual(hits.map((p) => p.id), ["siwc"]);

  const openagi = portfolio.projects.find((p) => p.id === "openagi");
  assert.ok(openagi);
  assert.deepEqual(openagi.matchers, []);

  const discovered = portfolio.projects.find((p) => p.id === "scratch-tool");
  assert.ok(discovered);
  assert.deepEqual(discovered.matchers, []);
});

test("2. Approval-waiting activeWork elevates projects to waiting_on_you without false-positives on autonomous work", () => {
  // Unit assertions on helper
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Ship OAuth", nextAction: "Awaiting owner approval", state: "active" }), true);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Dispatch PR", nextAction: "Awaiting dispatch confirmation", state: "active" }), true);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Handoff", nextAction: "Resume after handoff approval", state: "active" }), true);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Pricing", nextAction: "Waiting on Spencer to pick tier", state: "active" }), true);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Cutover", nextAction: "Waiting for approval from owner", state: "active" }), true);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Release", nextAction: null, state: "awaiting_approval" }), true);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Release", nextAction: null, state: "waiting_on_owner" }), true);

  // Autonomous active work MUST NOT false-positive
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "CI", nextAction: "Monitor CI", state: "active" }), false);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Tests", nextAction: "Fix failing tests", state: "active" }), false);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Checks", nextAction: "Wait for CI", state: "waiting-ci" }), false);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Build", nextAction: "Waiting on CI checks to pass", state: "active" }), false);
  assert.equal(isActiveWorkWaitingOnApproval({ goal: "Unit", nextAction: "Check approval endpoint tests", state: "active" }), false);

  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        { name: "SIWC", pinned: true, repo: "buildbetter-app/buildbetter" },
        { name: "Paid Ads", pinned: true, repo: "buildbetter-app/paid-ads" },
        { name: "Loopit", pinned: true, repo: "buildbetter-app/loopit" },
        { name: "IdleActiveWork", pinned: true, repo: "buildbetter-app/idle-aw" },
        { name: "DoneActiveWork", pinned: true, approvedDone: true, repo: "buildbetter-app/done-aw" },
        { name: "AlreadyAsked", pinned: true, repo: "buildbetter-app/asked" }
      ]
    },
    activeWorkItems: [
      {
        id: "aw_siwc_1",
        project: "SIWC",
        goal: "Ship Sign in with ChatGPT OAuth",
        nextAction: "Awaiting owner dispatch confirmation before merging PR #11122",
        state: "active"
      },
      {
        id: "aw_siwc_2",
        project: "SIWC",
        goal: "Roll out ChatGPT callback redirect",
        nextAction: "Dispatch after handoff approval",
        state: "active"
      },
      {
        id: "aw_ads_state",
        project: "Paid Ads",
        goal: "Launch Q4 LinkedIn ad set",
        nextAction: null,
        state: "awaiting_owner_approval"
      },
      {
        id: "aw_loopit_ci",
        project: "Loopit",
        goal: "Stabilize Loopit sync",
        nextAction: "Monitor CI",
        state: "active"
      },
      {
        id: "aw_idle_normal",
        project: "IdleActiveWork",
        goal: "Refactor webhook retries",
        nextAction: "Fix failing tests",
        state: "active"
      },
      {
        id: "aw_done_normal",
        project: "DoneActiveWork",
        goal: "Verify post-deploy metrics",
        nextAction: "Wait for CI",
        state: "active"
      },
      {
        id: "aw_asked_approval",
        project: "AlreadyAsked",
        goal: "Rotate webhook secret",
        nextAction: "Waiting on Spencer",
        state: "active"
      }
    ],
    openQuestions: [
      {
        id: "q_asked_1",
        status: "open",
        kind: "agent-ask",
        threadKey: "paseo:s1.asked",
        title: "Approve production webhook secret cutover?",
        body: "Ready to rotate key.",
        options: ["Approve", "Hold"]
      }
    ],
    snapshot: {
      at: new Date(NOW).toISOString(),
      mode: "auto",
      threads: [
        {
          key: "paseo:s1.loopit_run",
          title: "Loopit sync tests",
          repo: "buildbetter-app/loopit",
          state: "running",
          lastActivityAt: new Date(NOW - 30_000).toISOString()
        },
        {
          key: "paseo:s1.asked",
          title: "Webhook secret rotation",
          repo: "buildbetter-app/asked",
          state: "needs-human",
          reason: "Waiting on owner cutover",
          lastActivityAt: new Date(NOW - 30_000).toISOString()
        },
        {
          key: "paseo:s1.idle_done_thread",
          title: "Old finished PR",
          repo: "buildbetter-app/idle-aw",
          state: "idle-no-pr",
          lastActivityAt: new Date(NOW - 120_000).toISOString()
        }
      ]
    }
  });

  // SIWC: elevated via approval-waiting activeWork items (2 items -> +1 more)
  const siwc = portfolio.projects.find((p) => p.id === "siwc");
  assert.equal(siwc.stage, "waiting_on_you");
  assert.equal(siwc.status, "needs-you");
  assert.equal(siwc.counts.approvalWaitingWork, 2);
  assert.match(siwc.stageReason, /Ship Sign in with ChatGPT OAuth: Awaiting owner dispatch confirmation/i);
  assert.match(siwc.stageReason, /\(\+1 more\)/);
  assert.equal(siwc.activeWork[0].state, "active");

  // Paid Ads: elevated via item.state ("awaiting_owner_approval")
  const ads = portfolio.projects.find((p) => p.id === "paid-ads");
  assert.equal(ads.stage, "waiting_on_you");
  assert.equal(ads.counts.approvalWaitingWork, 1);
  assert.match(ads.stageReason, /Launch Q4 LinkedIn ad set: awaiting owner approval/i);

  // Loopit: normal "Monitor CI" + running thread -> stays moving_forward, approvalWaitingWork === 0
  const loopit = portfolio.projects.find((p) => p.id === "loopit");
  assert.equal(loopit.stage, "moving_forward");
  assert.equal(loopit.counts.approvalWaitingWork, 0);

  // IdleActiveWork: normal activeWork with 0 running/waitingCi/agentWork/autoRecovering -> NEVER moving_forward!
  const idleAw = portfolio.projects.find((p) => p.id === "idleactivework");
  assert.equal(idleAw.stage, "idle");
  assert.notEqual(idleAw.stage, "moving_forward");
  assert.equal(idleAw.counts.approvalWaitingWork, 0);

  // DoneActiveWork: approvedDone=true with 0 running/waitingCi/agentWork/autoRecovering -> done, NEVER moving_forward!
  const doneAw = portfolio.projects.find((p) => p.id === "doneactivework");
  assert.equal(doneAw.stage, "done");
  assert.notEqual(doneAw.stage, "moving_forward");
  assert.equal(doneAw.counts.approvalWaitingWork, 0);

  // AlreadyAsked: open question takes stageReason precedence while approvalWaitingWork is still counted
  const asked = portfolio.projects.find((p) => p.id === "alreadyasked");
  assert.equal(asked.stage, "waiting_on_you");
  assert.equal(asked.counts.needsYou, 1);
  assert.equal(asked.counts.approvalWaitingWork, 1);
  assert.match(asked.stageReason, /Approve production webhook secret cutover/i);

  // Totals & summary stay honest and additive
  assert.equal(portfolio.totals.approvalWaitingWork, 4);
  assert.equal(portfolio.totals.waitingOnYou, 3); // siwc, paid-ads, alreadyasked
  assert.equal(portfolio.totals.movingForward, 1); // loopit
  assert.equal(portfolio.totals.idle, 1); // idleactivework
  assert.equal(portfolio.totals.done, 1); // doneactivework
  // 1 open question (AlreadyAsked) + 2 approvalWaitingWork (SIWC) + 1 (Paid Ads); AlreadyAsked is not double-counted
  assert.equal(portfolio.summary.needsHumanDecisionCount, 4);
});

test("3. Portfolio emits goal, hasExplicitGoal, fallback hierarchy, and summary missingGoalCount / missingGoalProjects audit", () => {
  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        {
          name: "ExplicitGoalOnly",
          pinned: true,
          goal: "Ship Sign in with ChatGPT GA",
          repo: "buildbetter-app/explicit-only"
        },
        {
          name: "CharterGoalOnly",
          pinned: true,
          charter: { objective: "Stabilize billing sync pipeline" },
          repo: "buildbetter-app/charter-only"
        },
        {
          name: "ActiveWorkFallback",
          pinned: true,
          repo: "buildbetter-app/aw-fallback"
        },
        {
          name: "ThreadTitleFallback",
          pinned: true,
          repo: "buildbetter-app/thread-fallback"
        },
        {
          name: "PinnedNoGoal",
          pinned: true,
          repo: "buildbetter-app/pinned-no-goal"
        },
        {
          name: "UnpinnedIdleNoGoal",
          pinned: false,
          repo: "buildbetter-app/unpinned-idle"
        }
      ]
    },
    activeWorkItems: [
      {
        id: "aw_fb",
        project: "ActiveWorkFallback",
        goal: "Ship AppFolio lifecycle export",
        nextAction: "Monitor CI",
        state: "active"
      }
    ],
    snapshot: {
      at: new Date(NOW).toISOString(),
      mode: "auto",
      threads: [
        {
          key: "paseo:s1.tf_old",
          title: "Older thread title",
          repo: "buildbetter-app/thread-fallback",
          state: "done",
          lastActivityAt: new Date(NOW - 3_600_000).toISOString()
        },
        {
          key: "paseo:s1.tf_new",
          title: "Newest active thread title",
          repo: "buildbetter-app/thread-fallback",
          state: "running",
          lastActivityAt: new Date(NOW - 60_000).toISOString()
        },
        {
          key: "paseo:s1.untitled_active",
          repo: "buildbetter-app/unpinned-active-untitled",
          state: "running",
          lastActivityAt: new Date(NOW - 30_000).toISOString()
        }
      ]
    }
  });

  // Explicit proj.goal with charter === null keeps charter null and sets goal + hasExplicitGoal=true
  const explicitOnly = portfolio.projects.find((p) => p.id === "explicitgoalonly");
  assert.equal(explicitOnly.goal, "Ship Sign in with ChatGPT GA");
  assert.equal(explicitOnly.hasExplicitGoal, true);
  assert.equal(explicitOnly.charter, null);

  // Charter objective sets goal + hasExplicitGoal=true
  const charterOnly = portfolio.projects.find((p) => p.id === "chartergoalonly");
  assert.equal(charterOnly.goal, "Stabilize billing sync pipeline");
  assert.equal(charterOnly.hasExplicitGoal, true);
  assert.equal(charterOnly.charter.objective, "Stabilize billing sync pipeline");

  // ActiveWork fallback sets derived goal with hasExplicitGoal=false
  const awFallback = portfolio.projects.find((p) => p.id === "activeworkfallback");
  assert.equal(awFallback.goal, "Ship AppFolio lifecycle export");
  assert.equal(awFallback.hasExplicitGoal, false);

  // Thread title fallback picks newest unmuted thread title with hasExplicitGoal=false
  const threadFallback = portfolio.projects.find((p) => p.id === "threadtitlefallback");
  assert.equal(threadFallback.goal, "Newest active thread title");
  assert.equal(threadFallback.hasExplicitGoal, false);

  // Quiet pinned project with no goal/charter/activeWork/threads -> goal=null, hasExplicitGoal=false
  const pinnedNoGoal = portfolio.projects.find((p) => p.id === "pinnednogoal");
  assert.equal(pinnedNoGoal.goal, null);
  assert.equal(pinnedNoGoal.hasExplicitGoal, false);

  // Untitled active thread does NOT leak raw thread key as goal -> goal=null, hasExplicitGoal=false
  const unpinnedUntitled = portfolio.projects.find((p) => p.id === "unpinned-active-untitled");
  assert.ok(unpinnedUntitled);
  assert.equal(unpinnedUntitled.goal, null);
  assert.equal(unpinnedUntitled.hasExplicitGoal, false);

  // Summary missing-goal audit:
  // Includes: ActiveWorkFallback, ThreadTitleFallback, PinnedNoGoal (pinned without explicit goal)
  //           + unpinned-active-untitled (active without explicit goal or fallback goal)
  // Excludes: ExplicitGoalOnly, CharterGoalOnly (have explicit goal), UnpinnedIdleNoGoal (unpinned & idle)
  assert.equal(portfolio.summary.missingGoalCount, 4);
  assert.deepEqual(
    [...portfolio.summary.missingGoalProjects].sort(),
    ["ActiveWorkFallback", "PinnedNoGoal", "ThreadTitleFallback", "unpinned-active-untitled"].sort()
  );
});

test("4. summary.missingGoalProjects caps cleanly when many projects lack explicit goals", () => {
  const manyPinned = Array.from({ length: 35 }, (_, i) => ({
    name: `PinnedProj-${String(i + 1).padStart(2, "0")}`,
    pinned: true
  }));

  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: { projects: manyPinned },
    snapshot: { at: new Date(NOW).toISOString(), threads: [] }
  });

  assert.equal(portfolio.summary.missingGoalCount, 35);
  assert.equal(portfolio.summary.missingGoalProjects.length, 30);
});
