import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { cardRevision, staleReason } from "../src/fleet/act-idempotency.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import {
  OwnerPrecedentStore,
  isSafeLocalFormatCheckCommand,
  isSafeReadOnlyCommand
} from "../src/fleet/precedent-memory.js";
import { reviewContext, reviewQuestions } from "../src/fleet/review.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tmpDir(t, prefix = "openagi-needs-you-rel-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ─── 1. Precedent memory: read-only grep vs Hard Red-Line & expanded checks ─

test("read-only rg searching for 'admin merge' is auto-allowed instead of falsely tripped as pr_merge", async (t) => {
  const dir = tmpDir(t);
  const store = new OwnerPrecedentStore({ dir });
  const cmd = 'rg -n "allowAdminMergeOnOwnerApproval|admin merge only|deploy to production" src/fleet/supervisor.js';
  assert.equal(isSafeReadOnlyCommand(cmd), true);

  const match = await store.evaluateCandidate({
    question: {
      id: "fq_rg_admin",
      kind: "prompt",
      title: "supervisor: allow CodexBash?",
      body: `Run \`${cmd}\``,
      options: ["Allow", "Deny"]
    },
    thread: {
      key: "paseo:srv.rg1",
      branch: "fix/needs-you",
      meta: {
        pendingPermission: {
          id: "perm-rg-1",
          name: "CodexBash",
          rawCommand: cmd,
          rawCommandTruncated: false
        }
      }
    }
  }, { decisionsConfig: { enabled: false } });

  assert.equal(match.matched, true);
  assert.equal(match.source, "deterministic-readonly-bash");
  assert.equal(match.answer, "Allow");

  // Mutating `gh pr merge --admin` MUST still be blocked by Hard Red-Line.
  const blocked = await store.evaluateCandidate({
    question: {
      id: "fq_real_merge",
      kind: "prompt",
      title: "supervisor: allow CodexBash?",
      body: "Run `gh pr merge 11195 --squash --admin`",
      options: ["Allow", "Deny"]
    },
    thread: {
      key: "paseo:srv.merge1",
      branch: "fix/needs-you",
      meta: {
        pendingPermission: {
          id: "perm-merge-1",
          name: "CodexBash",
          rawCommand: "gh pr merge 11195 --squash --admin",
          rawCommandTruncated: false
        }
      }
    }
  }, { decisionsConfig: { enabled: false } });

  assert.equal(blocked.matched, false);
  assert.equal(blocked.hardRedLine?.id, "pr_merge");
});

test("isSafeReadOnlyCommand allows safe command -v paths, kubectl config context reads, and bounded git fetch origin", () => {
  assert.equal(
    isSafeReadOnlyCommand("command -v kubectl || true; command -v packages/devops/scripts/impersonate.sh || true; ls -l packages/devops/scripts; kubectl config current-context"),
    true
  );
  assert.equal(isSafeReadOnlyCommand("kubectl config get-contexts"), true);
  assert.equal(isSafeReadOnlyCommand("git fetch origin main --quiet && git log -1 --oneline origin/main"), true);
  assert.equal(isSafeReadOnlyCommand("git fetch origin -q"), true);
  assert.equal(isSafeReadOnlyCommand("git fetch origin feature/foo-1 --dry-run"), true);

  // Strict security boundaries MUST stay rejected:
  assert.equal(isSafeReadOnlyCommand("kubectl config view"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl --context staging exec deploy/api -- ls"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl --context production exec deploy/api -- env"), false);
  assert.equal(isSafeReadOnlyCommand("command -v /etc/passwd"), false);
  assert.equal(isSafeReadOnlyCommand("command -v ../secret.sh"), false);
  assert.equal(isSafeReadOnlyCommand("command -v .env"), false);
  assert.equal(isSafeReadOnlyCommand("git fetch --all"), false);
  assert.equal(isSafeReadOnlyCommand("git fetch --force origin main"), false);
  assert.equal(isSafeReadOnlyCommand("git fetch --upload-pack=evil origin main"), false);
  assert.equal(isSafeReadOnlyCommand("git fetch origin main:refs/heads/main"), false);
  assert.equal(isSafeReadOnlyCommand("git fetch https://evil.example/repo.git main"), false);
  assert.equal(isSafeReadOnlyCommand("git -c core.sshCommand=evil fetch origin main"), false);
  assert.equal(isSafeReadOnlyCommand("rm -rf /tmp/ai-seo-run"), false);
  assert.equal(isSafeReadOnlyCommand("cat /proc/1/environ"), false);
});

test("isSafeLocalFormatCheckCommand allows bounded static checks (tsc --noEmit, biome check/lint) only in isolated worktrees and rejects arbitrary package scripts", () => {
  const worktreeThread = { branch: "feat/reliability", cwd: "/home/dev/worktrees/app-feat" };
  const mainThread = { branch: "main", cwd: "/home/dev/app" };

  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec tsc --noEmit", worktreeThread), true);
  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec tsc --noEmit -p tsconfig.json --skipLibCheck", worktreeThread), true);
  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec biome check src/app.ts", worktreeThread), true);
  assert.equal(isSafeLocalFormatCheckCommand("git diff --stat && biome lint --no-errors-on-unmatched src/app.ts", worktreeThread), true);

  // Blocked on trunk branch:
  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec tsc --noEmit", mainThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("biome check src/app.ts", mainThread), false);

  // Arbitrary package/project/test script runners and mutating flags MUST stay owner-gated:
  assert.equal(isSafeLocalFormatCheckCommand("pnpm typecheck", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("pnpm check:translations", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec nx run web-app:typecheck", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("vitest run --config vitest.config.ts src/foo.test.ts", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("tsc -p tsconfig.json", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("tsc --noEmit -p ../outside.json", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("biome check --write src/app.ts", worktreeThread), false);
  assert.equal(isSafeLocalFormatCheckCommand("biome check --unsafe src/app.ts", worktreeThread), false);
});

// ─── 2. Prompt card headline snippet ────────────────────────────────────────

test("prompt cards append a short redacted command snippet to headline without changing question.title", () => {
  const question = {
    id: "fq_prompt_1",
    kind: "prompt",
    status: "open",
    threadKey: "paseo:srv.a1",
    title: "AI-SEO #18: allow CodexBash?",
    body: "Run `rm -rf /tmp/ai-seo-run-123`",
    options: ["Allow", "Deny"],
    meta: { paseoPermissionId: "perm-1" }
  };
  const thread = {
    key: "paseo:srv.a1",
    title: "AI-SEO #18",
    meta: {
      pendingPermission: {
        id: "perm-1",
        name: "CodexBash",
        command: "rm -rf /tmp/ai-seo-run-123"
      }
    }
  };
  const card = buildSupervisorCard(question, { threadsByKey: new Map([[thread.key, thread]]) });
  assert.equal(question.title, "AI-SEO #18: allow CodexBash?");
  assert.equal(card.headline, "AI-SEO #18: allow CodexBash (rm -rf /tmp/ai-seo-run-123)?");
});

// ─── 3. Review guard against closing live Paseo permissions ─────────────────

test("reviewQuestions refuses to close a prompt question while its Paseo permission is still live", async () => {
  const question = {
    id: "fq_live_perm",
    kind: "prompt",
    status: "open",
    threadKey: "paseo:srv.live1",
    prRef: "acme/app#42",
    title: "worker: allow CodexBash?",
    body: "Run `rm -rf /tmp/build-cache`",
    options: ["Allow", "Deny"],
    createdAt: "2026-12-06T17:00:00.000Z",
    meta: { paseoPermissionId: "permission-exec-72f55dbd-b8f" }
  };
  const thread = {
    key: "paseo:srv.live1",
    kind: "paseo",
    title: "worker",
    repo: "acme/app",
    prRefs: ["acme/app#42"],
    lastActivityAt: "2026-12-06T17:20:00.000Z",
    lastAgentAt: "2026-12-06T17:20:00.000Z",
    lastAgentText: "Waiting for bash approval.",
    meta: {
      pendingPermission: {
        id: "permission-exec-72f55dbd-b8f",
        name: "CodexBash",
        command: "rm -rf /tmp/build-cache"
      }
    }
  };
  const sibling = {
    key: "paseo:srv.other",
    kind: "paseo",
    title: "sibling",
    repo: "acme/app",
    prRefs: ["acme/app#42"],
    lastActivityAt: "2026-12-06T17:25:00.000Z",
    lastAgentAt: "2026-12-06T17:25:00.000Z",
    lastAgentText: "PR acme/app#42 finished in sibling session."
  };

  const threads = new Map([[thread.key, thread], [sibling.key, sibling]]);
  const verdicts = await reviewQuestions({
    questions: [question],
    contextFor: (q) => reviewContext(q, { threads, prs: new Map(), states: new Map() }),
    runModel: async () => ({
      reviews: [{
        id: "fq_live_perm",
        decision: "close",
        category: "done-elsewhere",
        reason: "Sibling thread finished acme/app#42"
      }]
    })
  });

  const verdict = verdicts.find((v) => v.id === "fq_live_perm");
  assert.equal(verdict.decision, "keep");
  assert.equal(verdict.category, "live");
  assert.match(verdict.reason, /live Paseo permission still pending/i);
});

// ─── 4. cardRevision / staleReason & rejection logging ──────────────────────

test("prompt cardRevision ignores peripheral PR/headSha churn but still changes if paseoPermissionId changes", () => {
  const question = {
    id: "fq_p1",
    kind: "prompt",
    status: "open",
    createdAt: "2026-12-06T18:00:00.000Z",
    meta: { paseoPermissionId: "perm-A" }
  };
  const cardA = {
    id: "fq_p1",
    questionId: "fq_p1",
    kind: "blocker",
    prRef: "acme/app#100",
    headSha: "1111111aaa",
    options: ["Allow", "Deny"],
    primaryAction: { op: "answer", value: "Allow" },
    secondaryAction: { op: "answer", value: "Deny" }
  };
  const rev1 = cardRevision(cardA, question);
  const cardPrChanged = { ...cardA, prRef: "acme/app#101", headSha: "2222222bbb" };
  assert.equal(cardRevision(cardPrChanged, question), rev1, "peripheral PR/headSha churn must not invalidate prompt revision");

  const replacedQuestion = { ...question, meta: { paseoPermissionId: "perm-B" } };
  assert.notEqual(cardRevision(cardA, replacedQuestion), rev1, "a different Paseo permission must invalidate revision");

  // staleReason allows Allow on same permission even if expected.headSha moved,
  // and still rejects when the permission id changed (or revision mismatched).
  const stateSame = { cards: [cardPrChanged], questions: [question] };
  assert.equal(
    staleReason(stateSame, "fq_p1", { revision: rev1, headSha: "1111111" }, { op: "answer", value: "Allow" }),
    null
  );
  const stateReplaced = { cards: [cardA], questions: [replacedQuestion] };
  assert.equal(
    staleReason(stateReplaced, "fq_p1", { revision: rev1 }, { op: "answer", value: "Allow" })?.reason,
    "superseded"
  );

  // Non-destructive defer/dismiss/open_chat succeed on an open card even if PR head moved.
  const mergeState = {
    cards: [{
      id: "fq_m1",
      questionId: "fq_m1",
      kind: "merge_ready",
      prRef: "acme/app#100",
      headSha: "9999999ccc",
      options: ["Merge", "Hold"],
      primaryAction: { op: "merge", value: "merge" },
      secondaryAction: { op: "defer", value: "hold" }
    }],
    questions: [{ id: "fq_m1", kind: "ready", status: "open", createdAt: "2026-12-06T18:00:00.000Z" }]
  };
  assert.equal(staleReason(mergeState, "fq_m1", { revision: "oldrev", headSha: "1111111" }, { op: "defer" }), null);
  assert.equal(staleReason(mergeState, "fq_m1", { revision: "oldrev", headSha: "1111111" }, { op: "secondary" }), null);
  assert.equal(staleReason(mergeState, "fq_m1", { revision: "oldrev", headSha: "1111111" }, { op: "primary" })?.reason, "superseded");
});

test("card act and admin-merge rejections emit structured redacted fleet.card_act_rejected logs", async (t) => {
  const dataDir = tmpDir(t);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  t.after(() => { console.warn = origWarn; });

  const state = {
    questions: [{ id: "fq_m2", kind: "ready", status: "open", createdAt: "2026-12-06T18:00:00.000Z" }],
    cards: [{
      id: "fq_m2",
      questionId: "fq_m2",
      kind: "merge_ready",
      prRef: "acme/app#200",
      headSha: "bbbbbbb222",
      options: ["Merge", "Hold"],
      primaryAction: { op: "merge", value: "merge" }
    }]
  };
  const supervisor = {
    dataDir,
    getState: () => state,
    async actCard() {
      return { ok: false, kind: "merge", status: "halted", reason: "checks_pending", detail: "Checks still running (token ghp_secret123456789012345678901234567890)" };
    },
    async previewAdminMerge() {
      return { ok: false, kind: "admin_merge", status: "halted", reason: "head_changed", detail: "PR head changed." };
    },
    async adminMergeCard() {
      return null;
    }
  };
  const route = createFleetRoute({ supervisor, dataDir });
  const call = (p, body) => route("POST", p, new URL(`http://localhost${p}`), async () => body, { actor: "owner" });

  // 1. Stale 409 rejection
  const r1 = await call("/fleet/api/cards/fq_m2/act", { op: "primary", expected: { revision: "deadbeef12345678" } });
  assert.equal(r1.status, 409);

  // 2. Non-ok outcome with secret redaction
  const r2 = await call("/fleet/api/cards/fq_m2/act", { op: "primary" });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.result.ok, false);

  // 3. Admin-merge halted outcome
  const r3 = await call("/fleet/api/cards/fq_m2/admin-merge", { preview: true });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.result.ok, false);

  const events = warnings
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((obj) => obj?.event === "fleet.card_act_rejected");
  assert.equal(events.length, 3);
  assert.equal(events[0].code, "stale");
  assert.equal(events[0].status, 409);
  assert.equal(events[1].code, "halted");
  assert.doesNotMatch(events[1].detail, /ghp_secret/);
  assert.equal(events[2].route, "cards.admin-merge");
  assert.equal(events[2].reason, "head_changed");
});

// ─── 5. Deploy-approval dedupe, post-merge_and_deploy suppression & merge card cleanup ─

test("deploy_approval goal gates dedupe per PR/thread and suppress non-prod re-asks after recent merge_and_deploy", (t) => {
  const dataDir = tmpDir(t);
  const now = Date.parse("2026-12-06T18:15:00.000Z");
  const supervisor = new FleetSupervisor({
    dataDir,
    config: { enabled: true, mode: "auto", limits: { bodyMax: 220, excerptMax: 800 } },
    now: () => now
  });

  // Baseline check: a fresh deploy_approval ask with no prior open card or merge-deploy DOES surface.
  const asksBaseline = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.fresh",
        title: "Fresh Staging Rollout",
        prRefs: ["buildbetter-app/buildbetter#10999"],
        lastUserText: "Merge PR #10999; check with me before deploying and running QA.",
        lastUserAt: "2026-12-06T10:00:00.000Z",
        lastAgentAt: "2026-12-06T12:00:00.000Z",
        lastAgentText: "PR #10999 is merged. Ready to deploy to staging and run QA — waiting for your approval to deploy."
      },
      classified: { state: "needs-human", reason: "waiting on deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#10999", state: "MERGED", mergedAt: "2026-12-06T11:00:00.000Z" },
      prUnreadable: false
    }],
    asks: asksBaseline,
    decisions: [],
    prs: new Map([["buildbetter-app/buildbetter#10999", { ref: "buildbetter-app/buildbetter#10999", state: "MERGED", mergedAt: "2026-12-06T11:00:00.000Z" }]]),
    started: now
  });
  assert.equal(asksBaseline.length, 1, "baseline deploy_approval ask should fire when no duplicate/recent merge-deploy exists");
  assert.equal(asksBaseline[0].question.meta.ownerGate, "deploy_approval");

  // Case A: duplicate deploy_approval on the same thread for #10493 is skipped
  // when a non-stale open deploy_approval ask already exists, while a separate
  // session referencing the same PR keeps its own actionable gate.
  supervisor.store.upsertQuestion({
    kind: "agent-ask",
    dedupeKey: "goal-gate:paseo:srv.10493:deploy_approval:abc",
    threadKey: "paseo:srv.10493",
    prRef: "buildbetter-app/buildbetter#10493",
    title: "Ready to deploy & QA? AI QA Video Benchmarks",
    body: "Blocked on: deploy approval",
    options: ["Deploy & QA", "Hold deploy"],
    meta: { ownerGate: "deploy_approval" }
  });
  const asksDupSameThread = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.10493",
        title: "AI QA Video Benchmarks",
        prRefs: ["buildbetter-app/buildbetter#10493"],
        lastUserText: "Ship PR #10493; check with me before deploying and running QA.",
        lastUserAt: "2026-12-06T10:00:00.000Z",
        lastAgentAt: "2026-12-06T12:00:00.000Z",
        lastAgentText: "PR #10493 is merged. Ready to deploy to staging and run QA — awaiting your approval to deploy."
      },
      classified: { state: "needs-human", reason: "waiting on deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#10493", state: "MERGED", mergedAt: "2026-12-06T11:00:00.000Z" },
      prUnreadable: false
    }],
    asks: asksDupSameThread,
    decisions: [],
    prs: new Map([["buildbetter-app/buildbetter#10493", { ref: "buildbetter-app/buildbetter#10493", state: "MERGED", mergedAt: "2026-12-06T11:00:00.000Z" }]]),
    started: now
  });
  assert.equal(asksDupSameThread.length, 0, "duplicate deploy_approval on the same thread must be suppressed");

  const asksOtherThread = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.10493b",
        title: "AI QA Video Benchmarks (second session)",
        prRefs: ["buildbetter-app/buildbetter#10493"],
        lastUserText: "Ship PR #10493; check with me before deploying and running QA.",
        lastUserAt: "2026-12-06T10:00:00.000Z",
        lastAgentAt: "2026-12-06T12:00:00.000Z",
        lastAgentText: "PR #10493 is merged. Ready to deploy to staging and run QA — awaiting your approval to deploy."
      },
      classified: { state: "needs-human", reason: "waiting on deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#10493", state: "MERGED", mergedAt: "2026-12-06T11:00:00.000Z" },
      prUnreadable: false
    }],
    asks: asksOtherThread,
    decisions: [],
    prs: new Map([["buildbetter-app/buildbetter#10493", { ref: "buildbetter-app/buildbetter#10493", state: "MERGED", mergedAt: "2026-12-06T11:00:00.000Z" }]]),
    started: now
  });
  assert.equal(asksOtherThread.length, 1, "a distinct session awaiting deploy approval for the same PR must keep its own actionable gate");

  // Case B: recent delivered owner-admin-merge-deploy authorizes non-prod staging deploy
  // on the contract and schedules continuation instead of re-asking or silently stalling.
  supervisor.store.setMode("auto");
  supervisor.store.recordAction({
    kind: "pr-admin-merge",
    playbook: "owner-admin-merge-deploy",
    threadKey: "paseo:srv.11242",
    prRef: "buildbetter-app/buildbetter#11242",
    status: "done",
    deployDeliveryStatus: "sent",
    by: "owner",
    at: "2026-12-06T18:11:54.000Z",
    reason: "Admin merged #11242"
  });
  const asks11242 = [];
  const decisions11242 = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.11242",
        kind: "paseo",
        title: "Fix onboarding flow",
        prRefs: ["buildbetter-app/buildbetter#11242"],
        lastUserText: "Merge #11242; check with me before cutting staging release and running staging QA.",
        lastUserAt: "2026-12-06T17:00:00.000Z",
        lastAgentAt: "2026-12-06T17:45:00.000Z",
        lastActivityAt: "2026-12-06T17:45:00.000Z",
        lastAgentText: "PR #11242 is merged. Should I cut staging release and deploy to staging now?"
      },
      classified: { state: "needs-human", reason: "asking for staging deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#11242", state: "MERGED", mergedAt: "2026-12-06T18:11:54.000Z" },
      prUnreadable: false
    }],
    asks: asks11242,
    decisions: decisions11242,
    prs: new Map([["buildbetter-app/buildbetter#11242", { ref: "buildbetter-app/buildbetter#11242", state: "MERGED", mergedAt: "2026-12-06T18:11:54.000Z" }]]),
    started: now
  });
  assert.equal(asks11242.length, 0, "non-prod deploy_approval right after delivered Merge & Deploy must not re-ask");
  assert.equal(supervisor.goalContracts.get("paseo:srv.11242")?.deployAuthorized, true, "contract must record non-prod deployAuthorized=true");
  assert.equal(decisions11242.some((d) => d.threadKey === "paseo:srv.11242" && d.playbook === "goal-contract-continue"), true, "authorized staging deploy must schedule continuation instead of stalling");

  // Case B2: if the post-merge deploy message FAILED delivery, keep the actionable deploy_approval gate visible!
  supervisor.store.recordAction({
    kind: "pr-merge",
    playbook: "owner-merge-deploy",
    threadKey: "paseo:srv.11243",
    prRef: "buildbetter-app/buildbetter#11243",
    status: "done",
    deployDeliveryStatus: "blocked",
    by: "owner",
    at: "2026-12-06T18:11:54.000Z",
    reason: "Merged #11243"
  });
  const asksFailedDelivery = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.11243",
        kind: "paseo",
        title: "Failed deploy ping",
        prRefs: ["buildbetter-app/buildbetter#11243"],
        lastUserText: "Merge #11243; check with me before deploying and running QA.",
        lastUserAt: "2026-12-06T17:00:00.000Z",
        lastAgentAt: "2026-12-06T17:45:00.000Z",
        lastActivityAt: "2026-12-06T17:45:00.000Z",
        lastAgentText: "PR #11243 is merged. Ready to deploy and run QA — awaiting approval."
      },
      classified: { state: "needs-human", reason: "waiting on deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#11243", state: "MERGED", mergedAt: "2026-12-06T18:11:54.000Z" },
      prUnreadable: false
    }],
    asks: asksFailedDelivery,
    decisions: [],
    prs: new Map([["buildbetter-app/buildbetter#11243", { ref: "buildbetter-app/buildbetter#11243", state: "MERGED", mergedAt: "2026-12-06T18:11:54.000Z" }]]),
    started: now
  });
  assert.equal(asksFailedDelivery.length, 1, "failed post-merge deploy delivery must keep the actionable deploy_approval gate visible");

  // Case B3: if the owner edits the goal/criteria AFTER a prior Merge & Deploy,
  // the pre-edit action must NOT re-authorize the revised goal.
  supervisor.store.recordAction({
    kind: "pr-merge",
    playbook: "owner-merge-deploy",
    threadKey: "paseo:srv.11244",
    prRef: "buildbetter-app/buildbetter#11244",
    status: "done",
    deployDeliveryStatus: "sent",
    by: "owner",
    at: "2026-12-06T18:10:00.000Z",
    reason: "Merged #11244"
  });
  supervisor.activeWork.trackWork({
    threadKey: "paseo:srv.11244",
    repo: "buildbetter-app/buildbetter",
    prRef: "buildbetter-app/buildbetter#11244",
    goal: "Merge #11244; check with me before deploying the revised staging scope and running QA.",
    doneCriteria: "Revised staging QA passes cleanly."
  });
  // `now` is 18:15:00Z, so activeWork.goalUpdatedAt (18:15:00Z) is AFTER action.at (18:10:00Z).
  const asksRevisedGoal = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.11244",
        kind: "paseo",
        title: "Revised staging scope",
        prRefs: ["buildbetter-app/buildbetter#11244"],
        lastUserText: "Merge #11244; check with me before deploying the revised staging scope and running QA.",
        lastUserAt: "2026-12-06T17:00:00.000Z",
        lastAgentAt: "2026-12-06T17:45:00.000Z",
        lastActivityAt: "2026-12-06T17:45:00.000Z",
        lastAgentText: "PR #11244 is merged. Ready to deploy revised staging scope — awaiting approval."
      },
      classified: { state: "needs-human", reason: "waiting on deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#11244", state: "MERGED", mergedAt: "2026-12-06T18:10:00.000Z" },
      prUnreadable: false
    }],
    asks: asksRevisedGoal,
    decisions: [],
    prs: new Map([["buildbetter-app/buildbetter#11244", { ref: "buildbetter-app/buildbetter#11244", state: "MERGED", mergedAt: "2026-12-06T18:10:00.000Z" }]]),
    started: now
  });
  assert.equal(asksRevisedGoal.length, 1, "a goal edited after Merge & Deploy must require fresh deploy approval");
  assert.equal(supervisor.goalContracts.get("paseo:srv.11244")?.deployAuthorized, false);

  // Case C: production deploy_approval MUST NOT be suppressed even right after Merge & Deploy.
  const asksProd = [];
  supervisor.processGoalCompletionContracts({
    items: [{
      thread: {
        key: "paseo:srv.11242prod",
        title: "Production rollout for #11242",
        prRefs: ["buildbetter-app/buildbetter#11242"],
        lastUserText: "Merge PR #11242, then deploy to production and run QA — only after my approval.",
        lastUserAt: "2026-12-06T17:00:00.000Z",
        lastAgentAt: "2026-12-06T18:12:50.000Z",
        lastAgentText: "PR #11242 is merged. Ready to deploy to production — awaiting your approval."
      },
      classified: { state: "needs-human", reason: "waiting on prod deploy approval" },
      pr: { ref: "buildbetter-app/buildbetter#11242", state: "MERGED", mergedAt: "2026-12-06T18:11:54.000Z" },
      prUnreadable: false
    }],
    asks: asksProd,
    decisions: [],
    prs: new Map([["buildbetter-app/buildbetter#11242", { ref: "buildbetter-app/buildbetter#11242", state: "MERGED", mergedAt: "2026-12-06T18:11:54.000Z" }]]),
    started: now
  });
  assert.equal(asksProd.length, 1, "production deploy_approval must stay owner-gated even after Merge & Deploy");
  assert.equal(asksProd[0].question.meta.requiresProdDeploy, "true");
});

test("openMergeQuestionsFor catches merge-only agent asks even when card.prRef was hidden, without closing deploy/QA asks", (t) => {
  const dataDir = tmpDir(t);
  const supervisor = new FleetSupervisor({ dataDir, config: { enabled: true } });

  const qMergeAsk = supervisor.store.upsertQuestion({
    kind: "agent-ask",
    dedupeKey: "merge-ask-1",
    threadKey: "paseo:srv.m1",
    prRef: "acme/app#55",
    title: "PR #55 ready to merge — approve and merge?",
    body: "CI green.",
    options: ["Approve and merge", "Hold"]
  });
  const qDeployAsk = supervisor.store.upsertQuestion({
    kind: "agent-ask",
    dedupeKey: "deploy-ask-1",
    threadKey: "paseo:srv.m2",
    prRef: "acme/app#55",
    title: "Ready to deploy to production & QA? PR #55",
    body: "Awaiting prod deploy sign-off.",
    options: ["Deploy to production & QA", "Hold deploy"]
  });

  // Simulate hideSettledPr having stripped card.prRef to null on both cards.
  const cards = [
    { id: qMergeAsk.id, questionId: qMergeAsk.id, kind: "question", prRef: null, primaryAction: { op: "answer", value: "Approve and merge" } },
    { id: qDeployAsk.id, questionId: qDeployAsk.id, kind: "question", prRef: null, primaryAction: { op: "answer", value: "Deploy to production & QA" } }
  ];
  const found = supervisor.openMergeQuestionsFor("acme/app#55", cards).map((q) => q.id);
  assert.deepEqual(found, [qMergeAsk.id]);
});

test("isSafeReadOnlyCommand covers routine git/gh inspection commands (for-each-ref, worktree list, ls-remote, branch --list, tag --contains, fetch --tags, gh release view) and top-level bash -lc wrappers", () => {
  assert.equal(
    isSafeReadOnlyCommand("ls /home/dev/wt | grep -i -E 'mcp|settings|auth' ; echo ---; git for-each-ref --sort=-committerdate --format='%(committerdate:short) %(refname:short)' refs/heads | grep -i -E 'mcp|developer' | head -15; echo ---; gh pr list --search \"MCP settings in:title\" --state all --limit 10 2>/dev/null"),
    true
  );
  assert.equal(
    isSafeReadOnlyCommand("git show -s --format='%h %ci %s' 7e2100bee6f; git tag --contains 7e2100bee6f 2>/dev/null | sort -V | head -3; git fetch -q --tags origin 2>/dev/null; git tag --contains 7e2100bee6f | sort -V | head -3"),
    true
  );
  assert.equal(
    isSafeReadOnlyCommand("git fetch origin --quiet 2>&1 | tail -2; git branch -a --list '*oauth*' '*browser*' 2>/dev/null | head -30; git worktree list | head -50"),
    true
  );
  assert.equal(
    isSafeReadOnlyCommand("/bin/bash -lc 'gh release view staging/v1.330.0-rc.0 --json tagName,targetCommitish,publishedAt,isPrerelease,url,body'"),
    true
  );
  assert.equal(
    isSafeReadOnlyCommand(`/bin/bash -lc "git ls-remote --tags origin 'refs/tags/staging/v1.330.0-rc.0' 'refs/tags/production/v1.329.0'"`),
    true
  );
  assert.equal(isSafeReadOnlyCommand("gh release list --limit 5"), true);

  // Mutations and breakouts remain strictly blocked
  assert.equal(isSafeReadOnlyCommand("git worktree remove /tmp/foo"), false);
  assert.equal(isSafeReadOnlyCommand("git worktree add /tmp/foo main"), false);
  assert.equal(isSafeReadOnlyCommand("git ls-remote --tags https://evil.example/repo.git"), false);
  assert.equal(isSafeReadOnlyCommand("git ls-remote --upload-pack=evil origin"), false);
  assert.equal(isSafeReadOnlyCommand("git tag v1.2.3"), false);
  assert.equal(isSafeReadOnlyCommand("git tag --contains abc123 v1.2.3"), false);
  assert.equal(isSafeReadOnlyCommand("gh release delete v1.0.0"), false);
  assert.equal(isSafeReadOnlyCommand("/bin/bash -lc 'ls' && rm -rf /tmp/x"), false);
  assert.equal(isSafeReadOnlyCommand("git branch new-branch"), false);
});

test("passive completed notices expire after 2 hours while real owner asks keep 24-hour TTL", async (t) => {
  const { FleetStore } = await import("../src/fleet/store.js");
  const dataDir = tmpDir(t);
  let now = Date.parse("2026-12-07T10:00:00Z");
  const store = new FleetStore({ dir: dataDir, now: () => now });

  const completed = store.upsertQuestion({
    dedupeKey: "completed:paseo:srv.done1",
    kind: "completed",
    threadKey: "paseo:srv.done1",
    title: "Finished: staging check",
    body: "Completed cleanly.",
    options: ["Got it"]
  });
  const realAsk = store.upsertQuestion({
    dedupeKey: "agent-ask:paseo:srv.ask1",
    kind: "agent-ask",
    threadKey: "paseo:srv.ask1",
    title: "Approve production deploy?",
    body: "Waiting for your go-ahead.",
    options: ["Approve", "Hold"]
  });

  // 2h + 1min later: passive completed notice expires; real owner ask stays open
  now += (2 * 60 + 1) * 60 * 1000;
  const openIds = store.openQuestions().map((q) => q.id);
  assert.equal(openIds.includes(completed.id), false, "passive completed notice should expire after 2h");
  assert.equal(openIds.includes(realAsk.id), true, "real owner ask must stay open for 24h");
});
