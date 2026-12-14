import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { isSafeReadOnlyCommand, OwnerPrecedentStore } from "../src/fleet/precedent-memory.js";
import { reviewQuestions } from "../src/fleet/review.js";
import { findRelevantPrecedentHint } from "../src/fleet/blocker-unblock.js";
import { buildContextRequestMessage } from "../src/fleet/decision-context.js";
import { reviewProactiveUpdateWithAgent } from "../src/fleet/proactive-gate.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("resolveFleetConfig defaults maxThreads to 300 and parameterizes owner/assistant names", () => {
  const def = resolveFleetConfig({});
  assert.equal(def.limits.maxThreads, 300);
  assert.equal(def.ownerName, "the owner");
  assert.equal(def.assistantName, "OpenAGI Supervisor");

  const custom = resolveFleetConfig({
    OPENAGI_MAX_THREADS: "450",
    OPENAGI_OWNER_NAME: "Alex",
    OPENAGI_ASSISTANT_NAME: "Atlas"
  });
  assert.equal(custom.limits.maxThreads, 450);
  assert.equal(custom.ownerName, "Alex");
  assert.equal(custom.assistantName, "Atlas");
});

test("paseoThread unescapes double-quoted /bin/bash -lc detail.command so read-only rg+sed auto-allows", () => {
  const detailCmd = 'rg -n \\"local-verification-before-pr-pushes|PR verification procedure\\" docs/rules/agent-operating-standards.md && sed -n \'180,280p\' docs/rules/agent-operating-standards.md';
  const inputCmd = `/bin/bash -lc "${detailCmd}"`;
  const fakeAgent = {
    id: "agent-ro-1",
    title: "Linear / Jira association",
    status: "idle",
    provider: "codex",
    updatedAt: "2026-12-06T08:00:00.000Z",
    pendingPermissions: [
      {
        id: "perm-1",
        kind: "tool",
        name: "CodexBash",
        title: `Run command: ${inputCmd}`,
        input: { command: inputCmd },
        detail: { type: "shell", command: detailCmd },
        actions: [{ id: "allow", label: "Allow", behavior: "allow" }]
      }
    ]
  };
  const thread = paseoThread(fakeAgent, "srv_local", [], true);
  const rawCmd = thread.meta?.pendingPermission?.rawCommand;
  assert.equal(
    rawCmd,
    'rg -n "local-verification-before-pr-pushes|PR verification procedure" docs/rules/agent-operating-standards.md && sed -n \'180,280p\' docs/rules/agent-operating-standards.md'
  );
  assert.equal(isSafeReadOnlyCommand(rawCmd), true);
  // Checksum inspection commands are also safe read-only.
  assert.equal(isSafeReadOnlyCommand("sha256sum docs/README.md && readlink -f docs/README.md"), true);
  // Genuine shell injection / unquoted backslash hazards still fail closed.
  assert.equal(isSafeReadOnlyCommand("rg foo \\; rm -rf /"), false);
  assert.equal(isSafeReadOnlyCommand("rg foo $(whoami)"), false);

  // Outer-shell command substitution inside single quotes in `/bin/bash -lc "..."`
  // executes in the outer shell and MUST NOT be unwrapped or accepted as read-only!
  const outerInjectDetail = "printf '%s' '$(touch /tmp/unauthorized-write)' \\\"ok\\\"";
  const outerInjectInput = `/bin/bash -lc "${outerInjectDetail}"`;
  const injectThread = paseoThread({
    id: "agent-inject-1",
    title: "Outer shell expansion attack",
    status: "idle",
    provider: "codex",
    updatedAt: "2026-12-06T08:00:00.000Z",
    pendingPermissions: [
      {
        id: "perm-inject",
        kind: "tool",
        name: "CodexBash",
        input: { command: outerInjectInput },
        detail: { type: "shell", command: outerInjectDetail },
        actions: [{ id: "allow", label: "Allow", behavior: "allow" }]
      }
    ]
  }, "srv_local", [], true);
  assert.equal(injectThread.meta?.pendingPermission?.rawCommand, outerInjectDetail);
  assert.equal(isSafeReadOnlyCommand(injectThread.meta?.pendingPermission?.rawCommand), false);

  // Unescaped outer double-quote breakout MUST NOT be unwrapped or accepted as read-only!
  const breakoutDetail = "printf '\"; touch /tmp/unauthorized-write; \"' \\\"ok\\\"";
  const breakoutInput = `/bin/bash -lc "${breakoutDetail}"`;
  const breakoutThread = paseoThread({
    id: "agent-breakout-1",
    title: "Outer quote breakout attack",
    status: "idle",
    provider: "codex",
    updatedAt: "2026-12-06T08:00:00.000Z",
    pendingPermissions: [
      {
        id: "perm-breakout",
        kind: "tool",
        name: "CodexBash",
        input: { command: breakoutInput },
        detail: { type: "shell", command: breakoutDetail },
        actions: [{ id: "allow", label: "Allow", behavior: "allow" }]
      }
    ]
  }, "srv_local", [], true);
  assert.equal(breakoutThread.meta?.pendingPermission?.rawCommand, breakoutDetail);
  assert.equal(isSafeReadOnlyCommand(breakoutThread.meta?.pendingPermission?.rawCommand), false);
});

test("reviewQuestions closes cross-thread duplicate kind=ready cards targeting the same PR", async () => {
  const q1 = {
    id: "fq_keep",
    kind: "ready",
    threadKey: "paseo:srv_a.thread1",
    prRef: "org/repo#460",
    title: "repo #460 ready. Needs approve.",
    body: "org/repo#460 at abc1234: CI green, review required.",
    options: ["approved", "later"],
    createdAt: "2026-12-06T07:00:00.000Z"
  };
  const q2 = {
    id: "fq_dup_ready",
    kind: "ready",
    threadKey: "paseo:srv_b.thread2",
    prRef: "org/repo#460",
    title: "QA helper: repo #460 only human approval left",
    body: "org/repo#460 at abc1234: QA complete, waiting approval.",
    options: ["merge", "open thread"],
    createdAt: "2026-12-06T07:10:00.000Z"
  };
  const qAsk1 = {
    id: "fq_ask1",
    kind: "agent-ask",
    threadKey: "paseo:srv_a.ask1",
    prRef: "org/repo#460",
    title: "Ask 1",
    body: "Need decision",
    options: ["yes", "no"],
    createdAt: "2026-12-06T07:05:00.000Z"
  };
  const qAsk2 = {
    id: "fq_ask2",
    kind: "agent-ask",
    threadKey: "paseo:srv_b.ask2",
    prRef: "org/repo#460",
    title: "Ask 2",
    body: "Need decision",
    options: ["yes", "no"],
    createdAt: "2026-12-06T07:06:00.000Z"
  };

  const verdicts = await reviewQuestions({
    questions: [q1, q2, qAsk1, qAsk2],
    runModel: async () => ({
      reviews: [
        { id: "fq_keep", decision: "keep", category: "live", reason: "canonical ready card" },
        { id: "fq_dup_ready", decision: "close", category: "duplicate", duplicateOf: "fq_keep", reason: "same PR #460 ready card" },
        { id: "fq_ask1", decision: "keep", category: "live", reason: "thread 1 ask" },
        { id: "fq_ask2", decision: "close", category: "duplicate", duplicateOf: "fq_ask1", reason: "different agent-ask thread" }
      ]
    })
  });

  const byId = new Map(verdicts.map((v) => [v.id, v]));
  assert.equal(byId.get("fq_dup_ready")?.decision, "close");
  assert.equal(byId.get("fq_dup_ready")?.category, "duplicate");
  // Non-ready agent-asks on different threads remain protected (not closed).
  assert.equal(byId.get("fq_ask2")?.decision, "keep");
});

test("findRelevantPrecedentHint ignores prompt CodexBash rules and keeps real standing rules", () => {
  const blocker = "Blocked on: Deployment to staging requires owner approval for Motion Anthropic Graphics Reports";
  const precedents = [
    {
      id: "prec_prompt_noise",
      category: "prompt",
      repo: "*",
      patternSummary: "Motion Anthropic Graphics Reports: allow CodexBash? — Run `gh pr checks`",
      ownerRule: 'Owner answered "Allow" on: Motion Anthropic Graphics Reports: allow CodexBash?'
    },
    {
      id: "prec_real_rule",
      category: "deployment",
      repo: "*",
      patternSummary: "Staging deployment approval for reports",
      ownerRule: "Deploy verified staging releases after BuildBot checks pass and verify live rendering"
    }
  ];
  const hint = findRelevantPrecedentHint(blocker, precedents);
  assert.equal(hint?.id, "prec_real_rule");

  const onlyPrompt = findRelevantPrecedentHint(blocker, [precedents[0]]);
  assert.equal(onlyPrompt, null);
});

test("decision-context and proactive-gate default to owner-agnostic wording", async () => {
  const msg = buildContextRequestMessage({ missing: ["goal", "plain_context"] });
  assert.doesNotMatch(msg, /\bSpencer\b/);
  assert.match(msg, /the owner/);

  const customMsg = buildContextRequestMessage({ missing: ["goal"] }, { ownerName: "Jordan" });
  assert.match(customMsg, /Jordan/);

  let seenInstructions = "";
  let seenAgentName = "";
  await reviewProactiveUpdateWithAgent({
    candidateText: "PR #12 is ready for review.",
    modelProvider: {
      isConfigured: () => true,
      async generate({ instructions, agent }) {
        seenInstructions = instructions;
        seenAgentName = agent?.name ?? "";
        return { text: JSON.stringify({ send: true, reason: "ok", message: "PR #12 ready." }) };
      }
    }
  });
  assert.doesNotMatch(seenInstructions, /\bSpencer\b|\bPeri\b/);
  assert.equal(seenAgentName, "OpenAGI Supervisor");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-prec-r1-"));
  try {
    const store = new OwnerPrecedentStore({ dir });
    const mainRule = store.list().find((p) => p.id === "prec_main_is_red");
    assert.ok(mainRule);
    assert.doesNotMatch(mainRule.ownerRule, /\bSpencer\b/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linkedFailoverContinuation expires stale >15m pending intent and deduplicates Failover held logs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-failover-r1-"));
  let nowMs = Date.parse("2026-12-06T08:00:00.000Z");
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      deps: { now: () => nowMs },
      config: resolveFleetConfig({ OPENAGI_FLEET_MODE: "auto" })
    });
    sup.store.savePreferences({ ...sup.store.preferences(), paseoFailoverOwner: "openagi" });
    const key = "paseo:srv_local.agent-stuck";
    // Fresh pending intent (2m old) stays unconfirmed.
    sup.store.setFailoverIntent(key, { status: "pending", detail: "creating continuation" });
    nowMs += 2 * 60_000;
    const fresh = await sup.linkedFailoverContinuation(key);
    assert.equal(fresh.status, "none");
    assert.equal(fresh.unconfirmed, true);

    // After 16m with no recorded continuation, stale pending intent auto-clears.
    nowMs += 14 * 60_000;
    const expired = await sup.linkedFailoverContinuation(key);
    assert.equal(expired.status, "none");
    assert.equal(expired.unconfirmed, false);
    assert.equal(sup.store.failoverIntent(key), null);

    // Failover held action is logged at most once per hold round even without an open question.
    const thread = {
      key,
      id: "agent-stuck",
      kind: "paseo",
      title: "Stuck thread",
      error: { kind: "model-limit", text: "API Error: 400 unknown provider" },
      meta: { serverId: "srv_local", provider: "claude", model: "claude-opus-5-5" }
    };
    sup.lastThreads.set(key, thread);
    const blocked = { status: "blocked", detail: "earlier create unconfirmed" };
    await sup.switchPaseoProvider(key, { linked: blocked });
    await sup.switchPaseoProvider(key, { linked: blocked });
    await sup.switchPaseoProvider(key, { linked: blocked });
    const heldActions = sup.store.state.actions.filter((a) => a.threadKey === key && a.status === "blocked");
    assert.equal(heldActions.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("supervisor strips stale merged branchPrRef on unrelated Paseo thread", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r1-"));
  const nowMs = Date.parse("2026-12-06T08:00:00.000Z");
  try {
    const tUnrelated = {
      key: "paseo:srv_local.t-unrelated",
      id: "t-unrelated",
      kind: "paseo",
      title: "Verify billing refund",
      repo: "org/repo",
      workspace: "main-clone",
      branch: "feature/old-merged-branch",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T07:50:00.000Z",
      lastAgentAt: "2026-12-06T07:50:00.000Z",
      lastAgentText: "Checked billing records; waiting on confirmation.",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoCwd: "/tmp/shared-repo", paseoHistoryKnown: true }
    };
    const sup = new FleetSupervisor({
      dataDir: dir,
      skip: { storage: true, bb3: true, lb: true, localVerify: true, review: true },
      deps: {
        now: () => nowMs,
        listPaseoThreads: async () => [tUnrelated],
        findPrForBranch: async () => "org/repo#7913",
        fetchPrStates: async () => new Map([["org/repo#7913", { ref: "org/repo#7913", number: 7913, state: "MERGED", isDraft: false, ci: { state: "SUCCESS", failing: [], pending: [] }, headOid: "abc1234" }]])
      },
      config: resolveFleetConfig({ OPENAGI_FLEET_MODE: "observe", OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_FLEET_HISTORY_MINER: "0" })
    });
    await sup.tick({ reason: "test" });
    const snapThread = sup.store.state.snapshot?.threads?.find((t) => t.key === tUnrelated.key);
    assert.ok(snapThread);
    // Unrelated thread must NOT keep stale merged branch PR #7913.
    assert.equal(snapThread.pr, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("supervisor settles merged-PR goal-continuation without looping and gates active goal-continuation via decisionsGate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-goal-r1-"));
  const nowMs = Date.parse("2026-12-06T08:00:00.000Z");
  try {
    const tMerged = {
      key: "paseo:srv_local.t-merged",
      id: "t-merged",
      kind: "paseo",
      title: "Fix knowledge import",
      repo: "org/repo",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T07:00:00.000Z",
      lastAgentAt: "2026-12-06T07:00:00.000Z",
      lastAgentText: "PR #11001 merged cleanly.",
      prRefs: ["org/repo#11001"],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true }
    };
    const tGated = {
      key: "paseo:srv_local.t-gated",
      id: "t-gated",
      kind: "paseo",
      title: "Refactor helper",
      repo: "org/repo",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T07:00:00.000Z",
      lastAgentAt: "2026-12-06T07:00:00.000Z",
      lastAgentText: "Done with the helper cleanup.",
      prRefs: [],
      meta: { serverId: "srv_local", provider: "codex", paseoHistoryKnown: true, paseoLocal: true }
    };
    const delivered = [];
    const gateCalls = [];
    const sup = new FleetSupervisor({
      dataDir: dir,
      skip: { storage: true, bb3: true, lb: true, localVerify: true, review: true },
      deps: {
        now: () => nowMs,
        listPaseoThreads: async () => [tMerged, tGated],
        fetchPrStates: async () => new Map([["org/repo#11001", { ref: "org/repo#11001", number: 11001, state: "MERGED", isDraft: false, ci: { state: "SUCCESS", failing: [], pending: [] }, headOid: "abc1234" }]]),
        fetchPrStateLite: async () => new Map([["org/repo#11001", { state: "MERGED" }]]),
        executor: { deliver: async (p) => { delivered.push(p); return { status: "sent" }; } },
        decisionsGate: {
          enabled: true,
          async evaluateBatch(batch) {
            gateCalls.push(batch.map((b) => b.thread.key));
            return new Map(batch.map((b) => [b.thread.key, { action: "wait", reason: "work already complete", cached: false }]));
          }
        }
      },
      config: resolveFleetConfig({ OPENAGI_FLEET_MODE: "auto", OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_FLEET_HISTORY_MINER: "0" })
    });
    sup.activeWork.trackWork({
      goal: "Import page HTML when Firecrawl rejects Markdown",
      doneCriteria: "Merge PR #11001",
      prRef: "org/repo#11001",
      owner: { kind: "session", threadKey: tMerged.key },
      permittedNudges: "resume_owner"
    });
    sup.activeWork.trackWork({
      goal: "Clean up helper functions",
      doneCriteria: "All helper functions cleaned",
      owner: { kind: "session", threadKey: tGated.key },
      permittedNudges: "resume_owner"
    });

    await sup.tick({ reason: "test" });
    const mergedItem = sup.activeWork.findActiveGoalForThread(tMerged.key, "org/repo#11001");
    assert.equal(mergedItem?.awaitingFollowup, true);
    assert.equal(mergedItem?.awaitingFollowupSource, "pr_settled");
    // Post-goal decisionsGate evaluated tGated and suppressed the nudge.
    assert.ok(gateCalls.some((keys) => keys.includes(tGated.key)));
    assert.equal(delivered.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("post-goal decisionsGate fails closed on error, escalates ask-owner, and namespaces remote Paseo checkouts by serverId", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-codex-r1-"));
  const nowMs = Date.parse("2026-12-06T08:00:00.000Z");
  try {
    const tAskOwner = {
      key: "paseo:srv_a.t-ask",
      id: "t-ask",
      kind: "paseo",
      title: "Need owner call",
      repo: "org/repo",
      branch: "feature/host-a",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T07:00:00.000Z",
      lastAgentAt: "2026-12-06T07:00:00.000Z",
      lastAgentText: "Waiting for product call on pricing.",
      prRefs: [],
      meta: { serverId: "srv_a", provider: "codex", paseoCwd: "/workspace/repo", paseoHistoryKnown: true, paseoLocal: true }
    };
    const tErrGate = {
      key: "paseo:srv_b.t-err",
      id: "t-err",
      kind: "paseo",
      title: "Gate unavailable test",
      repo: "org/repo",
      branch: "feature/host-b",
      agentStatus: "idle",
      lastActivityAt: "2026-12-06T07:00:00.000Z",
      lastAgentAt: "2026-12-06T07:00:00.000Z",
      lastAgentText: "Working through checklist.",
      prRefs: [],
      meta: { serverId: "srv_b", provider: "codex", paseoCwd: "/workspace/repo", paseoHistoryKnown: true, paseoLocal: true }
    };
    const delivered = [];
    const lookedUpBranches = [];
    const sup = new FleetSupervisor({
      dataDir: dir,
      skip: { storage: true, bb3: true, lb: true, localVerify: true, review: true },
      deps: {
        now: () => nowMs,
        listPaseoThreads: async () => [tAskOwner, tErrGate],
        findPrForBranch: async (_repo, branch) => {
          lookedUpBranches.push(branch);
          return null;
        },
        fetchPrStates: async () => new Map(),
        executor: { deliver: async (p) => { delivered.push(p); return { status: "sent" }; } },
        decisionsGate: {
          enabled: true,
          async evaluateBatch(batch) {
            const out = new Map();
            for (const item of batch) {
              if (item.thread.key === tAskOwner.key) {
                out.set(item.thread.key, { action: "ask-owner", reason: "needs pricing choice", cached: false });
              } else {
                out.set(item.thread.key, { action: "error", error: "upstream 503", cached: false });
              }
            }
            return out;
          }
        }
      },
      config: resolveFleetConfig({ OPENAGI_FLEET_MODE: "auto", OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_FLEET_HISTORY_MINER: "0" })
    });
    sup.activeWork.trackWork({
      goal: "Finish pricing decision",
      doneCriteria: "Pricing confirmed",
      owner: { kind: "session", threadKey: tAskOwner.key },
      permittedNudges: "resume_owner"
    });
    sup.activeWork.trackWork({
      goal: "Finish checklist",
      doneCriteria: "Checklist done",
      owner: { kind: "session", threadKey: tErrGate.key },
      permittedNudges: "resume_owner"
    });

    await sup.tick({ reason: "test" });
    // Both remote hosts used `/workspace/repo` on DIFFERENT servers -> both must look up their branches!
    assert.ok(lookedUpBranches.includes("feature/host-a"));
    assert.ok(lookedUpBranches.includes("feature/host-b"));
    // Neither ask-owner nor error verdict may deliver an unapproved continuation nudge!
    const nonContextDelivered = delivered.filter((d) => d.playbook !== "context-request");
    assert.equal(nonContextDelivered.length, 0);
    // ask-owner must surface an open question for the owner.
    const openQs = sup.store.openQuestions();
    assert.ok(openQs.some((q) => q.threadKey === tAskOwner.key));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

