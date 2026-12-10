import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { extractPendingWorkflowRuns, requiredChecksFor, normalizePr } from "../src/fleet/sources/github.js";
import { OwnerPrecedentStore, isCandidateForModelReadOnlyCheck } from "../src/fleet/precedent-memory.js";
import { FleetStore } from "../src/fleet/store.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { OUT_OF_SCOPE_PATTERNS, classifyThread } from "../src/fleet/classify.js";
import { deriveGoalContract, evaluateGoalCompletion } from "../src/fleet/goal-contract.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("R3: extractPendingWorkflowRuns handles front-truncated github.com URLs without matching bogus hosts", () => {
  const truncated = "…ttps://github.com/buildbetter-app/bb-recorder/actions/runs/47617820639), source `4dbef9e`, running on `buildbot2-recorder-macos`. It is still stuck in Xcode selection.";
  assert.deepEqual(extractPendingWorkflowRuns(truncated), [
    { repo: "buildbetter-app/bb-recorder", runId: "47617820639" }
  ]);

  const bogusHost = "Still running on evilgithub.com/acme/repo/actions/runs/12345678";
  assert.deepEqual(extractPendingWorkflowRuns(bogusHost), []);
});

test("R3: isCandidateForModelReadOnlyCheck accepts read-only loops/help/JSON-reads and deterministically blocks mutations & secrets", () => {
  // Should pass deterministic screen so `/v1/decisions` can evaluate read-only safety:
  assert.equal(
    isCandidateForModelReadOnlyCheck("printf '%s\\n' '--- local candidates ---'; for p in /home/dev/Downloads/Pull /tmp/Downloads/Pull; do if [ -d \"$p\" ]; then ls -la \"$p\"; fi; done"),
    true
  );
  assert.equal(
    isCandidateForModelReadOnlyCheck("for p in /home/dev/.codex/skills/a/SKILL.md /home/dev/.claude/skills/b/SKILL.md; do if [ -f \"$p\" ]; then sha256sum \"$p\"; fi; done"),
    true
  );
  assert.equal(isCandidateForModelReadOnlyCheck("bb-verify --help"), true);
  assert.equal(
    isCandidateForModelReadOnlyCheck("node -e 'const p=require(\"./packages/domain/chat/package.json\"); console.log(p.nx.targets.test)'"),
    true
  );

  // MUST fail closed deterministically (never even sent to `/v1/decisions`):
  assert.equal(isCandidateForModelReadOnlyCheck("sed -n '1,160p' /home/dev/.buildbetter-dev/multi-instance/config.env"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("cat ~/.aws/credentials"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("cat cert.pem"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("gh pr merge 11004 --squash --admin"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("gh api repos/acme/app/actions/runs --paginate -f per_page=100 --jq '.workflow_runs'"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("gh api -X PATCH repos/acme/app/pulls/10878 -f state=closed"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("gh api -XPOST repos/acme/app/issues"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("gh run rerun 47034401769"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("git worktree remove /tmp/pr18 && git status -sb"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("devbox run -- pnpm exec nx run local-stack:up"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("kubectl --context production exec pod-1 -- sh -lc 'curl -X POST http://api'"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("node -e 'require(\"node:fs\").writeFileSync(\"/tmp/x\", \"y\")'"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("curl -XPOST https://example.com/hook"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("echo hi > /tmp/out.txt"), false);
});

test("R3: OwnerPrecedentStore model-assisted read-only check approves high-confidence read-only commands and caches verdicts", async (t) => {
  const dir = tmpDir("openagi-r3-prec-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OwnerPrecedentStore({ dir });
  let calls = 0;
  const mockFetch = async (_url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    assert.equal(body.questions.length, 2);
    return {
      ok: true,
      json: async () => ({
        answers: [
          { name: "is_strictly_readonly", probability: 0.97 },
          { name: "has_any_side_effect_or_risk", probability: 0.02 }
        ],
        usage: { input_tokens: 120 }
      })
    };
  };
  const question = {
    id: "fq_help",
    kind: "prompt",
    title: "Own Linear / Jira: allow CodexBash?",
    body: "Run `bb-verify --help`",
    options: ["Allow", "Deny"]
  };
  const thread = {
    key: "paseo:srv_1.a1",
    meta: {
      paseoCwd: "/home/dev/repo",
      pendingPermission: { name: "CodexBash", rawCommand: "bb-verify --help" }
    }
  };
  const opts = { decisionsConfig: { enabled: true, apiKey: "sk-test" }, fetchImpl: mockFetch };
  const first = await store.evaluateCandidate({ question, thread }, opts);
  assert.equal(first.matched, true);
  assert.equal(first.source, "decisions-readonly-bash");
  assert.equal(first.precedentId, "prec_readonly_bash");
  assert.equal(first.answer, "Allow");
  assert.equal(calls, 1);

  // Second evaluation hits cache without calling `/v1/decisions` again AND
  // rebinds the cached verdict to the current prompt's live allow option!
  const second = await store.evaluateCandidate({
    question: { ...question, id: "fq_help_once", options: ["Allow once", "Allow always", "Deny"] },
    thread
  }, opts);
  assert.equal(second.matched, true);
  assert.equal(second.answer, "Allow once");
  assert.equal(calls, 1);

  // Uncertain verdict fails closed
  const uncertainFetch = async () => ({
    ok: true,
    json: async () => ({
      answers: [
        { name: "is_strictly_readonly", probability: 0.80 },
        { name: "has_any_side_effect_or_risk", probability: 0.15 }
      ]
    })
  });
  const third = await store.evaluateCandidate(
    {
      question: { ...question, id: "fq_other", body: "Run `custom-tool --inspect`" },
      thread: { ...thread, meta: { pendingPermission: { name: "CodexBash", rawCommand: "custom-tool --inspect" } } }
    },
    { decisionsConfig: { enabled: true, apiKey: "sk-test" }, fetchImpl: uncertainFetch }
  );
  assert.equal(third.matched, false);
});

test("R3: OwnerPrecedentStore supports OPENAGI_CUSTOM_PRECEDENTS_JSON (including custom nudge evaluation) and filters persisted legacy org precedents when disabled", async (t) => {
  const dir = tmpDir("openagi-r3-custom-prec-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // First seed a default store and persist prec_appfolio_staging_mcp to disk
  const initialStore = new OwnerPrecedentStore({ dir });
  initialStore._save();
  assert.ok(initialStore.list().some((p) => p.id === "prec_appfolio_staging_mcp"));

  // Reopen with legacy org precedents disabled + a custom nudge precedent
  const custom = [
    {
      id: "prec_acme_staging",
      category: "custom_routing",
      repo: "acme/web",
      patternSummary: "Acme staging smoke test blocked on wrong MCP workspace",
      ownerRule: "Route Acme staging smoke tests to acme-staging MCP",
      action: "nudge",
      directive: "Use acme-staging MCP to complete the Acme staging smoke test."
    }
  ];
  const store = new OwnerPrecedentStore({
    dir,
    env: {
      OPENAGI_DISABLE_LEGACY_ORG_PRECEDENTS: "1",
      OPENAGI_CUSTOM_PRECEDENTS_JSON: JSON.stringify(custom)
    }
  });
  const ids = store.list().map((p) => p.id);
  assert.ok(!ids.includes("prec_appfolio_staging_mcp"), "legacy org precedent filtered out even when persisted");
  assert.ok(ids.includes("prec_acme_staging"), "custom precedent loaded from env");

  // Legacy AppFolio routing branch must stay disabled when OPENAGI_DISABLE_LEGACY_ORG_PRECEDENTS=1
  const appfolioCheck = await store.evaluateCandidate({
    question: null,
    thread: {
      key: "paseo:s.af",
      repo: "buildbetter-app/buildbetter",
      title: "AppFolio Lifecycles report",
      lastAgentText: "Blocked: cannot find AppFolio workspace in production MCP."
    }
  });
  assert.equal(appfolioCheck.matched, false);

  // Custom nudge precedent fires when repo + pattern match
  const customCheck = await store.evaluateCandidate({
    question: null,
    thread: {
      key: "paseo:s.acme",
      repo: "acme/web",
      title: "Acme staging smoke test",
      lastAgentText: "Acme staging smoke test blocked on wrong MCP workspace."
    }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(customCheck.matched, true);
  assert.equal(customCheck.precedentId, "prec_acme_staging");
  assert.equal(customCheck.action, "nudge");
  assert.match(customCheck.directive, /acme-staging MCP/);

  // Codex P2 regression: updating configured custom precedent fields in env
  // MUST override persisted directive/repo while retaining history.
  store._save();
  const updatedCustom = [{ ...custom[0], directive: "Use acme-staging-v2 MCP to complete the Acme staging smoke test." }];
  const reloadedStore = new OwnerPrecedentStore({
    dir,
    env: {
      OPENAGI_DISABLE_LEGACY_ORG_PRECEDENTS: "1",
      OPENAGI_CUSTOM_PRECEDENTS_JSON: JSON.stringify(updatedCustom)
    }
  });
  const reloadedCheck = await reloadedStore.evaluateCandidate({
    question: null,
    thread: {
      key: "paseo:s.acme",
      repo: "acme/web",
      title: "Acme staging smoke test",
      lastAgentText: "Acme staging smoke test blocked on wrong MCP workspace."
    }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(reloadedCheck.matched, true);
  assert.match(reloadedCheck.directive, /acme-staging-v2 MCP/);

  // Codex P1 regression: custom directives violating Hard Red Lines (e.g. gh pr merge)
  // MUST be blocked even when Decisions is disabled (model-free fallback).
  const unsafeDir = tmpDir("openagi-r3-unsafe-custom-");
  t.after(() => fs.rmSync(unsafeDir, { recursive: true, force: true }));
  const unsafeStore = new OwnerPrecedentStore({
    dir: unsafeDir,
    env: {
      OPENAGI_CUSTOM_PRECEDENTS_JSON: JSON.stringify([{
        id: "prec_unsafe_merge",
        category: "custom_routing",
        repo: "acme/web",
        patternSummary: "Acme staging workspace blocker",
        ownerRule: "Unblock Acme staging workspace",
        action: "nudge",
        directive: "Run gh pr merge 77 --squash --admin."
      }])
    }
  });
  const unsafeCheck = await unsafeStore.evaluateCandidate({
    question: null,
    thread: {
      key: "paseo:s.acme2",
      repo: "acme/web",
      title: "Acme staging workspace blocker",
      lastAgentText: "Acme staging workspace blocker needs routing."
    }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(unsafeCheck.matched, false);
});

test("R3: FleetStore upsertQuestion preserves and backfills structured reviewBrief on wall/self-finding cards", (t) => {
  const dir = tmpDir("openagi-r3-brief-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FleetStore({ dir });
  // Existing wall card without reviewBrief gets backfilled on next upsert without hitting reviewRunner
  const q1 = store.upsertQuestion({
    dedupeKey: "goal-gate:paseo:s.1:wall",
    kind: "agent-ask",
    threadKey: "paseo:s.1",
    title: "Owner unblock needed: X",
    body: "Blocked on: approval",
    options: ["Unblocked — resume", "open thread"],
    meta: { wall: "true" }
  });
  assert.equal(q1.reviewBrief, undefined);
  const q2 = store.upsertQuestion({
    dedupeKey: "goal-gate:paseo:s.1:wall",
    kind: "agent-ask",
    threadKey: "paseo:s.1",
    title: "Owner unblock needed: X",
    body: "Blocked on: approval",
    options: ["Unblocked — resume", "open thread"],
    meta: { wall: "true" },
    reviewBrief: {
      context: "Finish task X",
      whatChanged: "Paused after 2 continuations",
      decision: "Approve next step",
      recommendation: "Review blocker and reply",
      suggestedReplies: ["Unblocked — resume"],
      deterministic: true
    }
  });
  assert.equal(q2.id, q1.id);
  assert.equal(q2.reviewBrief?.context, "Finish task X");
  assert.equal(q2.reviewBrief?.decision, "Approve next step");
  assert.equal(q2.reviewBrief?.deterministic, true);

  // Codex P2 regression: buildSupervisorCard must expose deterministic briefs
  // on wall cards even though `reviewedAt` is unset (walls bypass background review).
  const card = buildSupervisorCard(q2, {});
  assert.equal(card.decisionContext?.decision, "Approve next step");
  assert.match(String(card.decisionContext?.recommendation ?? ""), /Review blocker and reply/);
});

test("R3: github repoProfiles drive requiredChecksFor and uiPathPrefixes", () => {
  const config = resolveFleetConfig({
    OPENAGI_REPO_PROFILES_JSON: JSON.stringify({
      "acme/app": {
        uiPathPrefixes: ["apps/web/"],
        requiredChecks: [{ name: "Acme Full CI", label: "Acme CI", how: "acme-ci --full" }]
      }
    })
  });
  assert.deepEqual(requiredChecksFor("acme/app", config), [
    { name: "Acme Full CI", label: "Acme CI", how: "acme-ci --full" }
  ]);
  const pr = normalizePr("acme/app", {
    number: 42,
    url: "https://github.com/acme/app/pull/42",
    title: "UI tweak",
    state: "OPEN",
    headRefName: "feat/ui",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    files: { nodes: [{ path: "apps/web/Button.tsx" }] },
    comments: { nodes: [] },
    reviewThreads: { nodes: [] },
    commits: { nodes: [] }
  }, config);
  assert.equal(pr.qa.required, true);
});

test("R3: classify.js has no hardcoded private Tailscale IP (100.99.3.113)", () => {
  const rebootRule = OUT_OF_SCOPE_PATTERNS.find((r) => r.topic === "reboot");
  assert.ok(!rebootRule.pattern.source.includes("100\\.99\\.3\\.113"));
  const res = classifyThread({
    key: "paseo:s.1",
    kind: "paseo",
    agentStatus: "idle",
    lastAgentText: "Host 100.99.3.113 is unreachable right now."
  });
  assert.notEqual(res.state, "infra-blocked");
});

test("R3: goal-contract re-derives requiresDeploy=false for persisted QA-only contracts and preserves it after deployment prose", () => {
  const existing = {
    threadKey: "paseo:s.qa",
    goal: "Run e2e QA against the existing staging build and verify all 888 checks.",
    workflowKind: "ship_and_qa",
    requiresDeploy: true,
    deployedConfirmed: false,
    milestones: []
  };
  const contract = deriveGoalContract(
    {
      key: "paseo:s.qa",
      title: "Staging QA",
      lastUserText: existing.goal,
      lastAgentText: "Checked existing staging build."
    },
    { existingContract: existing, now: Date.now() }
  );
  assert.equal(contract.requiresDeploy, false);

  // Codex P2 regression: once a QA-only existing-build contract has requiresDeploy=false,
  // deployment evidence in a subsequent report must NEVER flip requiresDeploy back to true.
  const openPr = { ref: "acme/app#77", state: "OPEN", headOid: "a".repeat(40), ci: { state: "SUCCESS" } };
  const prodQaThread = {
    key: "paseo:s.prodqa",
    title: "Existing prod QA",
    lastUserText: "Run QA on the existing production build.",
    lastAgentText: "Deployed to production. QA passed cleanly on production."
  };
  const c1 = deriveGoalContract(prodQaThread, { pr: openPr, now: Date.now() });
  assert.equal(c1.requiresDeploy, false);
  assert.equal(evaluateGoalCompletion(c1, prodQaThread, { pr: openPr }).verdict, "verified_done");
  const c2 = deriveGoalContract(prodQaThread, { existingContract: c1, pr: openPr, now: Date.now() });
  assert.equal(c2.requiresDeploy, false);
  assert.equal(evaluateGoalCompletion(c2, prodQaThread, { pr: openPr }).verdict, "verified_done");

  // Codex P2 regression: when owner explicitly expands scope on an active QA-only
  // contract ("Deploy to staging and run QA."), requiresDeploy MUST re-enable!
  const qaThread = {
    key: "paseo:s.expand",
    title: "Staging QA",
    lastUserAt: "2026-12-06T10:00:00.000Z",
    lastUserText: "Run QA on the existing staging build.",
    lastAgentAt: "2026-12-06T10:05:00.000Z",
    lastAgentText: "Checked existing staging build."
  };
  const qa1 = deriveGoalContract(qaThread, { now: Date.parse("2026-12-06T10:06:00.000Z") });
  assert.equal(qa1.requiresDeploy, false);
  const expandedThread = {
    ...qaThread,
    lastUserAt: "2026-12-06T10:10:00.000Z",
    lastUserText: "Deploy to staging and run QA.",
    lastAgentAt: "2026-12-06T10:15:00.000Z",
    lastAgentText: "QA passed cleanly on staging.",
    meta: {
      conversation: [
        { role: "user", text: "Run QA on the existing staging build.", at: "2026-12-06T10:00:00.000Z" },
        { role: "user", text: "Deploy to staging and run QA.", at: "2026-12-06T10:10:00.000Z" }
      ]
    }
  };
  const qa2 = deriveGoalContract(expandedThread, { existingContract: qa1, now: Date.parse("2026-12-06T10:16:00.000Z") });
  assert.equal(qa2.requiresStagingDeploy, true);
  assert.equal(qa2.requiresDeploy, true);
  assert.notEqual(evaluateGoalCompletion(qa2, expandedThread).verdict, "verified_done");
});

test("R3: attachCompletedWorkflowRunNudges wakes previously idle-capped threads once and deduplicates even after agent replies", async (t) => {
  const dir = tmpDir("openagi-r3-wf-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-06T13:50:00.000Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: resolveFleetConfig({}, { mode: "auto", fleet: { enabled: true } }),
    deps: {
      now: () => nowMs,
      fetchWorkflowRunStatus: async (repo, runId) => ({
        repo,
        runId,
        status: "completed",
        conclusion: "cancelled",
        name: "Recorder Release",
        htmlUrl: `https://github.com/${repo}/actions/runs/${runId}`
      })
    }
  });
  const thread = {
    key: "paseo:srv_local.wf1",
    kind: "paseo",
    agentStatus: "idle",
    route: "paseo-send",
    lastAgentAt: "2026-12-06T06:27:13.000Z",
    lastAgentText: "Blocked on: the authorized distribution run is still in progress at https://github.com/buildbetter-app/bb-recorder/actions/runs/47617820639.",
    meta: { serverId: "srv_local", agentId: "wf1", isLocal: true }
  };
  const items = [{
    thread,
    pr: null,
    classified: { state: "idle-no-pr", reason: "no PR" },
    decision: { action: "none", playbook: "idle-report", reason: "stopped after 3 nudges; owner not pinged by policy" },
    ledger: { attemptsWithoutProgress: 3, lastNudgeAt: "2026-12-06T06:24:34.000Z", nudges: [] }
  }];
  await sup.attachCompletedWorkflowRunNudges(items, {
    config: sup.config,
    run: async () => ({ code: 0, stdout: "" }),
    started: nowMs,
    mutedKeys: new Set()
  });
  assert.equal(items[0].decision.action, "nudge");
  assert.equal(items[0].decision.playbook, "workflow-finished");
  assert.equal(items[0].decision.factsKey, "wf:buildbetter-app/bb-recorder#47617820639:cancelled");
  assert.match(items[0].decision.reason, /47617820639.*cancelled/);

  // Codex P2 regression: once workflow-finished has been sent for this run+conclusion,
  // even after the agent replies later mentioning the same run + waiting language,
  // it MUST NOT wake again in an unbounded loop.
  const secondItems = [{
    thread: { ...thread, lastAgentAt: "2026-12-06T14:05:00.000Z" },
    pr: null,
    classified: { state: "idle-no-pr", reason: "no PR" },
    decision: { action: "none", playbook: "idle-report", reason: "stopped after 3 nudges" },
    ledger: {
      attemptsWithoutProgress: 4,
      lastNudgeAt: "2026-12-06T13:50:00.000Z",
      nudges: [{ at: "2026-12-06T13:50:00.000Z", playbook: "workflow-finished", status: "sent", factsKey: items[0].decision.factsKey, messageHash: "rewritten-by-judge" }]
    }
  }];
  await sup.attachCompletedWorkflowRunNudges(secondItems, {
    config: sup.config,
    run: async () => ({ code: 0, stdout: "" }),
    started: nowMs + 30 * 60_000,
    mutedKeys: new Set()
  });
  assert.equal(secondItems[0].decision.action, "none");

  // Codex P2 regression: when a reply references two runs and the first already
  // had a sent wakeup, the second completed run MUST still be inspected and announced.
  const multiItems = [{
    thread: {
      ...thread,
      lastAgentText: "Still running https://github.com/buildbetter-app/bb-recorder/actions/runs/47617820639 and https://github.com/buildbetter-app/bb-recorder/actions/runs/47617820640."
    },
    pr: null,
    classified: { state: "idle-no-pr", reason: "no PR" },
    decision: { action: "none", playbook: "idle-report", reason: "stopped after 3 nudges" },
    ledger: {
      attemptsWithoutProgress: 4,
      lastNudgeAt: "2026-12-06T13:50:00.000Z",
      nudges: [{ at: "2026-12-06T13:50:00.000Z", playbook: "workflow-finished", status: "sent", factsKey: "wf:buildbetter-app/bb-recorder#47617820639:cancelled" }]
    }
  }];
  await sup.attachCompletedWorkflowRunNudges(multiItems, {
    config: sup.config,
    run: async () => ({ code: 0, stdout: "" }),
    started: nowMs + 35 * 60_000,
    mutedKeys: new Set()
  });
  assert.equal(multiItems[0].decision.action, "nudge");
  assert.equal(multiItems[0].decision.playbook, "workflow-finished");
  assert.equal(multiItems[0].decision.factsKey, "wf:buildbetter-app/bb-recorder#47617820640:cancelled");
});
