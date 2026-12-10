import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GoalContractStore, evaluateGoalCompletion, extractMilestonesFromText } from "../src/fleet/goal-contract.js";
import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";
import {
  OwnerPrecedentStore,
  isSafeLocalWorktreeCommitCommand,
  isSafeReadOnlyCommand
} from "../src/fleet/precedent-memory.js";
import { reviewContext, reviewQuestions } from "../src/fleet/review.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { cardRevision, staleReason } from "../src/fleet/act-idempotency.js";
import crypto from "node:crypto";

function tmpDir(t, prefix = "openagi-autopilot-v109-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ─── 1. Goal-contract milestone & merged-PR hygiene ─────────────────────────

test("extractMilestonesFromText skips markdown headings and non-action deploy disclaimers, and merged PRs never block on pr_merge", (t) => {
  const dir = tmpDir(t);
  const gcs = new GoalContractStore({ dir });

  const prose = [
    "- **### Blocked On (Founder-Only Decisions Before De-Drafting / Merging):** old pre-merge checklist",
    "- **No production deployment was attempted while verification:** still verifying",
    "- **I'm not starting a duplicate release or promoting to production while tests run:** holding",
    "- **Blocked on:** stale note",
    "- **Live smoke check:** pending verification on staging"
  ].join("\n");
  const ms = extractMilestonesFromText(prose);
  assert.equal(ms.length, 1, "only real milestone should be extracted");
  assert.equal(ms[0].label, "Live smoke check");
  assert.equal(ms[0].approvalFlags ?? null, null);

  // Merged PR with a pre-merge milestone mentioning merge must NOT escalate on pr_merge.
  const thread = {
    key: "paseo:srv.merged367",
    title: "Website switching motion",
    prRefs: ["buildbetter-app/bb-website#367"],
    lastUserText: "Implement the switching motion fix and get PR #367 verified.",
    lastUserAt: "2026-12-06T01:00:00.000Z",
    lastAgentAt: "2026-12-06T07:00:00.000Z",
    lastAgentText: "- **Pre-merge cleanup:** merge PR #367 after checks pass (pending)\n- **Verification:** still running"
  };
  const mergedPr = {
    ref: "buildbetter-app/bb-website#367",
    state: "MERGED",
    mergedAt: "2026-12-06T06:00:00.000Z",
    ci: { state: "SUCCESS" }
  };
  const contract = gcs.syncThread(thread, { pr: mergedPr });
  const verdict = evaluateGoalCompletion(contract, thread, { pr: mergedPr, classified: { state: "done" }, now: Date.parse("2026-12-06T08:00:00.000Z") });
  assert.notEqual(verdict.verdict, "blocked_on_owner", "already-merged PR must not raise pr_merge owner blocker");
});

// ─── 2. Read-only /proc/<pid>/cmdline, pwdx, and git push HEAD:<branch> ─────

test("isSafeReadOnlyCommand allows pwdx and /proc/<pid>/cmdline while still rejecting /proc/*/environ", () => {
  assert.equal(
    isSafeReadOnlyCommand("pwdx 2136051 2135788; readlink -f /proc/2136051/cwd; tr '\\0' ' ' </proc/2136051/cmdline; echo"),
    true
  );
  assert.equal(isSafeReadOnlyCommand("tr '\\0' ' ' </proc/2136051/environ"), false);
  assert.equal(isSafeReadOnlyCommand("cat </etc/passwd"), false);
  assert.equal(isSafeReadOnlyCommand("echo hi >/proc/2136051/cmdline"), false);
});

test("isSafeLocalWorktreeCommitCommand allows non-force git push origin HEAD:<feature-branch> and rejects trunk/force/delete", () => {
  const wt = { branch: "bugfix/paid-signup-attribution", cwd: "/home/dev/.paseo/worktrees/abc/bugfix" };
  assert.equal(
    isSafeLocalWorktreeCommitCommand(
      'git add packages/billing/a.ts && git commit -m "fix billing" && git push origin HEAD:bugfix/paid-signup-attribution',
      wt
    ),
    true
  );
  assert.equal(isSafeLocalWorktreeCommitCommand("git push origin HEAD:main", wt), false);
  assert.equal(isSafeLocalWorktreeCommitCommand("git push origin HEAD:refs/heads/main", wt), false);
  assert.equal(isSafeLocalWorktreeCommitCommand("git push origin HEAD:production", wt), false);
  assert.equal(isSafeLocalWorktreeCommitCommand("git push origin +HEAD:bugfix/paid-signup-attribution", wt), false);
  assert.equal(isSafeLocalWorktreeCommitCommand("git push origin :bugfix/paid-signup-attribution", wt), false);
  assert.equal(isSafeLocalWorktreeCommitCommand("git push origin other:bugfix/paid-signup-attribution", wt), false);
});

// ─── 3. Autopilot non-red-line idle-report "continue" asks ──────────────────

test("evaluateCandidate auto-continues single-action non-red-line idle-report continue asks, but blocks multi-option or red-line asks", async (t) => {
  const dir = tmpDir(t);
  const store = new OwnerPrecedentStore({ dir });

  const autoContinue = await store.evaluateCandidate({
    question: {
      id: "fq_cont1",
      kind: "agent-ask",
      playbook: "idle-report",
      reviewedAt: "2026-12-06T18:55:00.000Z",
      title: "buildbetter #11240: authorize hosted verification?",
      body: "PR #11240 focused tests pass; hosted verification run was incomplete.",
      options: ["continue verification", "open thread"]
    },
    thread: { key: "paseo:srv.c1", lastAgentText: "Focused tests pass; ready to rerun hosted verification." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(autoContinue.matched, true);
  assert.equal(autoContinue.source, "deterministic-idle-continue");
  assert.equal(autoContinue.answer, "continue verification");

  // Unreviewed decisionsGate ask-owner escalations MUST NOT be intercepted.
  const unreviewedPricing = await store.evaluateCandidate({
    question: {
      id: "fq_unrev",
      kind: "agent-ask",
      playbook: "idle-report",
      title: "Need owner call",
      body: "Waiting for product call on pricing.",
      options: ["continue", "open thread"]
    },
    thread: { key: "paseo:srv.c0", lastAgentText: "Waiting for product call on pricing." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(unreviewedPricing.matched, false);

  // Multi-option owner decision MUST NOT auto-answer.
  const multiChoice = await store.evaluateCandidate({
    question: {
      id: "fq_multi",
      kind: "agent-ask",
      playbook: "idle-report",
      reviewedAt: "2026-12-06T18:55:00.000Z",
      title: "buildbetter #11242: cut staging release?",
      body: "Should I cut staging release now or wait for next cut?",
      options: ["continue", "wait for next cut", "open thread"]
    },
    thread: { key: "paseo:srv.c2", lastAgentText: "Cut now or wait?" }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(multiChoice.matched, false);

  // Hard Red-Line (production deploy) MUST remain blocked even with single continue option.
  const prodRedLine = await store.evaluateCandidate({
    question: {
      id: "fq_prod",
      kind: "agent-ask",
      playbook: "idle-report",
      reviewedAt: "2026-12-06T18:55:00.000Z",
      title: "buildbetter: continue deploy to production?",
      body: "Ready to deploy to production now.",
      options: ["continue", "open thread"]
    },
    thread: { key: "paseo:srv.c3", lastAgentText: "Ready to deploy to production." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(prodRedLine.matched, false);
  assert.equal(prodRedLine.hardRedLine?.id, "prod_deploy_or_release");
});

// ─── 4. Unavailable Paseo model policy + one-click Switch model ─────────────

test("unavailable Paseo model-limit emits Switch model action and switchUnavailablePaseoModel switches + resumes cleanly", async (t) => {
  const dir = tmpDir(t);
  const thread = {
    key: "paseo:srv_local.opus55",
    kind: "paseo",
    title: "Opus routing canary",
    agentStatus: "error",
    error: { kind: "model-limit", model: "claude-opus-5-5", text: "HTTP 400 unknown provider for model claude-opus-5-5" }
  };
  const now = Date.parse("2026-12-06T22:00:00.000Z");
  const classified = classifyThread(thread, { now });
  const intent = decideThread(classified, thread, { ledger: { nudges: [] }, now, mode: "auto" });
  assert.equal(intent.action, "ask-user");
  assert.deepEqual(intent.question.options, ["Switch model", "Try another provider", "Retry", "wait"]);
  assert.equal(intent.question.meta?.modelUnavailable, "true");
  assert.equal(intent.question.meta?.failedModel, "claude-opus-5-5");

  const supervisor = new FleetSupervisor({ dataDir: dir, config: { enabled: true } });
  let updatedPayload = null;
  supervisor.paseoSessionSettings = async () => ({
    ok: true,
    settings: {
      targetFingerprint: "fp-1",
      current: { model: "claude-opus-5-5" },
      supported: {
        model: [
          { id: "claude-opus-5-5", label: "Claude Opus 5.5", selectable: false },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", selectable: true },
          { id: "claude-opus-4-6", label: "Claude Opus 4.6", selectable: true }
        ]
      }
    }
  });
  supervisor.updatePaseoSessionSettings = async (key, payload) => {
    updatedPayload = { key, payload };
    return { ok: true };
  };
  const switched = await supervisor.switchUnavailablePaseoModel(thread.key, "claude-opus-5-5");
  assert.equal(switched.ok, true);
  assert.equal(switched.model, "claude-opus-4-6", "should prefer same-tier selectable Opus model");
  assert.equal(updatedPayload.payload.model, "claude-opus-4-6");
});

// ─── 5. goal-gate:* questions enter background review & portfolio-reconcile live-in-prod closes ─

test("goal-gate:* questions are reviewed by reviewOpenQuestions and completed portfolio-reconcile asks can close", async (t) => {
  const dir = tmpDir(t);
  const now = Date.parse("2026-12-06T23:00:00.000Z");
  let reviewedIds = [];
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, review: { enabled: true } },
    deps: {
      runModel: async ({ prompt }) => {
        if (prompt.includes("Ready to deploy & QA? OpenAGI v0.0.98")) reviewedIds.push(qGate.id);
        return { reviews: [{ id: qGate.id, decision: "close", category: "stale", reason: "Superseded by v0.0.108" }] };
      }
    },
    now: () => now
  });
  const qGate = supervisor.store.upsertQuestion({
    kind: "agent-ask",
    dedupeKey: "goal-gate:paseo:srv.v98:deploy_approval:abc",
    threadKey: "paseo:srv.v98",
    prRef: "Spshulem/openAGI#424",
    title: "Ready to deploy & QA? OpenAGI v0.0.98",
    body: "PR merged.",
    options: ["Deploy & QA", "Hold deploy"],
    meta: { wall: "true", ownerBlocker: "true", ownerGate: "deploy_approval" }
  });
  await supervisor.reviewOpenQuestions({
    asked: new Set([qGate.dedupeKey]),
    byKey: new Map([["paseo:srv.v98", { key: "paseo:srv.v98", title: "v0.0.98 release", prRefs: ["Spshulem/openAGI#424"] }]]),
    items: [],
    fetchedPrs: new Map([["Spshulem/openAGI#424", { ref: "Spshulem/openAGI#424", state: "MERGED", mergedAt: "2026-12-04T00:00:00.000Z" }]])
  });
  assert.deepEqual(reviewedIds, [qGate.id], "goal-gate:* card must be sent to background review");
  assert.equal(supervisor.store.question(qGate.id)?.status, "resolved");

  // Completed portfolio-reconcile ask whose PR is merged & live in Staging and Production can close.
  const qReconcile = {
    id: "fq_rec_live",
    kind: "agent-ask",
    playbook: "portfolio-reconcile",
    status: "open",
    threadKey: "paseo:srv.rec1",
    prRef: "buildbetter-app/buildbetter#10868",
    title: "AppFolio Review: blocked",
    body: "PR is already MERGED (53fc40facb) and live in Staging and Production.",
    options: ["open thread", "dismiss"],
    agentAskedAt: "2026-12-06T08:54:33.180Z"
  };
  const threads = new Map([["paseo:srv.rec1", { key: "paseo:srv.rec1", title: "AppFolio", prRefs: ["buildbetter-app/buildbetter#10868"], lastAgentAt: "2026-12-06T08:54:33.180Z" }]]);
  const prs = new Map([["buildbetter-app/buildbetter#10868", { ref: "buildbetter-app/buildbetter#10868", state: "MERGED", mergedAt: "2026-12-06T08:50:00.000Z" }]]);
  const verdicts = await reviewQuestions({
    questions: [qReconcile],
    contextFor: (q) => reviewContext(q, { threads, prs, states: new Map() }),
    runModel: async () => ({
      reviews: [{ id: "fq_rec_live", decision: "close", category: "stale", reason: "PR #10868 already merged and live in production" }]
    })
  });
  assert.equal(verdicts[0].decision, "close");

  // Supervisor-synthesized goal-gate:* cards on already-merged PRs must NOT be
  // vetoed by askedAfterAttachedPrClosed even when agentAskedAt > mergedAt.
  const qGoalMerged = {
    id: "fq_goal_merged",
    kind: "agent-ask",
    dedupeKey: "goal-gate:paseo:srv.vid1:deploy_approval:abc",
    status: "open",
    threadKey: "paseo:srv.vid1",
    prRef: "buildbetter-app/buildbetter#377",
    title: "Ready to deploy & QA? AI QA Video Benchmarks",
    body: "Blocked on: PR merged for AI QA Video Benchmarks. Ready to deploy and run QA?",
    options: ["Deploy & QA", "Hold deploy", "open thread"],
    agentAskedAt: "2026-12-06T23:38:07.852Z",
    meta: { wall: "true", ownerBlocker: "true", goalContractId: "paseo:srv.vid1" }
  };
  const goalThreads = new Map([["paseo:srv.vid1", { key: "paseo:srv.vid1", title: "AI QA Video Benchmarks", prRefs: ["buildbetter-app/buildbetter#377"], lastAgentAt: "2026-12-06T23:38:07.852Z" }]]);
  const goalPrs = new Map([["buildbetter-app/buildbetter#377", { ref: "buildbetter-app/buildbetter#377", state: "MERGED", mergedAt: "2024-06-01T00:00:00.000Z" }]]);
  const goalVerdicts = await reviewQuestions({
    questions: [qGoalMerged],
    contextFor: (q) => reviewContext(q, { threads: goalThreads, prs: goalPrs, states: new Map() }),
    runModel: async () => ({
      reviews: [{ id: "fq_goal_merged", decision: "close", category: "stale", reason: "PR #377 merged in 2024 and private QA of all five films already completed" }]
    })
  });
  assert.equal(goalVerdicts[0].decision, "close", "goal-gate close must not be vetoed by askedAfterAttachedPrClosed");
});

// ─── 6. Previously guarded goal-gate cards are re-reviewed and >7d asks are not re-emitted ─

test("previously guarded goal-gate cards trigger re-review cleanly", async (t) => {
  const dir = tmpDir(t);
  const now = Date.parse("2026-12-06T23:55:00.000Z");
  let calls = 0;
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, review: { enabled: true } },
    deps: {
      runModel: async () => {
        calls += 1;
        return { reviews: [{ id: q.id, decision: "close", category: "stale", reason: "PR #367 already merged and thread is idle" }] };
      }
    },
    now: () => now
  });
  const q = supervisor.store.upsertQuestion({
    kind: "agent-ask",
    dedupeKey: "goal-gate:paseo:srv.bbweb:implement_and_verify:xyz",
    threadKey: "paseo:srv.bbweb",
    prRef: "buildbetter-app/bb-website#367",
    title: "Owner unblock needed: BuildBetter website switching motion",
    body: "Blocked on: PR merge requires explicit owner review.",
    options: ["Unblocked — resume", "open thread"],
    agentAskedAt: "2026-12-06T17:52:53.700Z",
    meta: { wall: "true", ownerBlocker: "true", goalContractId: "paseo:srv.bbweb" }
  });
  // Simulate pre-fix guarded review verdict with matching fingerprint
  const threads = new Map([["paseo:srv.bbweb", { key: "paseo:srv.bbweb", title: "switching motion", prRefs: ["buildbetter-app/bb-website#367"], lastAgentAt: "2026-12-06T17:52:53.700Z" }]]);
  const prs = new Map([["buildbetter-app/bb-website#367", { ref: "buildbetter-app/bb-website#367", state: "MERGED", mergedAt: "2026-12-06T17:38:00.000Z" }]]);
  supervisor.store.recordReview(q.id, {
    reviewedAt: new Date(now - 60_000).toISOString(),
    reviewCategory: "live",
    reviewReason: "guarded: agent asked after attached PR merged/closed; review said: PR #367 merged at 17:38Z"
  });
  await supervisor.reviewOpenQuestions({
    asked: new Set([q.dedupeKey]),
    byKey: threads,
    items: [],
    fetchedPrs: prs
  });
  assert.equal(calls, 1, "previously guarded goal-gate should be re-reviewed immediately");
  assert.equal(supervisor.store.question(q.id)?.status, "resolved");
});

// ─── 7. Pre-v0.0.108 paired hub legacy cardRevision compatibility for live prompt cards ─

test("staleReason accepts pre-v0.0.108 hub legacy cardRevision for unchanged live prompt cards while rejecting genuine changes", () => {
  const question = {
    id: "fq_perm_1",
    kind: "prompt",
    status: "open",
    createdAt: "2026-12-06T17:46:02.212Z",
    liveSince: "2026-12-06T17:46:02.212Z",
    askedHead: "abc1234",
    meta: { paseoPermissionId: "permission-exec-123" }
  };
  const card = {
    id: "fq_perm_1",
    questionId: "fq_perm_1",
    kind: "prompt",
    prRef: "buildbetter-app/buildbetter#11000",
    headSha: "def5678",
    options: ["Allow", "Deny", "later"],
    primaryAction: { op: "answer", value: "Allow" },
    secondaryAction: { op: "answer", value: "Deny" },
    paseoPermissionId: "permission-exec-123"
  };
  const state = { cards: [card], questions: [question] };

  // Compute exact v0.0.107 legacy revision (what an older paired hub like distiller-a270 sends)
  const legacyDigest = crypto.createHash("sha256").update(JSON.stringify([
    "fq_perm_1",
    "fq_perm_1",
    "2026-12-06T17:46:02.212Z",
    "2026-12-06T17:46:02.212Z",
    "abc1234",
    "buildbetter-app/buildbetter#11000",
    "oldhead999",
    ["Allow", "Deny", "later"],
    ["answer", "Allow"],
    ["answer", "Deny"],
    []
  ])).digest("hex").slice(0, 16);

  // 1. Current v0.0.108+ revision passes
  assert.equal(staleReason(state, "fq_perm_1", { revision: cardRevision(card, question) }, { op: "answer", value: "Allow" }), null);

  // 2. Legacy v0.0.107 revision from older paired hub passes (even when peripheral headSha moved)
  assert.equal(staleReason(state, "fq_perm_1", { revision: legacyDigest, headSha: "oldhead999" }, { op: "answer", value: "Allow" }), null);

  // 3. Different permission id STILL rejected as superseded
  const badPerm = staleReason(state, "fq_perm_1", { revision: legacyDigest, paseoPermissionId: "permission-exec-OTHER" }, { op: "answer", value: "Allow" });
  assert.equal(badPerm?.reason, "superseded");

  // 4. Genuine card change (e.g. liveSince moved on a replaced prompt) STILL rejected as superseded
  const replacedState = { cards: [card], questions: [{ ...question, liveSince: "2026-12-07T02:00:00.000Z" }] };
  const badRev = staleReason(replacedState, "fq_perm_1", { revision: legacyDigest, headSha: "oldhead999" }, { op: "answer", value: "Allow" });
  assert.equal(badRev?.reason, "superseded");
});
