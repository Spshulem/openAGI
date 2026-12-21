import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyPreferencePatch,
  buildProgressivePreferenceCards,
  defaultPreferences,
  normalizePreferences,
  recordAutonomousSliceAction,
  recordPreferenceSignal,
  syncLearnedMergeHabitsToPreferences,
  vetoAutonomousAction
} from "../src/fleet/preferences.js";
import {
  HistoryPrecedentMiner,
  mineOwnerDecisionHistory
} from "../src/fleet/history-precedent-miner.js";
import { buildAutonomySummary, buildSupervisorCard } from "../src/fleet/cards.js";
import { executeSafePrMerge } from "../src/fleet/intent-resolver.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function makeTempDir(t, prefix = "openagi-v103-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("mineOwnerDecisionHistory dynamically learns admin-merge habit from OpenAGI actions and deduplicates by PR", (t) => {
  const dataDir = makeTempDir(t);
  const fleetDir = path.join(dataDir, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true });

  // Same PR recorded in both actions.jsonl and card-act-idempotency.json must count once.
  fs.writeFileSync(
    path.join(fleetDir, "actions.jsonl"),
    [
      JSON.stringify({ id: "a1", kind: "pr-admin-merge", playbook: "owner-admin-merge", prRef: "acme/app#101", status: "done" }),
      JSON.stringify({ id: "a2", kind: "pr-admin-merge", playbook: "owner-admin-merge", prRef: "acme/app#102", status: "done" }),
      JSON.stringify({ id: "a3", kind: "pr-admin-merge", playbook: "owner-admin-merge", prRef: "acme/app#103", status: "blocked" })
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(fleetDir, "card-act-idempotency.json"),
    JSON.stringify({
      entries: [
        { key: "k1", body: { result: { ok: true, kind: "admin_merge", prRef: "acme/app#101" } } },
        { key: "k2", body: { result: { ok: true, kind: "reply", question: { id: "q3", prRef: "acme/app#104", answer: "Admin merge" } } } }
      ]
    })
  );

  const mined = mineOwnerDecisionHistory({ dataDir });
  assert.equal(mined.adminMergeSessions.size, 3, "should count 3 distinct PRs (#101, #102, #104), ignoring blocked #103 and deduping #101");
  assert.equal(mined.adminMergeVetoes, 0);

  const miner = new HistoryPrecedentMiner({ dir: fleetDir });
  const precedentStore = { state: { precedents: [] }, _save() {} };
  const result = miner.mine({
    homeDir: dataDir,
    codexHome: path.join(dataDir, "no-codex"),
    claudeHome: path.join(dataDir, "no-claude"),
    dataDir,
    precedentStore
  });
  const habit = result.habits.find((h) => h.id === "mined_owner_is_reviewer_and_admin_merge");
  assert.ok(habit, "must dynamically learn mined_owner_is_reviewer_and_admin_merge from OpenAGI owner decisions");
  assert.equal(habit.sessionCount, 3);
  assert.equal(precedentStore.state.precedents.length, 1);
});

test("dynamic admin-merge streak progresses from manual_confirm -> admin_when_owner_approves -> auto_admin_when_green and respects vetoes", () => {
  const now = Date.parse("2026-12-06T06:00:00.000Z");
  let prefs = defaultPreferences();

  // 2 distinct admin merges with 0 vetoes -> dynamically offers "Remember Admin merge on your PR approvals?"
  prefs = recordPreferenceSignal(prefs, { type: "admin_merge", prRef: "acme/app#1", now });
  prefs = recordPreferenceSignal(prefs, { type: "admin_merge", prRef: "acme/app#1", now }); // duplicate PR must not double-count
  assert.equal(prefs.streaks.adminMergeReviewWaiver.approvals, 1);
  prefs = recordPreferenceSignal(prefs, { type: "admin_merge", prRef: "acme/app#2", now });
  assert.equal(prefs.streaks.adminMergeReviewWaiver.approvals, 2);

  let cards = buildProgressivePreferenceCards(prefs, { now });
  const rememberCard = cards.find((c) => c.id === "pref:merge:admin_when_owner_approves");
  assert.ok(rememberCard, "must dynamically offer remembering admin merge after 2 consistent approvals");

  // Owner opts in -> allowAdminMergeOnOwnerApproval becomes true
  prefs = applyPreferencePatch(prefs, { choice: "mergePolicy:admin_when_owner_approves" }, { now });
  assert.equal(prefs.mergePolicy, "admin_when_owner_approves");
  assert.equal(prefs.allowAdminMergeOnOwnerApproval, true);

  // 3rd consistent admin merge -> dynamically offers auto_admin_when_green
  prefs = recordPreferenceSignal(prefs, { type: "answer", question: { id: "q3", prRef: "acme/app#3", title: "acme #3: authorize merge after review?" }, answer: "Admin merge", now });
  assert.equal(prefs.streaks.adminMergeReviewWaiver.approvals, 3);
  cards = buildProgressivePreferenceCards(prefs, { now });
  const autoCard = cards.find((c) => c.id === "pref:merge:auto_admin_when_green");
  assert.ok(autoCard, "must dynamically offer auto_admin_when_green after 3 consistent approvals");

  // Owner opts into auto_admin_when_green, then reverting to manual_confirm via choice clears allowAdminMergeOnOwnerApproval
  prefs = applyPreferencePatch(prefs, { choice: "mergePolicy:auto_admin_when_green" }, { now });
  assert.equal(prefs.mergePolicy, "auto_admin_when_green");
  assert.equal(prefs.allowAdminMergeOnOwnerApproval, true);
  const revertedChoice = applyPreferencePatch(prefs, { choice: "mergePolicy:manual_confirm" }, { now });
  assert.equal(revertedChoice.mergePolicy, "manual_confirm");
  assert.equal(revertedChoice.allowAdminMergeOnOwnerApproval, false);

  // Explicit veto / Hold merge immediately reverts to admin_when_owner_approves and suppresses re-offering
  prefs = recordPreferenceSignal(prefs, {
    type: "answer",
    question: { id: "q4", prRef: "acme/app#4", title: "acme #4: authorize merge after review?" },
    answer: "Hold merge",
    now
  });
  assert.equal(prefs.mergePolicy, "admin_when_owner_approves");
  assert.equal(prefs.streaks.adminMergeReviewWaiver.approvals, 0);
  assert.equal(prefs.streaks.adminMergeReviewWaiver.vetoes, 1);

  // Syncing mined habits must NEVER override an explicit owner veto
  const synced = syncLearnedMergeHabitsToPreferences(prefs, {
    minedHabits: [{ id: "mined_owner_is_reviewer_and_admin_merge", sessionCount: 10 }]
  });
  assert.equal(synced.updated, false);
  assert.equal(synced.prefs.streaks.adminMergeReviewWaiver.approvals, 0);
});

test("buildSupervisorCard marks review-wait agent-ask for live admin inspection under auto_admin_when_green and executeSafePrMerge waives REVIEW_REQUIRED", async () => {
  const prefs = normalizePreferences({ mergePolicy: "auto_admin_when_green" });
  assert.equal(prefs.allowAdminMergeOnOwnerApproval, true);

  const card = buildSupervisorCard(
    {
      id: "fq_11137",
      kind: "agent-ask",
      status: "open",
      threadKey: "paseo:srv1.t1",
      prRef: "buildbetter-app/buildbetter#11137",
      title: "buildbetter #11137: authorize merge after review?",
      body: "PR #11137 has green CI and waits only on Nikhil's review. Authorize merge after approval?",
      options: ["authorize after approval", "hold merge"],
      createdAt: "2026-12-06T05:00:00.000Z"
    },
    {
      prefs,
      prsByKey: new Map([["buildbetter-app/buildbetter#11137", {
        ref: "buildbetter-app/buildbetter#11137",
        repo: "buildbetter-app/buildbetter",
        number: 11137,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeState: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        headSha: "abc1234def5678",
        ci: { state: "SUCCESS", checks: [] }
      }]]),
      now: Date.parse("2026-12-06T05:10:00.000Z")
    }
  );
  assert.equal(card.adminMergeCandidate, true);
  assert.equal(card.adminMergeEligible, false, "a snapshot is not a live preflight");

  // Verify executeSafePrMerge accepts mergePolicy: "auto_admin_when_green" and runs --admin after live preflight
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const commands = [];
  const fakeRun = async (_bin, args) => {
    commands.push(args.join(" "));
    const [a, b] = args;
    if (a === "pr" && b === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
          reviewDecision: "REVIEW_REQUIRED",
          headRefOid: SHA,
          baseRefName: "main",
          statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }]
        }),
        stderr: ""
      };
    }
    if (a === "pr" && b === "checks") {
      return { code: 0, stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
    }
    if (a === "api" && b === "graphql" && String(args[3] ?? "").includes("branchProtectionRule")) {
      return { code: 0, stdout: JSON.stringify({ data: { repository: { ref: { branchProtectionRule: { requiresDeployments: false, requiredDeploymentEnvironments: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "graphql") {
      return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "user") return { code: 0, stdout: "Spshulem\n", stderr: "" };
    const page = Number(/[?&]page=(\d+)/.exec(b ?? "")?.[1] ?? 0);
    if (a === "api" && /\/rules\/branches\//.test(b)) {
      const rules = [
        { type: "pull_request", parameters: { required_approving_review_count: 1 } },
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }] } }
      ];
      return { code: 0, stdout: JSON.stringify(page === 1 ? rules : []), stderr: "" };
    }
    if (a === "api" && /\/compare\//.test(b)) {
      return { code: 0, stdout: JSON.stringify({ status: "ahead", ahead_by: 1, behind_by: 0 }), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/check-runs/.test(b)) {
      const runs = [{ id: 1, name: "test", status: "completed", conclusion: "success", app: { id: 15368 } }];
      return { code: 0, stdout: JSON.stringify({ total_count: runs.length, check_runs: page === 1 ? runs : [] }), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/status/.test(b)) {
      return { code: 0, stdout: JSON.stringify({ state: "success", statuses: [] }), stderr: "" };
    }
    if (a === "api" && /\/branches\/[^/]+\/protection/.test(b)) {
      return { code: 1, stdout: "", stderr: "gh: Branch not protected (HTTP 404)" };
    }
    if (a === "api" && /\/pulls\/\d+\/commits/.test(b)) {
      const commits = [{ sha: SHA, commit: { verification: { verified: true, reason: "valid" } } }];
      return { code: 0, stdout: JSON.stringify(page === 1 ? commits : []), stderr: "" };
    }
    if (a === "pr" && b === "merge") {
      return { code: 0, stdout: "Merged via admin", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };
  const out = await executeSafePrMerge({
    prRef: "acme/webapp#11137",
    expectedHeadSha: SHA,
    mergePolicy: "auto_admin_when_green",
    run: fakeRun
  });
  assert.equal(out.status, "merged");
  assert.equal(out.adminMerged, true);
  assert.ok(commands.some((c) => c.includes("pr merge") && c.includes("--admin")));
});

test("explicit negative admin-merge phrases veto instead of approving, and auto_admin_when_green actions are vetoable", () => {
  const now = Date.parse("2026-12-06T06:30:00.000Z");
  let prefs = normalizePreferences({ mergePolicy: "auto_admin_when_green" });

  // "Do not admin merge", "Never admin merge", and "Do not waive required review" must all hit the veto branch.
  for (const negPhrase of ["Do not admin merge", "Never admin merge", "Do not waive required review"]) {
    let p = normalizePreferences({ mergePolicy: "auto_admin_when_green" });
    p = recordPreferenceSignal(p, {
      type: "answer",
      question: { id: "q_neg", prRef: "acme/app#55", title: "acme #55: authorize merge after review?" },
      answer: negPhrase,
      now
    });
    assert.equal(p.mergePolicy, "admin_when_owner_approves", `expected veto downgrade for "${negPhrase}"`);
    assert.equal(p.streaks.adminMergeReviewWaiver.approvals, 0, `expected 0 approvals for "${negPhrase}"`);
    assert.equal(p.streaks.adminMergeReviewWaiver.vetoes, 1, `expected 1 veto for "${negPhrase}"`);
  }
  prefs = recordPreferenceSignal(prefs, {
    type: "answer",
    question: { id: "q_neg", prRef: "acme/app#55", title: "acme #55: authorize merge after review?" },
    answer: "Do not admin merge",
    now
  });
  assert.equal(prefs.mergePolicy, "admin_when_owner_approves");
  assert.equal(prefs.streaks.adminMergeReviewWaiver.approvals, 0);
  assert.equal(prefs.streaks.adminMergeReviewWaiver.vetoes, 1);

  // Recording an auto_admin_when_green autonomous action marks it canVeto: true and vetoActionId revokes the policy.
  let autoPrefs = normalizePreferences({ mergePolicy: "auto_admin_when_green" });
  const { prefs: withAction, record } = recordAutonomousSliceAction(autoPrefs, {
    slice: "auto_admin_when_green",
    threadKey: "paseo:srv1.t1",
    summary: "Auto Admin-merged acme/app#56",
    now
  });
  assert.equal(record.slice, "auto_admin_when_green");
  const summary = buildAutonomySummary([], withAction, 0, now);
  assert.equal(summary.recentActions[0].canVeto, true);
  assert.equal(summary.recentActions[0].sliceLabel, "Auto Admin-merge");

  const vetoed = vetoAutonomousAction(withAction, { actionId: record.id, now });
  assert.equal(vetoed.mergePolicy, "admin_when_owner_approves");
  assert.equal(vetoed.streaks.adminMergeReviewWaiver.vetoes, 1);
  assert.equal(vetoed.autonomousActions.find((a) => a.id === record.id)?.reverted, true);

  // mineOwnerDecisionHistory also treats "Don't admin merge" as a veto, never an approval.
  const mined = mineOwnerDecisionHistory({
    store: {
      state: {
        actions: [],
        questions: [{ id: "q1", prRef: "acme/app#99", title: "Merge PR #99?", answer: "Don't admin merge" }]
      }
    }
  });
  assert.equal(mined.adminMergeSessions.size, 0);
  assert.equal(mined.adminMergeVetoes, 1);
});

test("mineOwnerDecisionHistory folds actions.jsonl record + update pairs and updatePreferences blocks non-owner auto_admin_when_green", async (t) => {
  const dataDir = makeTempDir(t);
  const fleetDir = path.join(dataDir, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true });

  // adminMergeCard logs `started` first, then `updateAction` appends `status: "done"` with only the id.
  fs.writeFileSync(
    path.join(fleetDir, "actions.jsonl"),
    [
      JSON.stringify({ op: "record", id: "fa_1", kind: "pr-admin-merge", playbook: "owner-admin-merge", prRef: "acme/app#201", status: "started" }),
      JSON.stringify({ op: "update", id: "fa_1", status: "done" }),
      JSON.stringify({ op: "record", id: "fa_2", kind: "pr-admin-merge", playbook: "owner-admin-merge", prRef: "acme/app#202", status: "started" }),
      JSON.stringify({ op: "update", id: "fa_2", status: "done" })
    ].join("\n") + "\n"
  );
  const mined = mineOwnerDecisionHistory({ dataDir });
  assert.equal(mined.adminMergeSessions.size, 2, "folded record+update journal entries must recover completed admin merges");

  // Non-owner cannot enable auto_admin_when_green via updatePreferences or preference card act.
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", review: { enabled: false } }
  });
  t.after(() => sup.stop?.());

  assert.throws(
    () => sup.updatePreferences({ mergePolicy: "auto_admin_when_green" }, { by: "client:phone" }),
    /Only the owner may enable Admin Merge policies/
  );
  assert.throws(
    () => sup.updatePreferences({ choice: "mergePolicy:auto_admin_when_green" }, { by: "agent" }),
    /Only the owner may enable Admin Merge policies/
  );
  const cardRes = await sup.actCard("pref:merge:auto_admin_when_green", {
    op: "preference",
    value: "mergePolicy:auto_admin_when_green",
    actor: "client:phone"
  });
  assert.equal(cardRes.ok, false);
  assert.equal(cardRes.status, "owner_required");

  // Owner CAN enable it.
  const ownerPrefs = sup.updatePreferences({ mergePolicy: "auto_admin_when_green" }, { by: "owner" });
  assert.equal(ownerPrefs.mergePolicy, "auto_admin_when_green");
});
