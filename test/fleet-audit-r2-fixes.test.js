import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { createDecisionsKeepAliveGate } from "../src/fleet/decisions-gate.js";
import { isSafeReadOnlyCommand } from "../src/fleet/precedent-memory.js";
import { GoalContractStore, evaluateGoalCompletion } from "../src/fleet/goal-contract.js";
import { extractPendingWorkflowRuns, fetchWorkflowRunStatus } from "../src/fleet/sources/github.js";
import { GithubThrottle } from "../src/fleet/github-throttle.js";
import { inferSessionTheme } from "../src/fleet/themes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("decisionsGate caches status-check messages across incrementing elapsed minutes", async () => {
  let calls = 0;
  const gate = createDecisionsKeepAliveGate({
    config: { decisions: { enabled: true, apiKey: "sk-test-key", url: "https://api.openai.com/v1/decisions" } },
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: "gpt-6-luna",
          answers: [
            { type: "predicate", name: "c0_keep_alive", probability: 0.01 },
            { type: "predicate", name: "c0_needs_owner", probability: 0.02 }
          ],
          usage: { input_tokens: 100, output_tokens: 0 }
        })
      };
    }
  });
  const thread = {
    key: "paseo:srv_local.t-wait",
    title: "Waiting thread",
    lastActivityAt: "2026-12-06T08:00:00.000Z",
    lastAgentAt: "2026-12-06T08:00:00.000Z",
    lastUserAt: "2026-12-06T07:50:00.000Z",
    lastAgentText: "Waiting on external runner."
  };
  const now1 = Date.parse("2026-12-06T10:00:00.000Z");
  await gate.evaluateBatch([{
    thread,
    pr: null,
    classified: { state: "waiting-ci" },
    decision: { playbook: "status-check", message: "No update from you in 120m while you wait on CI. Check it now." }
  }], { started: now1 });
  // One minute later, `{quiet}` increments to 121m — MUST hit the 6h cache with 0 extra HTTP calls!
  const v2 = await gate.evaluateBatch([{
    thread,
    pr: null,
    classified: { state: "waiting-ci" },
    decision: { playbook: "status-check", message: "No update from you in 121m while you wait on CI. Check it now." }
  }], { started: now1 + 60_000 });
  assert.equal(calls, 1);
  assert.equal(v2.get(thread.key)?.cached, true);
  assert.equal(v2.get(thread.key)?.action, "wait");
});

test("isSafeReadOnlyCommand allows git branch listing flags (--format/--all/--sort) while rejecting mutations", () => {
  assert.equal(
    isSafeReadOnlyCommand("git branch -a --format='%(refname:short)' | rg -i 'bob|model|picker' | head -100"),
    true
  );
  assert.equal(isSafeReadOnlyCommand("git branch --all --sort=-committerdate --merged"), true);
  assert.equal(isSafeReadOnlyCommand("git branch --color=always -a"), true);
  // Bare `--color always` creates branch `always` in git — MUST be rejected!
  assert.equal(isSafeReadOnlyCommand("git branch --color always"), false);
  assert.equal(isSafeReadOnlyCommand("git branch --contains main"), false);
  assert.equal(isSafeReadOnlyCommand("git branch -D feature/old"), false);
  assert.equal(isSafeReadOnlyCommand("git branch -m old new"), false);
  assert.equal(isSafeReadOnlyCommand("git branch new-branch-name"), false);
  assert.equal(isSafeReadOnlyCommand("git branch --set-upstream-to=origin/main"), false);
});

test("goal-contract ignores negated deployment prose and already-merged nothing-left sentences", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-gc-r2-"));
  try {
    const store = new GoalContractStore({ dir });
    const thread = {
      key: "paseo:srv_local.t-qa",
      title: "Staging QA — continue all 888 issues",
      lastUserText: "Reconcile and finish all 888 staging QA findings on PR #11240.",
      lastAgentText: "GitHub remains blocked because verification-certificate has no certificate for this head. No merge or deployment occurred. Blocked on: Run one queued bb-verify --full --pr.",
      lastAgentAt: "2026-12-06T08:00:00.000Z"
    };
    const contract = store.syncThread(thread, { pr: { ref: "org/repo#11240", state: "OPEN", ci: { state: "PENDING", failing: [], pending: ["verification-certificate"] } } });
    // Negated "No merge or deployment occurred" must NOT stamp deploy approval flag!
    for (const ms of contract.milestones ?? []) {
      assert.notEqual(ms.approvalFlags?.deploy, true, `unexpected deploy flag on milestone: ${ms.detail}`);
    }
    const verdict = evaluateGoalCompletion(contract, thread, { pr: { ref: "org/repo#11240", state: "OPEN", ci: { state: "PENDING", failing: [], pending: ["verification-certificate"] } } });
    assert.notEqual(verdict.blockedReason, "Next step (remaining_milestones) requires owner approval: Deployment requires owner approval.");

    // Already-merged "nothing is left for me to do" must NOT become an open prose milestone!
    const tDone = {
      key: "paseo:srv_local.t-done",
      title: "AppFolio review",
      lastUserText: "Fix Section 03 alignment on PR #10868.",
      lastAgentText: "#10868 is already merged, so nothing is left for me to do.",
      lastAgentAt: "2026-12-06T08:00:00.000Z"
    };
    const doneContract = store.syncThread(tDone, { pr: { ref: "org/repo#10868", state: "MERGED", ci: { state: "SUCCESS", failing: [], pending: [] } } });
    const openMs = (doneContract.milestones ?? []).filter((m) => m.status === "open");
    assert.equal(openMs.length, 0);

    // An affirmative pending deploy sentence followed by a factual denial
    // ("No merge or deployment occurred.") MUST preserve the pending deploy gate
    // when deployment has NOT been authorized by the owner!
    const tPendingDeploy = {
      key: "paseo:srv_local.t-pending-deploy",
      title: "Release staging build",
      lastUserText: "Finish PR #11250 and run tests.",
      lastAgentText: "- **Followup:** pending. Deploy to staging. No merge or deployment occurred.",
      lastAgentAt: "2026-12-06T08:00:00.000Z"
    };
    const pendingContract = store.syncThread(tPendingDeploy, { pr: { ref: "org/repo#11250", state: "MERGED", ci: { state: "SUCCESS", failing: [], pending: [] } } });
    assert.equal(pendingContract.milestones.some((m) => m.approvalFlags?.deploy === true), true);
    const pendingVerdict = evaluateGoalCompletion(pendingContract, tPendingDeploy, { pr: { ref: "org/repo#11250", state: "MERGED", ci: { state: "SUCCESS", failing: [], pending: [] } } });
    assert.equal(pendingVerdict.verdict, "blocked_on_owner");

    // Clause-scoped negation: "No blockers remain; deploy to staging." MUST keep
    // the pending deployment gate intact!
    const tClauseDeploy = {
      key: "paseo:srv_local.t-clause-deploy",
      title: "Release staging clause test",
      lastUserText: "Finish PR #11251 and run tests.",
      lastAgentText: "- **Followup:** pending. No blockers remain; deploy to staging.",
      lastAgentAt: "2026-12-06T08:00:00.000Z"
    };
    const clauseContract = store.syncThread(tClauseDeploy, { pr: { ref: "org/repo#11251", state: "MERGED", ci: { state: "SUCCESS", failing: [], pending: [] } } });
    assert.equal(clauseContract.milestones.some((m) => m.approvalFlags?.deploy === true), true);
    const clauseVerdict = evaluateGoalCompletion(clauseContract, tClauseDeploy, { pr: { ref: "org/repo#11251", state: "MERGED", ci: { state: "SUCCESS", failing: [], pending: [] } } });
    assert.equal(clauseVerdict.verdict, "blocked_on_owner");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPendingWorkflowRuns and supervisor wake idle session via decisionsGate when GH Actions run completes", async () => {
  const waitingText = "Blocked on: the authorized distribution run is still in progress at [GitHub Actions run 47617820639](https://github.com/org/bb-recorder/actions/runs/47617820639), running on macos.";
  assert.deepEqual(extractPendingWorkflowRuns(waitingText), [{ repo: "org/bb-recorder", runId: "47617820639" }]);
  assert.deepEqual(extractPendingWorkflowRuns("Run https://github.com/org/bb-recorder/actions/runs/47617820639 passed yesterday."), []);

  const parsedRun = await fetchWorkflowRunStatus("org/bb-recorder", "47617820639", {}, {
    run: async () => ({
      code: 0,
      stdout: JSON.stringify({ status: "completed", conclusion: "cancelled", name: "Native iOS App Store Connect", updated_at: "2026-12-06T07:55:36Z", head_sha: "4dbef9e", html_url: "https://github.com/org/bb-recorder/actions/runs/47617820639" })
    })
  });
  assert.equal(parsedRun?.status, "completed");
  assert.equal(parsedRun?.conclusion, "cancelled");

  // Throttle passed as 5th argument to throttledGh must honor active cooldown.
  let runCallsWhileThrottled = 0;
  const heldThrottle = new GithubThrottle({ now: () => Date.parse("2026-12-06T11:00:00.000Z") });
  heldThrottle.enter("secondary", { retryAfterSec: 120 });
  const throttledRes = await fetchWorkflowRunStatus("org/bb-recorder", "47617820639", {}, {
    throttle: heldThrottle,
    run: async () => { runCallsWhileThrottled += 1; return { code: 0, stdout: "{}" }; }
  });
  assert.equal(throttledRes, null);
  assert.equal(runCallsWhileThrottled, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wf-r2-"));
  const nowMs = Date.parse("2026-12-06T11:00:00.000Z");
  try {
    const tRunWait = {
      key: "paseo:srv_local.t-wf",
      id: "t-wf",
      kind: "paseo",
      title: "BB Recorder iOS release",
      repo: "org/bb-recorder",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T07:00:00.000Z",
      lastAgentAt: "2026-12-06T07:00:00.000Z",
      lastAgentText: waitingText,
      // Post-merge release workflow: linked PR is ALREADY MERGED!
      prRefs: ["org/bb-recorder#423"],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true }
    };
    const tStopped = {
      key: "paseo:srv_local.t-stopped",
      id: "t-stopped",
      kind: "paseo",
      title: "Owner stopped workflow wait",
      repo: "org/bb-recorder",
      agentStatus: "aborted",
      lastActivityAt: "2026-12-06T07:00:00.000Z",
      lastAgentAt: "2026-12-06T07:00:00.000Z",
      lastUserAt: "2026-12-06T07:05:00.000Z",
      lastUserText: "[OpenAGI supervisor] keep going",
      lastAgentText: waitingText,
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true, interrupted: true }
    };
    const tCanary = {
      key: "paseo:srv_local.t-canary",
      id: "t-canary",
      kind: "paseo",
      title: "Opus routing canary (Mac)",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T10:50:00.000Z",
      lastAgentAt: "2026-12-06T10:50:00.000Z",
      lastAgentText: "CANARY_OK",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "claude", paseoHistoryKnown: true, paseoLocal: true, requiresAttention: true, attentionReason: "finished" }
    };
    const tEnospc = {
      key: "paseo:srv_local.t-enospc",
      id: "t-enospc",
      kind: "paseo",
      title: "Bob unified chat experience",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T10:50:00.000Z",
      lastAgentAt: "2026-12-06T10:50:00.000Z",
      lastAgentText: "Failure: build hit ENOSPC: no space left on device during package copies.",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true, requiresAttention: true, attentionReason: "finished" }
    };
    const tEnospcFixed = {
      key: "paseo:srv_local.t-enospc-fixed",
      id: "t-enospc-fixed",
      kind: "paseo",
      title: "ENOSPC recovery fix",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T10:50:00.000Z",
      lastAgentAt: "2026-12-06T10:50:00.000Z",
      lastAgentText: "Implemented the ENOSPC recovery fix. All tests passed and the task is complete.",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true, requiresAttention: true, attentionReason: "finished" }
    };
    const delivered = [];
    const gateSeen = [];
    const sup = new FleetSupervisor({
      dataDir: dir,
      skip: { storage: true, bb3: true, lb: true, localVerify: true, review: true },
      deps: {
        now: () => nowMs,
        listPaseoThreads: async () => [tRunWait, tStopped, tCanary, tEnospc, tEnospcFixed],
        fetchPrStates: async () => new Map([["org/bb-recorder#423", { ref: "org/bb-recorder#423", number: 423, state: "MERGED", isDraft: false, ci: { state: "SUCCESS", failing: [], pending: [] }, headOid: "abc1234" }]]),
        fetchPrStateLite: async () => new Map([["org/bb-recorder#423", { state: "MERGED" }]]),
        fetchWorkflowRunStatus: async () => parsedRun,
        executor: { deliver: async (p) => { delivered.push(p); return { status: "sent" }; } },
        decisionsGate: {
          enabled: true,
          async evaluateBatch(batch) {
            gateSeen.push(...batch.map((b) => ({ key: b.thread.key, playbook: b.decision.playbook })));
            return new Map(batch.map((b) => [
              b.thread.key,
              b.thread.key === tRunWait.key
                ? { action: "send", reason: "workflow run finished", cached: false }
                : { action: "wait", reason: "no nudge", cached: false }
            ]));
          }
        }
      },
      config: resolveFleetConfig({ OPENAGI_FLEET_MODE: "auto", OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_FLEET_HISTORY_MINER: "0" })
    });
    await sup.tick({ reason: "test" });
    // Workflow completion nudge flowed through decisionsGate (`workflow-finished`)
    // and delivered EVEN THOUGH linked PR #423 is already MERGED!
    assert.ok(gateSeen.some((g) => g.key === tRunWait.key && g.playbook === "workflow-finished"));
    assert.ok(delivered.some((d) => d.thread?.key === tRunWait.key && /47617820639.*cancelled/i.test(d.message)));
    // Deliberately stopped thread must NEVER be restarted by a workflow completion!
    assert.ok(!delivered.some((d) => d.thread?.key === tStopped.key));
    // Neither CANARY_OK nor unresolved ENOSPC failure generated a bogus `: finished` completed card,
    // while a genuinely finished session that fixed ENOSPC preserves its completion card!
    const openQs = sup.store.openQuestions();
    assert.ok(!openQs.some((q) => q.kind === "completed" && [tCanary.key, tEnospc.key].includes(q.threadKey)));
    assert.ok(openQs.some((q) => q.kind === "completed" && q.threadKey === tEnospcFixed.key));

    // Failed workflow lookups must be cached so 5 unavailable runs don't starve a 6th completed run on the next scan!
    const failedLookups = [];
    const supStarve = new FleetSupervisor({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wf-starve-")),
      deps: {
        now: () => nowMs,
        fetchWorkflowRunStatus: async (_repo, runId) => {
          failedLookups.push(runId);
          return runId === "999999" ? { repo: "org/repo", runId, status: "completed", conclusion: "success", htmlUrl: "https://github.com/org/repo/actions/runs/999999" } : null;
        }
      },
      config: resolveFleetConfig({ OPENAGI_FLEET_MODE: "auto", OPENAGI_FLEET_PASEO: "1" })
    });
    const makeItem = (i, runId) => ({
      thread: {
        key: `paseo:srv_local.w${i}`,
        id: `w${i}`,
        kind: "paseo",
        title: `Run ${i}`,
        agentStatus: "idle",
        lastActivityAt: "2026-12-06T07:00:00.000Z",
        lastAgentAt: "2026-12-06T07:00:00.000Z",
        lastAgentText: `Waiting on https://github.com/org/repo/actions/runs/${runId} which is still in progress.`,
        meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true }
      },
      classified: { state: "idle-no-pr" },
      pr: null,
      ledger: { nudges: [] },
      decision: { action: "none" }
    });
    const starveItems = [100001, 100002, 100003, 100004, 100005, 999999].map((id, i) => makeItem(i, String(id)));
    await supStarve.attachCompletedWorkflowRunNudges(starveItems, { config: supStarve.config, run: async () => ({ code: 1 }), started: nowMs, mutedKeys: new Set() });
    // Even after the 5m cache TTL expires, least-recently-checked ordering reaches the 6th candidate!
    await supStarve.attachCompletedWorkflowRunNudges(starveItems, { config: supStarve.config, run: async () => ({ code: 1 }), started: nowMs + 6 * 60_000, mutedKeys: new Set() });
    assert.ok(failedLookups.includes("999999"), "6th candidate reached on second scan even after TTL expiry");
    assert.equal(starveItems[5].decision.playbook, "workflow-finished");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveFleetConfig parses OPENAGI_REPO_PROFILES_JSON and OPENAGI_PROJECT_ALIASES", () => {
  const cfg = resolveFleetConfig({
    OPENAGI_REPO_PROFILES_JSON: JSON.stringify({
      requiredChecks: { "acme/web": [{ name: "E2E", label: "E2E", how: "npm run e2e" }] },
      uiPathPrefixes: { "acme/web": ["apps/web/"] }
    }),
    OPENAGI_PROJECT_ALIASES: "web-mono=Acme Web, api-svc=Acme API"
  });
  assert.deepEqual(cfg.requiredChecks?.["acme/web"], [{ name: "E2E", label: "E2E", how: "npm run e2e" }]);
  assert.deepEqual(cfg.uiPathPrefixes?.["acme/web"], ["apps/web/"]);
  assert.equal(cfg.projectAliases?.["web-mono"], "Acme Web");
  assert.equal(cfg.projectAliases?.["api-svc"], "Acme API");

  // Configured projectAliases flow through inferSessionTheme so `Acme Web/Release`
  // is accepted on workspace `web-mono` instead of discarded as cross-project.
  const theme = inferSessionTheme(
    { title: "Cut release", paseoLabels: ["Acme Web/Release"] },
    "web-mono",
    { projectAliases: cfg.projectAliases }
  );
  assert.equal(theme.name, "Release");
  assert.equal(theme.source, "paseo-label");
});
