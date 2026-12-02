import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  OwnerPrecedentStore,
  analyzePrecedentConsensus,
  checkHardRedLine
} from "../src/fleet/precedent-memory.js";
import { buildSupervisorCard, extractExplicitQuestionPrRef } from "../src/fleet/cards.js";
import { defaultPreferences, normalizePreferences } from "../src/fleet/preferences.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { renderAdvancedWizard, SETUP_FIELDS } from "../src/setup-wizard.js";

function tmpDir(prefix = "openagi-autonomy-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockDecisionsFetch(probsByName) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      answers: Object.entries(probsByName).map(([name, probability]) => ({ name, probability }))
    })
  });
}

test("setMode('auto') and POST /fleet/api/mode sync preferences.autoApprove to true unless opted out", async () => {
  const dir = tmpDir("openagi-mode-sync-");
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { enabled: false, mode: "observe", paseo: { enabled: false }, storage: { enabled: false } },
      skip: { github: true, bb3: true, lb: true, localVerify: true }
    });
    await sup.updatePreferences({ autoApprove: false });
    assert.equal(sup.store.preferences().autoApprove, false);

    // Switching to propose keeps autoApprove as-is.
    sup.setMode("propose");
    assert.equal(sup.store.preferences().autoApprove, false);

    // Switching to auto via route syncs autoApprove back to true so "Auto" is never silently split.
    const route = createFleetRoute({ supervisor: sup, dataDir: dir });
    const res = await route(
      "POST",
      "/fleet/api/mode",
      new URL("http://127.0.0.1/fleet/api/mode"),
      async () => ({ mode: "auto" })
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, "auto");
    assert.equal(res.body.preferences.autoApprove, true);
    assert.equal(sup.store.preferences().autoApprove, true);

    // Explicit opt-out keeps autoApprove false if caller requests it.
    await sup.updatePreferences({ autoApprove: false });
    sup.setMode("auto", { syncAutoApprove: false });
    assert.equal(sup.store.preferences().autoApprove, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("onboarding exposes OPENAGI_FLEET_MODE and OPENAGI_SUPERVISOR_AUTO_APPROVE with autoApprove default true", () => {
  assert.ok(SETUP_FIELDS.includes("OPENAGI_FLEET_MODE"));
  assert.ok(SETUP_FIELDS.includes("OPENAGI_SUPERVISOR_AUTO_APPROVE"));

  assert.equal(defaultPreferences({}).autoApprove, true);
  assert.equal(defaultPreferences({ OPENAGI_SUPERVISOR_AUTO_APPROVE: "true" }).autoApprove, true);
  assert.equal(defaultPreferences({ OPENAGI_SUPERVISOR_AUTO_APPROVE: "false" }).autoApprove, false);
  assert.equal(defaultPreferences({ OPENAGI_SUPERVISOR_AUTO_APPROVE: "0" }).autoApprove, false);

  const html = renderAdvancedWizard({});
  assert.match(html, /name="OPENAGI_FLEET_MODE"/);
  assert.match(html, /name="OPENAGI_SUPERVISOR_AUTO_APPROVE"/);
  assert.match(html, /Supervisor autonomy/i);
});

test("checkHardRedLine blocks database volume deletion even when disk cleanup precedents exist", () => {
  const red = checkHardRedLine({
    kind: "agent-ask",
    title: "repo #6896: delete the database volume?",
    options: ["yes, delete it", "no, keep it"]
  });
  assert.equal(red.blocked, true);
  assert.equal(red.id, "destructive_delete");
});

test("analyzePrecedentConsensus distinguishes unanimous history from split history and prior vetoes", () => {
  const consistent = analyzePrecedentConsensus(
    [
      { precedent: { answer: "prune Docker build cache", approvalCount: 3 } },
      { precedent: { answer: "prune Docker build cache", approvalCount: 2 } }
    ],
    [],
    "disk cleanup"
  );
  assert.equal(consistent.consistent, true);
  assert.equal(consistent.conflicting, false);
  assert.equal(consistent.dominantShare, 1);

  const split = analyzePrecedentConsensus(
    [
      { precedent: { answer: "yes", approvalCount: 2 } },
      { precedent: { answer: "no", approvalCount: 2 } }
    ],
    [],
    "staging sync"
  );
  assert.equal(split.consistent, false);
  assert.equal(split.conflicting, true);
  assert.equal(split.dominantShare, 0.5);

  const vetoed = analyzePrecedentConsensus(
    [{ precedent: { answer: "keep going", approvalCount: 3 } }],
    [{ patternSummary: "CI red stuck retry build", ownerRule: "keep going", vetoCount: 1 }],
    "CI red stuck retry build"
  );
  assert.equal(vetoed.conflicting, true);
  assert.equal(vetoed.hasMatchingVeto, true);
});

test("precedent engine maps consistent historical decisions onto differently phrased options and supports stuck questions", async () => {
  const dir = tmpDir("openagi-prec-sem-");
  try {
    const store = new OwnerPrecedentStore({ dir });
    store.recordOwnerDecision({
      question: {
        kind: "agent-ask",
        title: "repo #6896: choose runner disk cleanup",
        body: "Runner disk fell below 50 GiB free; choose cleanup to unblock verification."
      },
      answer: "prune Docker volumes",
      repo: "acme/app"
    });
    store.recordOwnerDecision({
      question: {
        kind: "stuck",
        title: "#10400 stuck. CI red: verification-certificate. Help?",
        body: "Verification failed once on transient runner load."
      },
      answer: "keep going",
      repo: "acme/app"
    });

    // Differently phrased option on a new disk-cleanup question resolves semantically.
    const sem = await store.evaluateCandidate(
      {
        question: {
          id: "q_disk_2",
          kind: "agent-ask",
          title: "repo #10460: approve runner disk cleanup and queue?",
          body: "Runner disk fell below 50 GiB free; prune disposable build caches to unblock verification.",
          options: ["clean cache and queue", "hold", "open thread"]
        },
        pr: { repo: "acme/app" },
        activeGoal: { goal: "Get PR #10460 verified and ready" }
      },
      {
        decisionsConfig: { apiKey: "sk-test-valid-key-1234567890" },
        fetchImpl: mockDecisionsFetch({
          opt_0_matches_precedent: 0.94,
          opt_1_matches_precedent: 0.05,
          crosses_red_line: 0.02,
          requires_owner_judgment: 0.04
        })
      }
    );
    assert.equal(sem.matched, true);
    assert.equal(sem.source, "decisions-precedent-semantic");
    assert.equal(sem.answer, "clean cache and queue");

    // Stuck question matches exact "keep going" precedent.
    const stuck = await store.evaluateCandidate(
      {
        question: {
          id: "q_stuck_1",
          kind: "stuck",
          title: "#10431 stuck. CI red: verification-certificate. Help?",
          body: "Verification failed on transient runner load.",
          options: ["keep going", "stop"]
        },
        pr: { repo: "acme/app" }
      },
      {
        decisionsConfig: { apiKey: "sk-test-valid-key-1234567890" },
        fetchImpl: mockDecisionsFetch({
          matches_precedent: 0.95,
          crosses_red_line: 0.01
        })
      }
    );
    assert.equal(stuck.matched, true);
    assert.equal(stuck.answer, "keep going");

    // Split history refuses to guess and never calls /v1/decisions.
    store.recordOwnerDecision({
      question: {
        kind: "agent-ask",
        title: "acme workspace: allow one-page staging sync?",
        body: "Allow staging sync test record on org 1."
      },
      answer: "yes",
      repo: "acme/app"
    });
    store.recordOwnerDecision({
      question: {
        kind: "agent-ask",
        title: "acme workspace: allow one-page staging sync on org 2?",
        body: "Allow staging sync test record on org 2."
      },
      answer: "no",
      repo: "acme/app"
    });
    let fetchCalled = false;
    const conflicted = await store.evaluateCandidate(
      {
        question: {
          id: "q_split",
          kind: "agent-ask",
          title: "acme workspace: allow one-page staging sync on org 3?",
          body: "Allow staging sync test record on org 3.",
          options: ["yes", "no"]
        },
        pr: { repo: "acme/app" }
      },
      {
        decisionsConfig: { apiKey: "sk-test-valid-key-1234567890" },
        fetchImpl: async () => {
          fetchCalled = true;
          return { ok: true, status: 200, json: async () => ({ output: [] }) };
        }
      }
    );
    assert.equal(conflicted.matched, false);
    assert.equal(conflicted.conflicting ?? conflicted.conflicted, true);
    assert.equal(fetchCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("owner reviewer policy auto-unblocks pure non-author reviewer asks, never merges", async () => {
  const dir = tmpDir("openagi-reviewer-policy-");
  try {
    const store = new OwnerPrecedentStore({ dir });
    const adminPrefs = normalizePreferences({ allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" });

    // Pure non-author identity / reviewer blocker (no merge ask) auto-unblocks.
    const unblock = await store.evaluateCandidate({
      question: {
        id: "q_rev_1",
        kind: "agent-ask",
        title: "recorder #448: configure a non-author identity?",
        body: "Branch protection requires a non-author review before PR approval.",
        options: ["configure identity", "hold", "open thread"]
      },
      preferences: adminPrefs
    });
    assert.equal(unblock.matched, true);
    assert.equal(unblock.source, "owner-reviewer-policy");
    assert.equal(unblock.action, "nudge");
    assert.match(unblock.directive, /owner is the PR reviewer/i);
    assert.match(unblock.directive, /do not merge without explicit owner approval/i);

    // Asking for reviewer AND merge/release stays blocked by Hard Red Line (never auto-merged).
    const mergeAsk = await store.evaluateCandidate({
      question: {
        id: "q_rev_merge",
        kind: "agent-ask",
        title: "acme #10523: choose reviewer and release",
        body: "PR #10523 passes all checks. Who should review and should it merge?",
        options: ["request Alex; approve merge/release", "name another reviewer", "review only; hold merge"]
      },
      preferences: adminPrefs
    });
    assert.equal(mergeAsk.matched, false);
    assert.equal(mergeAsk.hardRedLine?.id, "pr_merge");

    // When allowAdminMergeOnOwnerApproval is false, pure reviewer ask is NOT auto-unblocked.
    const manualPrefs = normalizePreferences({ allowAdminMergeOnOwnerApproval: false, mergePolicy: "manual_confirm" });
    const manualRes = await store.evaluateCandidate(
      {
        question: {
          id: "q_rev_2",
          kind: "agent-ask",
          title: "recorder #448: configure a non-author identity?",
          body: "Branch protection requires a non-author review.",
          options: ["configure identity", "hold"]
        },
        preferences: manualPrefs
      },
      { decisionsConfig: { enabled: false } }
    );
    assert.equal(manualRes.matched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSupervisorCard overrides stale merged branch PR with explicit title PR and marks adminMergeEligible", () => {
  assert.equal(
    extractExplicitQuestionPrRef({ title: "acme #10523: choose reviewer and release" }, "org/acme"),
    "org/acme#10523"
  );

  const staleMergedPr = {
    ref: "org/acme#7913",
    url: "https://github.com/org/acme/pull/7913",
    state: "MERGED",
    isDraft: false,
    title: "Old merged PR from two months ago",
    ci: { state: "SUCCESS", failing: [], pending: [] }
  };
  const livePr10523 = {
    ref: "org/acme#10523",
    url: "https://github.com/org/acme/pull/10523",
    state: "OPEN",
    isDraft: false,
    title: "Current PR ready for review",
    head: "ab646ba98fc",
    mergeState: "BLOCKED",
    reviewDecision: "REVIEW_REQUIRED",
    ci: { state: "SUCCESS", failing: [], pending: [] }
  };
  const question = {
    id: "fq_10523",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv_1.agent_1",
    prRef: "org/acme#7913",
    title: "acme #10523: choose reviewer and release",
    body: "PR #10523 at ab646ba98fc passes all checks and needs review/merge approval.",
    options: ["request Alex; approve merge/release", "name another reviewer", "review only; hold merge"],
    createdAt: "2026-12-02T05:11:00.000Z"
  };
  const row = {
    key: "paseo:srv_1.agent_1",
    repo: "org/acme",
    pr: staleMergedPr
  };
  const prsByKey = new Map([
    ["org/acme#7913", staleMergedPr],
    ["org/acme#10523", livePr10523],
    ["paseo:srv_1.agent_1", staleMergedPr]
  ]);
  const rowsByKey = new Map([["paseo:srv_1.agent_1", row]]);

  const adminPrefs = normalizePreferences({ allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" });
  const card = buildSupervisorCard(question, { rowsByKey, prsByKey, prefs: adminPrefs });
  assert.equal(card.prRef, "org/acme#10523");
  assert.equal(card.prUrl, "https://github.com/org/acme/pull/10523");
  assert.equal(card.adminMergeEligible, true);

  // Disabled when admin merge policy is off.
  const manualPrefs = normalizePreferences({ allowAdminMergeOnOwnerApproval: false, mergePolicy: "manual_confirm" });
  const manualCard = buildSupervisorCard(question, { rowsByKey, prsByKey, prefs: manualPrefs });
  assert.equal(manualCard.adminMergeEligible, false);

  // Disabled when CI is failing.
  const failingPr = { ...livePr10523, ci: { state: "FAILURE", failing: ["test"], pending: [] } };
  const failingCard = buildSupervisorCard(question, {
    rowsByKey,
    prsByKey: new Map([["org/acme#10523", failingPr]]),
    prefs: adminPrefs
  });
  assert.equal(failingCard.adminMergeEligible, false);
});

test("supervisor auto tick re-evaluates existing open non-merge reviewer ask using owner reviewer policy", async () => {
  const dir = tmpDir("openagi-open-reeval-");
  try {
    const sentMessages = [];
    const thread = {
      key: "paseo:srv_local.agent_448",
      kind: "paseo",
      title: "recorder #448",
      repo: "org/recorder",
      branch: "fix/pr-448",
      prRefs: ["org/recorder#448"],
      agentStatus: "idle",
      lastAgentAt: "2026-12-02T14:00:00.000Z",
      lastAgentText: "Branch protection requires a non-author review. Configure a non-author identity?",
      meta: { isLocalHost: true, paseoServerId: "srv_local", paseoAgentId: "agent_448" }
    };
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: {
        enabled: false,
        mode: "auto",
        decisions: { enabled: false },
        review: { enabled: false },
        storage: { enabled: false },
        paseo: { enabled: true, only: true }
      },
      skip: { github: true, bb3: true, lb: true, localVerify: true },
      deps: {
        listPaseoThreads: async () => [thread],
        executor: {
          deliver: async ({ thread: t, message, ownerChoice }) => {
            sentMessages.push({ key: t.key, msg: message, ownerChoice });
            return { status: "sent", route: "paseo-send", detail: "delivered" };
          }
        }
      }
    });
    await sup.updatePreferences({ allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" });
    const q = sup.store.upsertQuestion({
      kind: "agent-ask",
      dedupeKey: "agent-ask:paseo:srv_local.agent_448:rev",
      threadKey: thread.key,
      prRef: "org/recorder#448",
      title: "recorder #448: configure a non-author identity?",
      body: "Branch protection requires a non-author review.",
      options: ["configure identity", "hold", "open thread"]
    });
    assert.equal(sup.store.question(q.id).status, "open");

    await sup.tick({ reason: "test" });

    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].msg, /owner is the PR reviewer/i);
    // Deliver full directive as ownerChoice (never synthetic "owner policy") so
    // Paseo permission-card answers convey the complete reviewer policy.
    assert.match(sentMessages[0].ownerChoice ?? "", /owner is the PR reviewer/i);
    assert.match(sentMessages[0].ownerChoice ?? "", /do not merge without explicit owner approval/i);
    assert.notEqual(sentMessages[0].ownerChoice, "owner policy");
    assert.equal(sup.store.question(q.id).status, "answered");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("open-question precedent re-evaluation caps attempted evaluations at 3 per tick and rotates backlog", async () => {
  const dir = tmpDir("openagi-reeval-cap-");
  let nowMs = Date.parse("2026-12-02T16:00:00.000Z");
  try {
    const threads = [];
    for (let i = 1; i <= 8; i += 1) {
      threads.push({
        key: `paseo:srv_local.agent_${i}`,
        kind: "paseo",
        title: `Task ${i}`,
        repo: "org/app",
        branch: `feat/task-${i}`,
        agentStatus: "idle",
        lastAgentAt: "2026-12-02T15:00:00.000Z",
        lastAgentText: `Question ${i}: should we pick option A or B?`,
        meta: { isLocalHost: true, paseoServerId: "srv_local", paseoAgentId: `agent_${i}` }
      });
    }
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: {
        enabled: false,
        mode: "auto",
        decisions: { enabled: false },
        review: { enabled: false },
        storage: { enabled: false },
        paseo: { enabled: true, only: true }
      },
      skip: { github: true, bb3: true, lb: true, localVerify: true },
      deps: {
        now: () => nowMs,
        listPaseoThreads: async () => threads,
        executor: { deliver: async () => ({ status: "sent", route: "paseo-send" }) }
      }
    });
    for (let i = 1; i <= 8; i += 1) {
      sup.store.upsertQuestion({
        kind: "agent-ask",
        dedupeKey: `agent-ask:paseo:srv_local.agent_${i}:q`,
        threadKey: `paseo:srv_local.agent_${i}`,
        title: `Task ${i}: pick option A or B?`,
        body: `Need choice for task ${i}.`,
        options: ["Option A", "Option B"]
      });
    }
    const evaluatedIds = [];
    sup.precedentMemory.evaluateCandidate = async ({ question }) => {
      if (question?.id) evaluatedIds.push(question.id);
      return { matched: false };
    };

    await sup.tick({ reason: "cap-tick-1" });
    assert.equal(evaluatedIds.length, 3, "must cap attempted evaluations at 3 per tick even when none match");

    nowMs += 60_000;
    await sup.tick({ reason: "cap-tick-2" });
    assert.equal(evaluatedIds.length, 6, "second tick evaluates at most 3 more questions");
    assert.equal(new Set(evaluatedIds).size, 6, "second tick rotates to previously unevaluated open questions");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("open-question precedent re-evaluation settles obsolete merged-PR asks before sending any answer", async () => {
  const dir = tmpDir("openagi-reeval-settled-");
  try {
    const sentMessages = [];
    const thread = {
      key: "paseo:srv_local.agent_448_merged",
      kind: "paseo",
      title: "recorder #448",
      repo: "org/recorder",
      branch: "fix/pr-448",
      prRefs: ["org/recorder#448"],
      agentStatus: "idle",
      lastAgentAt: "2026-12-02T14:00:00.000Z",
      lastAgentText: "PR #448 merged and completed.",
      meta: { isLocalHost: true, paseoServerId: "srv_local", paseoAgentId: "agent_448_merged" }
    };
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: {
        enabled: false,
        mode: "auto",
        decisions: { enabled: false },
        review: { enabled: false },
        storage: { enabled: false },
        paseo: { enabled: true, only: true }
      },
      skip: { github: false, bb3: true, lb: true, localVerify: true },
      deps: {
        listPaseoThreads: async () => [thread],
        fetchPrStates: async () => new Map([
          ["org/recorder#448", {
            ref: "org/recorder#448",
            state: "MERGED",
            mergedAt: "2026-12-02T15:30:00.000Z",
            headOid: "abc1234",
            ci: { state: "SUCCESS", failing: [], pending: [] }
          }]
        ]),
        executor: {
          deliver: async ({ thread: t, message }) => {
            sentMessages.push({ key: t.key, msg: message });
            return { status: "sent", route: "paseo-send", detail: "delivered" };
          }
        }
      }
    });
    await sup.updatePreferences({ allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" });
    const q = sup.store.upsertQuestion({
      kind: "agent-ask",
      dedupeKey: "agent-ask:paseo:srv_local.agent_448_merged:rev",
      threadKey: thread.key,
      prRef: "org/recorder#448",
      title: "recorder #448: configure a non-author identity?",
      body: "Branch protection requires a non-author review.",
      options: ["configure identity", "hold", "open thread"]
    });

    await sup.tick({ reason: "settled-check" });

    assert.equal(sentMessages.length, 0, "must not deliver an answer for an already-merged PR");
    assert.equal(sup.store.question(q.id).status, "resolved");
    assert.match(sup.store.question(q.id).resolveReason ?? "", /#448 merged/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
