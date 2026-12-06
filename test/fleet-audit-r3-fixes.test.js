import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { extractPendingWorkflowRuns, requiredChecksFor, normalizePr } from "../src/fleet/sources/github.js";
import { OwnerPrecedentStore, isCandidateForModelReadOnlyCheck } from "../src/fleet/precedent-memory.js";
import { reviewQuestions } from "../src/fleet/review.js";
import { OUT_OF_SCOPE_PATTERNS, classifyThread } from "../src/fleet/classify.js";
import { deriveGoalContract } from "../src/fleet/goal-contract.js";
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

  // Second evaluation hits cache without calling `/v1/decisions` again
  const second = await store.evaluateCandidate({ question, thread }, opts);
  assert.equal(second.matched, true);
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

test("R3: OwnerPrecedentStore supports OPENAGI_CUSTOM_PRECEDENTS_JSON and OPENAGI_DISABLE_LEGACY_ORG_PRECEDENTS=1", (t) => {
  const dir = tmpDir("openagi-r3-custom-prec-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const custom = [
    {
      id: "prec_acme_staging",
      category: "custom_routing",
      repo: "acme/web",
      patternSummary: "Acme staging smoke test",
      ownerRule: "Use acme-staging MCP",
      action: "nudge",
      directive: "Use acme-staging MCP"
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
  assert.ok(!ids.includes("prec_appfolio_staging_mcp"), "legacy org precedent disabled for clean adopters");
  assert.ok(ids.includes("prec_acme_staging"), "custom precedent loaded from env");
});

test("R3: reviewQuestions enrichOnlyIds preserves wall/self-finding cards as keep and never consumes close cap", async () => {
  const wallQ = { id: "fq_wall", kind: "agent-ask", title: "Owner unblock needed: X", body: "Blocked", meta: { wall: "true" }, threadKey: "paseo:s.1" };
  const normalQs = [1, 2, 3].map((i) => ({
    id: `fq_norm_${i}`,
    kind: "agent-ask",
    title: `Old question ${i}`,
    body: "Stale",
    threadKey: `paseo:s.n${i}`
  }));
  const seenPrompts = [];
  const verdicts = await reviewQuestions({
    questions: [wallQ, ...normalQs],
    enrichOnlyIds: new Set(["fq_wall"]),
    runModel: async ({ prompt }) => {
      seenPrompts.push(prompt);
      return {
        reviews: [
          {
            id: "fq_wall",
            decision: "close",
            category: "stale",
            reason: "Model tried to close protected wall",
            briefContext: "Agent paused after 2 continuations",
            briefSummary: "Completed code changes; waiting on owner go-ahead.",
            briefDecision: "Approve continuing remaining steps?",
            recommendation: "Review progress and reply"
          },
          ...normalQs.map((q) => ({ id: q.id, decision: "close", category: "stale", reason: "Resolved" }))
        ]
      };
    }
  });
  assert.match(seenPrompts[0], /"enrichOnly":\s*true/);
  const wallVerdict = verdicts.find((v) => v.id === "fq_wall");
  assert.equal(wallVerdict.decision, "keep");
  assert.equal(wallVerdict.category, "live");
  assert.match(wallVerdict.brief.context, /Agent paused/);
  // All 3 normal closes must still fit inside capCloses (min cap = 3)
  assert.equal(verdicts.filter((v) => v.decision === "close").length, 3);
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

test("R3: goal-contract re-derives requiresDeploy=false for persisted QA-only existing-build contracts", () => {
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
});

test("R3: attachCompletedWorkflowRunNudges wakes previously idle-capped threads when a workflow run finishes", async (t) => {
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
  assert.match(items[0].decision.reason, /47617820639.*cancelled/);
});
