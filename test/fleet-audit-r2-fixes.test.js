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
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true }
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
      requiresAttention: true,
      attentionReason: "finished",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "claude", paseoHistoryKnown: true, paseoLocal: true }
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
      requiresAttention: true,
      attentionReason: "finished",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true }
    };
    const delivered = [];
    const gateSeen = [];
    const sup = new FleetSupervisor({
      dataDir: dir,
      skip: { storage: true, bb3: true, lb: true, localVerify: true, review: true },
      deps: {
        now: () => nowMs,
        listPaseoThreads: async () => [tRunWait, tCanary, tEnospc],
        fetchPrStates: async () => new Map(),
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
    // Workflow completion nudge flowed through decisionsGate (`ci-finished`) and delivered!
    assert.ok(gateSeen.some((g) => g.key === tRunWait.key && g.playbook === "ci-finished"));
    assert.ok(delivered.some((d) => d.thread?.key === tRunWait.key && /47617820639.*cancelled/i.test(d.message)));
    // Neither CANARY_OK nor ENOSPC failure generated a bogus `: finished` completed card!
    const openQs = sup.store.openQuestions();
    assert.ok(!openQs.some((q) => q.kind === "completed" && [tCanary.key, tEnospc.key].includes(q.threadKey)));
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
});
