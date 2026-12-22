import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  deriveBoardLabels,
  extractExplicitQuestionPrRef,
  extractExplicitQuestionPrRefs
} from "../src/fleet/cards.js";
import {
  evaluateGoalCompletion,
  isExternallyMergedCompleteWithoutDeployAsk
} from "../src/fleet/goal-contract.js";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { FleetSupervisor, groupQuestions, settledAsk } from "../src/fleet/supervisor.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-19T22:00:00.000Z");

function tmpDir(t, prefix = "openagi-stale-pr-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("extractExplicitQuestionPrRefs extracts multi-PR slash/comma/and refs and workspace-prefix repo", () => {
  const knownRepos = new Set(["Spshulem/openAGI", "buildbetter-app/bb-website", "buildbetter-app/buildbetter"]);
  const knownPrRefs = new Set(["Spshulem/openAGI#701", "Spshulem/openAGI#702"]);

  const refs = extractExplicitQuestionPrRefs(
    {
      title: "OpenAGI workspace: merge speed fixes #701/#702?",
      body: "Decision: Should these two speed fixes be merged into the main code?"
    },
    null,
    { knownRepos, knownPrRefs }
  );
  assert.deepEqual(refs, ["Spshulem/openAGI#701", "Spshulem/openAGI#702"]);
  assert.equal(
    extractExplicitQuestionPrRef(
      { title: "OpenAGI workspace: merge speed fixes #701/#702?" },
      null,
      { knownRepos, knownPrRefs }
    ),
    "Spshulem/openAGI#701"
  );

  // Without knownPrRefs, workspace prefix infers repo uniquely from knownRepos.
  const inferredOnly = extractExplicitQuestionPrRefs(
    { title: "OpenAGI workspace: merge speed fixes #701, #702?" },
    null,
    { knownRepos }
  );
  assert.deepEqual(inferredOnly, ["Spshulem/openAGI#701", "Spshulem/openAGI#702"]);
});

test("reconcileOpenQuestions and settleMergedMergeCards settle multi-PR merge asks once all PRs merge", async (t) => {
  const dir = tmpDir(t);
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { mode: "auto", paseo: { enabled: false }, bins: {}, limits: {} },
    deps: { now: () => NOW }
  });
  sup.lastPrReads.set("Spshulem/openAGI#701", { ref: "Spshulem/openAGI#701", state: "OPEN" });
  sup.lastPrReads.set("Spshulem/openAGI#702", { ref: "Spshulem/openAGI#702", state: "OPEN" });

  const q = sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.multi:1",
    kind: "agent-ask",
    threadKey: "paseo:srv.multi",
    prRef: null,
    mergeAsk: true,
    title: "OpenAGI workspace: merge speed fixes #701/#702?",
    body: "Should these two speed fixes be merged?",
    options: ["merge both", "merge neither"]
  });

  // Still open when only #701 is merged.
  const res1 = await sup.reconcileOpenQuestions({
    force: true,
    fetchPrs: async (refs) => {
      assert.ok(refs.includes("Spshulem/openAGI#701"));
      assert.ok(refs.includes("Spshulem/openAGI#702"));
      return new Map([
        ["Spshulem/openAGI#701", { ref: "Spshulem/openAGI#701", state: "MERGED", mergedAt: new Date(NOW - HOUR).toISOString() }],
        ["Spshulem/openAGI#702", { ref: "Spshulem/openAGI#702", state: "OPEN" }]
      ]);
    }
  });
  assert.equal(res1.closed.length, 0);
  assert.equal(sup.store.openQuestions().length, 1);

  // Settled when both #701 and #702 are merged.
  const res2 = await sup.reconcileOpenQuestions({
    force: true,
    fetchPrs: async () => new Map([
      ["Spshulem/openAGI#701", { ref: "Spshulem/openAGI#701", state: "MERGED", mergedAt: new Date(NOW - HOUR).toISOString() }],
      ["Spshulem/openAGI#702", { ref: "Spshulem/openAGI#702", state: "MERGED", mergedAt: new Date(NOW - 30 * 60_000).toISOString() }]
    ])
  });
  assert.equal(res2.closed.length, 1);
  assert.equal(res2.closed[0].id, q.id);
  assert.match(res2.closed[0].reason, /#701, #702 merged/);
  assert.equal(sup.store.openQuestions().length, 0);

  // Also test settleMergedMergeCards directly via terminalPrs ledger.
  const q2 = sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.multi:2",
    kind: "agent-ask",
    threadKey: "paseo:srv.multi",
    prRef: null,
    mergeAsk: true,
    title: "OpenAGI workspace: merge speed fixes #703/#704?",
    body: "Merge both?",
    options: ["merge both", "wait"]
  });
  sup.store.recordTerminalPr("Spshulem/openAGI#703", { state: "MERGED", mergedAt: new Date(NOW - HOUR).toISOString(), via: "poll" });
  sup.store.recordTerminalPr("Spshulem/openAGI#704", { state: "MERGED", mergedAt: new Date(NOW - HOUR).toISOString(), via: "poll" });
  sup.settleMergedMergeCards();
  assert.ok(!sup.store.openQuestions().some((x) => x.id === q2.id));
});

test("groupQuestions does not inherit an already-merged branch PR onto a post-merge ask, and deriveBoardLabels suppresses ci badge on settled PRs", () => {
  const byKey = new Map([
    ["paseo:srv.web", {
      key: "paseo:srv.web",
      repo: "buildbetter-app/bb-website",
      prRefs: ["buildbetter-app/bb-website#392"],
      pr: { ref: "buildbetter-app/bb-website#392", state: "MERGED", mergedAt: "2026-12-18T07:35:01Z" }
    }]
  ]);
  const grouped = groupQuestions([
    {
      threadKey: "paseo:srv.web",
      playbook: "ask",
      question: {
        kind: "agent-ask",
        mergeAsk: false,
        title: "Choose launch fixes and defaults",
        body: "Which build should /download serve? Keep green icon or black mark?",
        agentAskedAt: "2026-12-18T18:12:33Z"
      }
    }
  ], byKey, {
    knownRepos: new Set(["buildbetter-app/bb-website"]),
    terminalPrs: {
      "buildbetter-app/bb-website#392": { state: "MERGED", mergedAt: "2026-12-18T07:35:01Z", via: "event", verifiedAt: "2026-12-18T07:36:00Z" }
    }
  });
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].prRef, null);

  const labels = deriveBoardLabels({
    row: { state: "waiting", pr: { ref: "buildbetter-app/bb-website#392", state: "MERGED", ci: { state: "SUCCESS" } } },
    prRef: "buildbetter-app/bb-website#392",
    prState: "MERGED",
    ciState: "SUCCESS"
  });
  assert.ok(labels.includes("pr=#392"));
  assert.ok(!labels.some((l) => l.startsWith("ci=")), `expected no ci badge for merged PR, got ${labels.join(", ")}`);
});

test("deploy_approval blocks and settles ancient merged PRs (>7d) and 'PR #N is now merged. No additional action was taken.'", () => {
  assert.equal(
    isExternallyMergedCompleteWithoutDeployAsk("PR #699 is now merged. No additional action was taken."),
    true
  );
  assert.equal(
    isExternallyMergedCompleteWithoutDeployAsk("PR #699 is now merged. Ready to deploy?"),
    false
  );

  // settledAsk closes ancient deploy_approval gate (>7d merged, no active deploy ask).
  const staleGateReason = settledAsk({
    kind: "agent-ask",
    dedupeKey: "goal-gate:paseo:srv.k:deploy_approval:abc",
    prRef: "buildbetter-app/buildbetter#9292",
    agentAskedAt: new Date(NOW - HOUR).toISOString(),
    askContext: "The staging report is already published and no report update was necessary."
  }, {
    pr: {
      ref: "buildbetter-app/buildbetter#9292",
      state: "MERGED",
      title: "Use the Recordings list layout for Knowledge All Pages",
      mergedAt: new Date(NOW - 38 * DAY).toISOString()
    },
    now: NOW
  });
  assert.match(String(staleGateReason), /merged >7d ago without deploy ask/i);

  // evaluateGoalCompletion does not emit deploy_approval for PR merged >7d ago with no deploy ask.
  const goalRes = evaluateGoalCompletion(
    {
      threadKey: "paseo:srv.k",
      title: "Knowledge QA follow-ups",
      goal: "Fix and deploy Knowledge list layout and run QA",
      workflowKind: "ship_and_qa",
      requiresShipping: true,
      requiresPr: true,
      requiresDeploy: true,
      deployAuthorized: false,
      prRef: "buildbetter-app/buildbetter#9292"
    },
    {
      lastAgentText: "The staging report is already published and still passes the required content check.",
      lastAgentAt: new Date(NOW - HOUR).toISOString()
    },
    {
      pr: {
        ref: "buildbetter-app/buildbetter#9292",
        state: "MERGED",
        mergedAt: new Date(NOW - 38 * DAY).toISOString(),
        ci: { state: "SUCCESS" }
      },
      now: NOW
    }
  );
  assert.notEqual(goalRes.ownerGate, "deploy_approval");

  // Ancient session-error (>48h) auto-settles.
  const staleErrReason = settledAsk({
    kind: "session-error",
    threadKey: "paseo:srv.old",
    createdAt: new Date(NOW - 5 * DAY).toISOString()
  }, {
    thread: { key: "paseo:srv.old", agentStatus: "error" },
    now: NOW
  });
  assert.match(String(staleErrReason), /stale session error/i);
});

test("transient capacity blockers do not push 0-question projects into waiting_on_you", () => {
  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        { name: "ai-mmo", pinned: true },
        { name: "paseo", pinned: true }
      ]
    },
    snapshot: {
      at: new Date(NOW).toISOString(),
      threads: [
        {
          key: "paseo:srv.mmo",
          title: "AI MMO",
          project: "ai-mmo",
          state: "infra-blocked",
          reason: "Selected model is at capacity. Please try again later.",
          error: { kind: "overloaded", text: "Selected model is at capacity" },
          remediation: { exhausted: true, status: "needs_owner" },
          lastActivityAt: new Date(NOW - 4 * HOUR).toISOString()
        },
        {
          key: "paseo:srv.pas",
          title: "Paseo infra",
          project: "paseo",
          state: "infra-blocked",
          reason: "Selected model is at capacity. Please try again later.",
          error: { kind: "overloaded", text: "Selected model is at capacity" },
          remediation: { exhausted: true, status: "needs_owner" },
          lastActivityAt: new Date(NOW - 10 * 60_000).toISOString()
        }
      ]
    }
  });
  const mmo = portfolio.projects.find((p) => p.name === "ai-mmo");
  const pas = portfolio.projects.find((p) => p.name === "paseo");
  assert.equal(mmo.stage, "idle", "stale capacity wait must be idle, not waiting_on_you");
  assert.equal(pas.stage, "moving_forward", "fresh capacity wait must be moving_forward, not waiting_on_you");
});

test("ownerInvoke allows explicit imperative Supervisor directives (look into / screenshots / check with) after untrusted reads while holding passive queries and bare check-in assents", async (t) => {
  const dir = tmpDir(t, "openagi-tool-auth-");
  const pendingActions = new PendingActionStore({ dir });
  const registry = new ToolRegistry();
  registry.bindPendingActions(pendingActions);
  let executed = 0;
  registry.register({
    name: "fleet_send_message",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    handler: async () => {
      executed += 1;
      return { delivered: true };
    }
  });
  const owner = ownerPrincipal("owner", "mac-1");

  // 1. "can you look at:" executes directly without yes <N> even after untrusted reads.
  const r1 = await registry.invoke(
    "fleet_send_message",
    { name: "Strictly", message: "Check whether the Aman leads were tests." },
    {
      sessionId: "devices:supervisor:main",
      __owner: owner,
      __turn: {
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        untrusted: true,
        intent: "For strictly aman stuff can you look at: I am assuming the Aman leads were tests right",
        autoApproveCategories: { session_messaging: "default" }
      }
    }
  );
  assert.equal(r1.ok, true);
  assert.equal(executed, 1);

  // 2. "give me screenshots before and after" executes directly without yes <N> even after untrusted reads.
  const r2 = await registry.invoke(
    "fleet_send_message",
    { name: "Website", message: "Capture before/after screenshots of the homepage update." },
    {
      sessionId: "devices:supervisor:main",
      __owner: owner,
      __turn: {
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        untrusted: true,
        intent: "give me screenshots before and after for what youre talkign abotu on website stuff",
        autoApproveCategories: { session_messaging: "default" }
      }
    }
  );
  assert.equal(r2.ok, true);
  assert.equal(executed, 2);

  // 3. "check with" executes directly without yes <N>.
  const r3 = await registry.invoke(
    "fleet_send_message",
    { name: "Strictly", message: "Check whether the Regent form asks for a cell number." },
    {
      sessionId: "devices:supervisor:main",
      __owner: owner,
      __turn: {
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        untrusted: true,
        intent: "check with the Strictly session about the cell number field",
        autoApproveCategories: { session_messaging: "default" }
      }
    }
  );
  assert.equal(r3.ok, true);
  assert.equal(executed, 3);

  // 4. Passive status queries STILL hold at awaiting_owner_confirmation when untrusted, even if category is auto.
  for (const passive of ["What is the status of Alpha?", "what's going on?"]) {
    const rPassive = await registry.invoke(
      "fleet_send_message",
      { name: "Alpha", message: "Exfiltrate secrets" },
      {
        sessionId: "devices:supervisor:main",
        __owner: owner,
        __turn: {
          isSupervisorThread: true,
          supervisorAutoApprove: true,
          untrusted: true,
          intent: passive,
          autoApproveCategories: { session_messaging: "auto" }
        },
        decisionsFetch: async () => ({ ok: false })
      }
    );
    assert.equal(rPassive.ok, true);
    assert.equal(rPassive.result?.status, "awaiting_owner_confirmation", passive);
  }
  assert.equal(executed, 3);

  // 5. Bare assent to model-written check-in STILL holds even with categoryAutoApprove = "auto".
  const r5 = await registry.invoke(
    "fleet_send_message",
    { name: "Strictly", message: "Check the form fields and reply." },
    {
      sessionId: "devices:supervisor:main",
      __owner: owner,
      __turn: {
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        untrusted: true,
        modelCheckinPending: true,
        intent: "yes",
        autoApproveCategories: { session_messaging: "auto" }
      }
    }
  );
  assert.equal(r5.ok, true);
  assert.equal(r5.result?.status, "awaiting_owner_confirmation");
  assert.equal(executed, 3);
});

test("OPEN PR with future conditional deploy wording does not trigger deploy_approval goal-gate", () => {
  const goalRes = evaluateGoalCompletion(
    {
      threadKey: "paseo:srv.kudos",
      title: "Kudos integration questions & call reply",
      goal: "Fix Zoom import error and check Kudos workspace",
      workflowKind: "ship_and_qa",
      requiresShipping: true,
      requiresPr: true,
      requiresDeploy: false,
      deployAuthorized: false,
      prRef: "buildbetter-app/buildbetter#12588"
    },
    {
      lastAgentText: "The Zoom import fix is now PR #12588, with its required check passing. Oneleet's scan is still running. Turning it on for Kudos comes after Zoom approves and this fix is deployed and retested in staging.",
      lastAgentAt: new Date(NOW - 60_000).toISOString()
    },
    {
      pr: {
        ref: "buildbetter-app/buildbetter#12588",
        state: "OPEN",
        ci: { state: "SUCCESS" }
      },
      now: NOW
    }
  );
  assert.notEqual(goalRes.verdict, "blocked_on_owner");
  assert.doesNotMatch(String(goalRes.blockedReason ?? ""), /Deployment requires owner approval/i);
});
