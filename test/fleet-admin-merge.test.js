// Admin Merge: the owner's deliberate, separate path that waives only the
// required review through GitHub's own --admin bypass. Every GitHub call is
// a mock; nothing here can reach a real repository.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { executeAdminMerge, executeSafePrMerge, preflightAdminMerge } from "../src/fleet/intent-resolver.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { GithubThrottle } from "../src/fleet/github-throttle.js";
import { ToolRegistry } from "../src/tool-registry.js";

const REPO = "acme/webapp";
const PR = `${REPO}#42`;
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NEW_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const DENIAL = "GraphQL: Repository rule violations found\n\nYou're not authorized to bypass the required review on this branch. (mergePullRequest)";

// A fake `gh`. view/checks/rules/protection/threads/user/merge are each
// overridable; every call is recorded.
function fakeGh(over = {}) {
  const calls = [];
  const view = {
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "BLOCKED",
    mergeable: "MERGEABLE",
    reviewDecision: "REVIEW_REQUIRED",
    headRefOid: SHA,
    baseRefName: "main",
    statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget",
    ...(over.view ?? {})
  };
  const run = async (bin, args) => {
    calls.push([bin, ...args]);
    const [a, b] = args;
    if (a === "pr" && b === "view") return { code: 0, stdout: JSON.stringify(view), stderr: "" };
    if (a === "pr" && b === "checks") {
      return over.checks ?? { code: 0, stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
    }
    if (a === "api" && b === "graphql" && String(args[3] ?? "").includes("branchProtectionRule")) {
      if (over.classicRule === "error") return { code: 1, stdout: "", stderr: "gh: Could not resolve to a Ref (HTTP 200)" };
      return { code: 0, stdout: JSON.stringify({ data: { repository: { ref: { branchProtectionRule: over.classicRule ?? { requiresDeployments: false, requiredDeploymentEnvironments: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "graphql") {
      return over.threads ?? { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "user") return { code: 0, stdout: "owner-login\n", stderr: "" };
    const page = Number(/[?&]page=(\d+)/.exec(b ?? "")?.[1] ?? 0);
    if (a === "api" && /\/rules\/branches\//.test(b)) {
      if (over.rulesPage) return { code: 0, stdout: JSON.stringify(over.rulesPage(page)), stderr: "" };
      const rules = over.rules ?? [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }] } }, { type: "deletion" }];
      return { code: 0, stdout: JSON.stringify(page === 1 ? rules : []), stderr: "" };
    }
    if (a === "api" && /\/rulesets\/(\d+)$/.test(b)) {
      const id = Number(/\/rulesets\/(\d+)$/.exec(b)[1]);
      const rs = over.rulesets?.[id];
      if (rs === "error") return { code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" };
      if (rs) return { code: 0, stdout: JSON.stringify(rs), stderr: "" };
      return { code: 0, stdout: JSON.stringify({ id, name: `ruleset-${id}`, bypass_actors: [{ actor_type: "OrganizationAdmin", bypass_mode: "pull_request" }] }), stderr: "" };
    }
    if (a === "api" && /\/compare\//.test(b)) {
      if (over.compare === "error") return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      return { code: 0, stdout: JSON.stringify({ status: "ahead", ahead_by: 1, behind_by: 0, ...(over.compare ?? {}) }), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/check-runs/.test(b)) {
      const runs = over.checkRuns ?? [{ id: 1, name: "test", status: "completed", conclusion: "success", app: { id: 15368 } }];
      return { code: 0, stdout: JSON.stringify({ total_count: runs.length, check_runs: page === 1 ? runs : [] }), stderr: "" };
    }
    if (a === "api" && /\/pulls\/\d+\/commits/.test(b)) {
      const commits = over.prCommits ?? [{ sha: SHA, commit: { verification: { verified: true, reason: "valid" } } }];
      return { code: 0, stdout: JSON.stringify(page === 1 ? commits : []), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/status/.test(b)) {
      return { code: 0, stdout: JSON.stringify({ state: "success", statuses: page === 1 ? (over.statuses ?? []) : [] }), stderr: "" };
    }
    if (a === "api" && /\/protection$/.test(b)) {
      if (over.protection) return { code: 0, stdout: JSON.stringify(over.protection), stderr: "" };
      return { code: 1, stdout: JSON.stringify({ message: "Branch not protected", status: "404" }), stderr: "gh: Branch not protected (HTTP 404)" };
    }
    if (a === "pr" && b === "merge") {
      if (!args.includes("--admin")) return over.plainMerge ?? { code: 1, stdout: "", stderr: "plain merge not expected" };
      return over.adminMerge ?? { code: 0, stdout: "✓ Squashed and merged pull request #42", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { run, calls, merges: () => calls.filter((c) => c[1] === "pr" && c[2] === "merge"), view };
}

const consentFor = (headSha = SHA, extra = {}) => ({ action: "admin_merge", repo: REPO, number: 42, headSha, baseRef: "main", ...extra });

// ─── resolver ────────────────────────────────────────────────────────────

test("Admin Merge preflight is read-only and names exactly the required review as the one waiver", async () => {
  const gh = fakeGh();
  const pre = await preflightAdminMerge({ prRef: PR, run: gh.run });
  assert.equal(pre.ok, true);
  assert.equal(pre.plan.action, "admin_merge");
  assert.equal(pre.plan.repo, REPO);
  assert.equal(pre.plan.number, 42);
  assert.equal(pre.plan.headSha, SHA);
  assert.equal(pre.plan.githubLogin, "owner-login");
  assert.deepEqual(pre.plan.waives.map((w) => w.rule), ["required_review"]);
  assert.match(pre.plan.waives[0].detail, /REVIEW_REQUIRED/);
  assert.ok(pre.plan.stillEnforced.some((line) => /Required checks passing/.test(line)));
  assert.equal(pre.plan.command, `gh pr merge 42 --repo ${REPO} --admin --squash --match-head-commit ${SHA}`);
  assert.equal(gh.merges().length, 0, "preview never merges");
});

test("Admin Merge runs one gh pr merge --admin bound to the consented head and reports GitHub's answer", async () => {
  const gh = fakeGh();
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
  assert.equal(out.status, "merged");
  assert.equal(out.adminOverride, true);
  assert.deepEqual(out.waived, ["required_review"]);
  assert.equal(out.github.exitCode, 0);
  assert.match(out.github.stdout, /Squashed and merged/);
  assert.deepEqual(gh.merges(), [["gh", "pr", "merge", "42", "--repo", REPO, "--admin", "--squash", "--match-head-commit", SHA]]);
});

const cleanView = { mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" };

test("CLEAN after exact Admin approval uses one ordinary pinned write and no waiver", async () => {
  const gh = fakeGh({ plainMerge: { code: 0 } });
  const t = tempSupervisor(gh);
  try {
    const preview = await t.post(t.question.id, { preview: true });
    Object.assign(gh.view, cleanView);
    const result = (await t.post(t.question.id, { consent: preview.body.result.consent })).body.result;
    assert.equal(result.status, "merged");
    assert.equal(result.kind, "merge");
    assert.equal(result.adminOverride, false);
    assert.deepEqual(result.waived, []);
    assert.equal(result.mergeAttempt.kind, "merge");
    assert.equal(adminAudit(t.supervisor).length, 0, "an ordinary merge must not teach an admin habit");
    const audit = t.supervisor.store.action(result.auditId);
    assert.equal(audit.kind, "pr-merge");
    assert.deepEqual(audit.adminMerge.waived, []);
    assert.deepEqual(gh.merges(), [["gh", "pr", "merge", "42", "--repo", REPO, "--squash", "--match-head-commit", SHA]]);
    assert.equal(t.delivered.length, 0);
  } finally { t.cleanup(); }
});

test("render checks never issue consent; a CLEAN preview offers one pinned ordinary action", async () => {
  const gh = fakeGh({ plainMerge: { code: 0 } });
  const t = tempSupervisor(gh);
  try {
    t.supervisor.store.savePreferences({ allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" });
    const inspect = async () => (await t.post(t.question.id, { preview: true, inspect: true })).body.result;
    const blocked = await inspect();
    assert.equal(blocked.adminMergeEligible, true);
    assert.equal(blocked.consent, undefined);
    Object.assign(gh.view, cleanView);
    const clean = await inspect();
    assert.equal(clean.status, "ordinary_ready");
    assert.equal(clean.ordinary.headSha, SHA);
    assert.equal(t.supervisor.adminMergeConsents.size, 0);
    const stalePreview = (await t.post(t.question.id, { preview: true })).body.result;
    assert.deepEqual(stalePreview.ordinary, clean.ordinary);
    assert.equal(stalePreview.consent, undefined);
    assert.equal(gh.merges().length, 0);
    const result = await t.post(t.question.id, { op: "merge", expected: { ...clean.ordinary, ordinaryOnly: true } }, "act");
    assert.equal(result.body.result.status, "merged");
    assert.equal(gh.merges().length, 1);
    assert.equal(gh.merges()[0].includes("--admin"), false);
  } finally { t.cleanup(); }
});

test("paired iOS inspection is read-only and returns only the live action and exact target", async () => {
  const gh = fakeGh();
  const t = tempSupervisor(gh);
  try {
    const path = `/fleet/api/cards/${t.question.id}/merge-options`;
    const route = createFleetRoute({ supervisor: t.supervisor });
    const get = (actor = "owner") => route("GET", path, new URL(`http://localhost${path}`), null, { actor });
    assert.equal(isMobileRouteAllowed("GET", path), true);
    assert.equal(isMobileRouteAllowed("POST", path), false);
    assert.equal(isMobileRouteAllowed("POST", path.replace("merge-options", "admin-merge")), false);
    assert.equal((await get("agent")).status, 403);
    assert.equal(gh.calls.length, 0);
    assert.equal((await get()).body.mode, null, "no waiver preference");
    t.supervisor.store.savePreferences({ allowAdminMergeOnOwnerApproval: true });
    const target = { prRef: PR, headSha: SHA, baseRef: "main" };
    assert.deepEqual((await get()).body, { mode: "admin_merge", ...target });
    Object.assign(gh.view, cleanView);
    assert.deepEqual((await get()).body, { mode: "merge", ...target });
    gh.view.statusCheckRollup = [{ name: "build", status: "IN_PROGRESS" }];
    assert.equal((await get()).body.mode, null);
    assert.equal(t.supervisor.adminMergeConsents.size, 0);
    assert.equal(t.supervisor.mergeAttempts.view(PR), null);
    assert.equal(gh.merges().length, 0);
  } finally { t.cleanup(); }
});

test("phone approval never escalates or downgrades without matching the owner's exact target", async () => {
  for (const [change, outcome] of [
    [{}, "admin"], [{ view: cleanView }, "ordinary"],
    [{ ordinary: true }, "blocked"], [{ actor: "agent" }, "blocked"], [{ policy: false }, "blocked"],
    [{ confirmed: false, view: cleanView }, "blocked"], [{ expected: { prRef: "acme/other#42" } }, "blocked"],
    [{ expected: { headSha: SHA.slice(0, 10) }, view: cleanView }, "blocked"],
    [{ expected: { headSha: NEW_SHA } }, "blocked"], [{ expected: { baseRef: "other" } }, "blocked"],
    [{ view: { ...cleanView, headRefOid: SHA.slice(0, 10) + NEW_SHA.slice(10) } }, "blocked"],
    [{ view: { ...cleanView, mergeable: "CONFLICTING" } }, "blocked"],
    [{ view: { ...cleanView, statusCheckRollup: [{ name: "CI", status: "QUEUED" }] } }, "blocked"],
    [{ view: { statusCheckRollup: [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE" }] } }, "blocked"],
    [{ rules: [{ type: "merge_queue" }] }, "blocked"]
  ]) {
    const gh = fakeGh({ view: change.view, rules: change.rules, plainMerge: { code: 0 } });
    const t = tempSupervisor(gh);
    try {
      t.supervisor.store.savePreferences({ allowAdminMergeOnOwnerApproval: change.policy ?? true });
      const path = `/fleet/api/cards/${t.question.id}/act`;
      const body = { op: "merge", confirmed: change.confirmed ?? !change.ordinary,
        expected: { prRef: PR, baseRef: "main", headSha: SHA, ...change.expected,
          ...(change.ordinary ? { ordinaryOnly: true } : { reviewWaiver: true }) } };
      const result = await createFleetRoute({ supervisor: t.supervisor })("POST", path, new URL(`http://localhost${path}`),
        async () => body, { actor: change.actor ?? "owner", actorVia: "node:paired" });
      assert.equal(gh.merges().length, outcome === "blocked" ? 0 : 1, JSON.stringify(change));
      if (outcome !== "blocked") {
        assert.equal(result.body.result.status, "merged");
        assert.equal(gh.merges()[0].includes("--admin"), outcome === "admin");
        assert.deepEqual(gh.merges()[0].slice(-2), ["--match-head-commit", SHA]);
      }
      assert.equal(t.supervisor.adminMergeConsents.size, 0);
      assert.equal(t.delivered.length, 0);
    } finally { t.cleanup(); }
  }
});

test("inspection hides Admin Merge when a second branch rule blocks it and does not record a click", async () => {
  const gh = fakeGh({ rules: [{ type: "pull_request" }, { type: "merge_queue" }] });
  const t = tempSupervisor(gh);
  try {
    t.supervisor.store.savePreferences({ allowAdminMergeOnOwnerApproval: true });
    const result = (await t.post(t.question.id, { preview: true, inspect: true })).body.result;
    assert.equal(result.reason, "other_rule");
    assert.notEqual(result.adminMergeEligible, true);
    assert.equal(result.consent, undefined);
    assert.equal(t.supervisor.store.actions(50).filter((a) => a.kind === "pr-admin-merge-preview").length, 0);
    assert.equal(gh.merges().length, 0);
  } finally { t.cleanup(); }
});

test("ordinary approval never escalates when review becomes required again", async () => {
  const gh = fakeGh({ view: cleanView });
  const t = tempSupervisor(gh);
  try {
    t.supervisor.store.savePreferences({ allowAdminMergeOnOwnerApproval: true, mergePolicy: "admin_when_owner_approves" });
    const clean = (await t.post(t.question.id, { preview: true, inspect: true })).body.result;
    Object.assign(gh.view, { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" });
    const result = await t.post(t.question.id, { op: "merge", expected: { ...clean.ordinary, ordinaryOnly: true } }, "act");
    assert.equal(result.body.result.reason, "review_required");
    assert.equal(gh.merges().length, 0);
  } finally { t.cleanup(); }
});

test("CLEAN is insufficient when head, base, CI, conflicts or required checks disagree", async () => {
  for (const [view, reason, checks] of [
    [{ headRefOid: NEW_SHA }, "head_changed"],
    [{ baseRefName: "other" }, "base_changed"],
    [{ mergeable: "CONFLICTING" }, "merge_conflict"],
    [{ statusCheckRollup: null }, "checks_unknown"],
    [{ statusCheckRollup: [{ name: "ci", status: "QUEUED" }] }, "ci_pending"],
    [{ statusCheckRollup: [{ name: "ci", state: "FAILURE" }] }, "ci_failed"],
    [{}, "required_checks_not_passing", { code: 1, stderr: "required check not posted" }]
  ]) {
    const gh = fakeGh({ view: { ...cleanView, ...view }, checks });
    const result = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
    assert.equal(result.reason, reason);
    assert.equal(gh.merges().length, 0);
  }
  const denied = fakeGh({ view: cleanView, plainMerge: { code: 1, stderr: DENIAL } });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: denied.run })).reason, "github_rejected");
  assert.equal(denied.merges().length, 1);
  assert.equal(denied.merges()[0].includes("--admin"), false);
});

test("Admin Merge without exact consent never calls GitHub", async () => {
  for (const consent of [
    null,
    consentFor(SHA, { action: "merge" }),
    consentFor(SHA.slice(0, 7)),
    { ...consentFor(), number: "42" },
    { ...consentFor(), baseRef: undefined }
  ]) {
    const gh = fakeGh();
    const out = await executeAdminMerge({ prRef: PR, consent, run: gh.run });
    assert.equal(out.status, "halted");
    assert.equal(out.reason, "consent_missing");
    assert.equal(gh.calls.length, 0);
  }
  for (const consent of [consentFor(SHA, { repo: "acme/other" }), consentFor(SHA, { number: 43 })]) {
    const gh = fakeGh();
    const out = await executeAdminMerge({ prRef: PR, consent, run: gh.run });
    assert.equal(out.reason, "consent_mismatch");
    assert.equal(gh.calls.length, 0);
  }
});

test("Admin Merge halts on a stale head: consent for an older SHA, or a card pinned to another commit", async () => {
  const moved = fakeGh({ view: { headRefOid: NEW_SHA } });
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(SHA), run: moved.run });
  assert.equal(out.status, "halted");
  assert.equal(out.reason, "head_changed");
  assert.match(out.detail, /fedcba9.*0123456|moved to fedcba9/);
  assert.equal(moved.merges().length, 0);

  const pinned = fakeGh({ view: { headRefOid: NEW_SHA } });
  const pre = await preflightAdminMerge({ prRef: PR, expectedHeadSha: SHA.slice(0, 7), run: pinned.run });
  assert.equal(pre.reason, "head_changed");
  assert.equal(pinned.merges().length, 0);
});

test("Admin Merge halts when the PR was retargeted to another base after the owner's consent", async () => {
  const gh = fakeGh({ view: { baseRefName: "release" } });
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
  assert.equal(out.reason, "base_changed");
  assert.match(out.detail, /now targets release.*into main/);
  assert.equal(gh.merges().length, 0);
});

test("Admin Merge verifies every check the branch rules require, on the exact head, failing closed", async () => {
  const securityRule = (extra = {}) => ({ rules: [{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "mandatory-security", ...extra }] } }] });
  const cases = [
    // Never reported, even though gh pr checks --required says nothing is required.
    [{ ...securityRule(), checks: { code: 1, stdout: "", stderr: "no required checks reported on the 'feature' branch" } }, /mandatory-security \(never reported\)/],
    // Reported by a different app than the rule names.
    [{ ...securityRule({ integration_id: 99 }), checkRuns: [{ id: 5, name: "mandatory-security", status: "completed", conclusion: "success", app: { id: 7 } }] }, /not reported by the required app/],
    // A commit status cannot prove which app posted it.
    [{ ...securityRule({ integration_id: 99 }), checkRuns: [], statuses: [{ context: "mandatory-security", state: "success" }] }, /not reported by the required app/],
    // The newest run is what counts.
    [{ ...securityRule(), checkRuns: [{ id: 5, name: "mandatory-security", status: "completed", conclusion: "success" }, { id: 9, name: "mandatory-security", status: "completed", conclusion: "failure" }] }, /mandatory-security \(failure\)/],
    [{ ...securityRule(), checkRuns: [], statuses: [{ context: "mandatory-security", state: "pending" }] }, /mandatory-security \(pending\)/],
    // Classic protection contexts count too.
    [{ protection: { required_pull_request_reviews: {}, required_status_checks: { strict: true, contexts: ["ci/legacy"], checks: [] } } }, /ci\/legacy \(never reported\)/]
  ];
  for (const [over, detail] of cases) {
    const gh = fakeGh(over);
    const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
    assert.equal(out.reason, "required_checks_not_passing", JSON.stringify(over));
    assert.match(out.detail, detail);
    assert.equal(gh.merges().length, 0);
  }

  // Passing on the head from the right source: allowed.
  const ok = fakeGh({ ...securityRule({ integration_id: 99 }), checkRuns: [{ id: 5, name: "mandatory-security", status: "completed", conclusion: "success", app: { id: 99 } }] });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: ok.run })).status, "merged");
  const anySource = fakeGh({ ...securityRule(), checkRuns: [], statuses: [{ context: "mandatory-security", state: "success" }] });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: anySource.run })).status, "merged");
  assert.ok(ok.calls.some((c) => c[1] === "api" && c[2].startsWith(`repos/${REPO}/commits/${SHA}/check-runs`)), "checks are read on the consented head");
});

test("Admin Merge never bypasses a signed-commit rule: every PR commit must be verified", async () => {
  const OLD = "1111111111111111111111111111111111111111";
  const unsigned = [{ sha: OLD, commit: { verification: { verified: false, reason: "unsigned" } } }, { sha: SHA, commit: { verification: { verified: true, reason: "valid" } } }];
  const cases = [
    [{ rules: [{ type: "pull_request" }, { type: "required_signatures" }], prCommits: unsigned }, "unsigned_commits", /1111111 \(unsigned\)/],
    [{ protection: { required_pull_request_reviews: {}, required_signatures: { enabled: true } }, prCommits: unsigned }, "unsigned_commits", /lack a verified signature/],
    [{ rules: [{ type: "required_signatures" }], prCommits: [{ sha: OLD, commit: { verification: { verified: true } } }] }, "signatures_unreadable", /does not end at the head/],
    [{ rules: [{ type: "required_signatures" }], prCommits: Array.from({ length: 250 }, (_, i) => ({ sha: i === 249 ? SHA : OLD, commit: { verification: { verified: true } } })) }, "signatures_unreadable", /at most 250 commits/]
  ];
  for (const [over, reason, detail] of cases) {
    const gh = fakeGh(over);
    const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
    assert.equal(out.reason, reason);
    assert.match(out.detail, detail);
    assert.equal(gh.merges().length, 0);
  }
  // All verified: allowed. No signature rule: commits are not even read.
  const signed = fakeGh({ rules: [{ type: "pull_request" }, { type: "required_signatures" }] });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: signed.run })).status, "merged");
  const none = fakeGh();
  await executeAdminMerge({ prRef: PR, consent: consentFor(), run: none.run });
  assert.equal(none.calls.some((c) => /\/pulls\/\d+\/commits/.test(c[2] ?? "")), false);
});

test("Admin Merge never bypasses classic protection's required deployments, and fails closed when it cannot read them", async () => {
  const protection = { required_pull_request_reviews: {}, enforce_admins: { enabled: false } };
  const deploys = fakeGh({ protection, classicRule: { requiresDeployments: true, requiredDeploymentEnvironments: ["production"] } });
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: deploys.run });
  assert.equal(out.reason, "other_rule");
  assert.match(out.detail, /requires successful deployments \(production\)/);
  assert.equal(deploys.merges().length, 0);

  const unreadable = fakeGh({ protection, classicRule: "error" });
  const blocked = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: unreadable.run });
  assert.equal(blocked.reason, "protection_unreadable");
  assert.match(blocked.detail, /Could not resolve to a Ref/);
  assert.equal(unreadable.merges().length, 0);

  // Protection on, yet GitHub returns no rule for the branch: fail closed.
  const missingRule = fakeGh({ protection });
  const run = async (bin, args) => (args[1] === "graphql" && String(args[3] ?? "").includes("branchProtectionRule")
    ? { code: 0, stdout: JSON.stringify({ data: { repository: { ref: { branchProtectionRule: null } } } }), stderr: "" }
    : missingRule.run(bin, args));
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run })).reason, "protection_unreadable");
  assert.equal(missingRule.merges().length, 0);

  // Classic protection without deployments: allowed. No classic protection: the extra read is skipped.
  const fine = fakeGh({ protection });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: fine.run })).status, "merged");
  const none = fakeGh();
  await executeAdminMerge({ prRef: PR, consent: consentFor(), run: none.run });
  assert.equal(none.calls.some((c) => String(c[4] ?? "").includes("branchProtectionRule")), false);
});

test("Admin Merge checks base ancestry itself when the branch must be up to date (BLOCKED can mask BEHIND)", async () => {
  const strictRuleset = { rules: [{ type: "pull_request" }, { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "test" }] } }] };
  const strictClassic = { protection: { required_pull_request_reviews: {}, required_status_checks: { strict: true, contexts: ["test"], checks: [] } } };
  for (const policy of [strictRuleset, strictClassic]) {
    const behind = fakeGh({ ...policy, compare: { status: "diverged", behind_by: 3 } });
    const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: behind.run });
    assert.equal(out.reason, "behind_base", JSON.stringify(policy));
    assert.match(out.detail, /3 commit\(s\) behind main/);
    assert.equal(behind.merges().length, 0);

    const unreadable = fakeGh({ ...policy, compare: "error" });
    assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: unreadable.run })).reason, "ancestry_unreadable");
    assert.equal(unreadable.merges().length, 0);

    const current = fakeGh(policy);
    assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: current.run })).status, "merged");
    assert.ok(current.calls.some((c) => c[2] === `repos/${REPO}/compare/main...${SHA}`));
  }
  // Not strict: being behind is allowed by the branch, so no comparison is needed.
  const loose = fakeGh({ compare: { behind_by: 9 } });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: loose.run })).status, "merged");
  assert.equal(loose.calls.some((c) => /\/compare\//.test(c[2] ?? "")), false);
});

test("Admin Merge shares the GitHub cooldown: a rate-limited preflight or merge stops, merges nothing, and is never retried", async () => {
  const SECONDARY = "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)";
  // Throttled mid-preflight (branch rules read): halts as rate limited, not as an unreadable rule.
  const midway = fakeGh();
  const throttle = new GithubThrottle();
  const run = async (bin, args) => (args[0] === "api" && /\/rules\/branches\//.test(args[1] ?? "") ? { code: 1, stdout: "", stderr: SECONDARY } : midway.run(bin, args));
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run, throttle });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "github_rate_limited");
  assert.equal(out.mergeConfirmed, false);
  assert.match(out.detail, /^Not merged: acme\/webapp#42\..*secondary rate limit.*no merge was sent.*tap Admin Merge after/);
  assert.equal(midway.merges().length, 0);

  // While the cooldown holds, nothing reaches GitHub at all.
  const held = fakeGh();
  const before = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: held.run, throttle });
  assert.equal(before.reason, "github_rate_limited");
  assert.match(before.detail, /Nothing was sent to GitHub/);
  assert.equal(held.calls.length, 0);
  const preview = await preflightAdminMerge({ prRef: PR, run: held.run, throttle });
  assert.equal(preview.ok, false);
  assert.equal(preview.reason, "github_rate_limited");
  assert.equal(held.calls.length, 0);

  // The --admin call itself throttled: one attempt, no retry, no merge confirmed.
  const atMerge = fakeGh({ adminMerge: { code: 1, stdout: "", stderr: SECONDARY } });
  const fresh = new GithubThrottle();
  const refused = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: atMerge.run, throttle: fresh });
  assert.equal(refused.reason, "github_rate_limited");
  assert.match(refused.detail, /GitHub refused the merge request itself; no merge is confirmed/);
  assert.equal(atMerge.merges().length, 1);
});

test("Admin Merge reads every page of branch rules before allowing a bypass", async () => {
  const safePage = Array.from({ length: 100 }, () => ({ type: "deletion" }));
  const gh = fakeGh({ rulesPage: (page) => (page === 1 ? safePage : page === 2 ? [{ type: "pull_request" }, { type: "merge_queue" }] : []) });
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
  assert.equal(out.reason, "other_rule");
  assert.match(out.detail, /merge_queue/);
  assert.equal(gh.merges().length, 0);

  const endless = fakeGh({ rulesPage: () => safePage });
  const capped = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: endless.run });
  assert.equal(capped.reason, "rules_unreadable");
  assert.equal(endless.merges().length, 0);
});

test("Admin Merge never bypasses failing, pending, or unposted required checks", async () => {
  const cases = [
    [{ view: { statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] } }, "ci_failed"],
    [{ view: { statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: "" }] } }, "ci_pending"],
    [{ checks: { code: 8, stdout: JSON.stringify([{ name: "e2e", state: "EXPECTED", bucket: "pending" }]), stderr: "" } }, "required_checks_not_passing"],
    [{ checks: { code: 1, stdout: JSON.stringify([{ name: "e2e", state: "FAILURE", bucket: "fail" }]), stderr: "" } }, "required_checks_not_passing"]
  ];
  for (const [over, reason] of cases) {
    const gh = fakeGh(over);
    const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
    assert.equal(out.status, "halted", reason);
    assert.equal(out.reason, reason);
    assert.equal(gh.merges().length, 0, `${reason}: no merge attempted`);
  }
});

test("Admin Merge only waives a required review: every other blocker halts with no merge", async () => {
  const cases = [
    [{ view: { reviewDecision: "CHANGES_REQUESTED" } }, "changes_requested"],
    [{ view: { reviewDecision: "APPROVED" } }, "blocked_other"],
    [{ view: { mergeStateStatus: "CLEAN", reviewDecision: "REVIEW_REQUIRED" } }, "nothing_to_waive"],
    [{ view: { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" } }, "merge_conflict"],
    [{ view: { mergeable: "UNKNOWN" } }, "mergeability_unknown"],
    [{ view: { mergeStateStatus: "BEHIND" } }, "behind_base"],
    [{ view: { isDraft: true } }, "draft_pr"],
    [{ view: { state: "CLOSED" } }, "pr_closed"],
    [{ rules: [{ type: "pull_request" }, { type: "merge_queue" }] }, "other_rule"],
    [{ rules: [{ type: "required_deployments", parameters: { required_deployment_environments: ["prod"] } }] }, "other_rule"],
    [{ rules: [{ type: "pull_request", parameters: { allowed_merge_methods: ["rebase"] } }] }, "other_rule"],
    [{ protection: { required_pull_request_reviews: {}, enforce_admins: { enabled: true } } }, "other_rule"],
    [{ protection: { required_pull_request_reviews: {}, restrictions: { users: [], teams: [] } } }, "other_rule"],
    [{
      protection: { required_pull_request_reviews: {}, required_conversation_resolution: { enabled: true } },
      threads: { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 1, nodes: [{ isResolved: false }] } } } } }), stderr: "" }
    }, "unresolved_conversations"]
  ];
  for (const [over, reason] of cases) {
    const gh = fakeGh(over);
    const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
    assert.equal(out.reason, reason, JSON.stringify(over));
    assert.equal(gh.merges().length, 0, `${reason}: no merge attempted`);
  }

  // Resolved conversations and classic review-only protection are fine.
  const ok = fakeGh({ protection: { required_pull_request_reviews: {}, required_status_checks: { contexts: ["test"] }, enforce_admins: { enabled: false }, required_conversation_resolution: { enabled: true } } });
  assert.equal((await executeAdminMerge({ prRef: PR, consent: consentFor(), run: ok.run })).status, "merged");

  // (a) Classic enforce_admins: true with required_pull_request_reviews: null + ruleset with OrganizationAdmin bypass -> NOT blocked
  const rulesetWithBypass = fakeGh({
    protection: {
      required_pull_request_reviews: null,
      required_status_checks: null,
      enforce_admins: { enabled: true },
      allow_deletions: { enabled: false },
      lock_branch: { enabled: false },
      restrictions: null
    },
    rules: [
      { type: "pull_request", ruleset_id: 24536620, ruleset_source_type: "Repository", parameters: { required_approving_review_count: 1 } },
      { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }] } },
      { type: "non_fast_forward" }
    ],
    rulesets: {
      24536620: {
        id: 24536620,
        name: "main: merge via pull request (review skippable)",
        bypass_actors: [{ actor_id: null, actor_type: "OrganizationAdmin", bypass_mode: "pull_request" }]
      }
    }
  });
  const mergedWithRulesetBypass = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: rulesetWithBypass.run });
  assert.equal(mergedWithRulesetBypass.status, "merged");
  assert.equal(rulesetWithBypass.merges().length, 1);

  // (b) Classic enforce_admins: true WITH required_pull_request_reviews -> still blocked
  const classicEnforceWithReviews = fakeGh({
    protection: {
      required_pull_request_reviews: { required_approving_review_count: 1 },
      enforce_admins: { enabled: true }
    }
  });
  const blockedClassic = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: classicEnforceWithReviews.run });
  assert.equal(blockedClassic.status, "halted");
  assert.equal(blockedClassic.reason, "other_rule");
  assert.match(blockedClassic.detail, /enforce_admins/);
  assert.equal(classicEnforceWithReviews.merges().length, 0);

  // (c) Ruleset without any bypass actors (or without pull_request/always bypass mode) -> blocked
  for (const bypassActors of [[], [{ actor_type: "OrganizationAdmin", bypass_mode: "exempt" }]]) {
    const noBypass = fakeGh({
      protection: { required_pull_request_reviews: null, enforce_admins: { enabled: true } },
      rules: [{ type: "pull_request", ruleset_id: 99999, ruleset_source_type: "Repository", parameters: { required_approving_review_count: 1 } }],
      rulesets: {
        99999: { id: 99999, name: "strict-no-bypass", bypass_actors: bypassActors }
      }
    });
    const blockedRuleset = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: noBypass.run });
    assert.equal(blockedRuleset.status, "halted");
    assert.equal(blockedRuleset.reason, "other_rule");
    assert.match(blockedRuleset.detail, /no bypass actors/);
    assert.equal(noBypass.merges().length, 0);
  }
});

test("Admin Merge surfaces GitHub's exact refusal and never retries or falls back", async () => {
  const gh = fakeGh({ adminMerge: { code: 1, stdout: "", stderr: DENIAL } });
  const out = await executeAdminMerge({ prRef: PR, consent: consentFor(), run: gh.run });
  assert.equal(out.status, "halted");
  assert.equal(out.reason, "github_rejected");
  assert.ok(out.detail.includes("You're not authorized to bypass the required review on this branch."), out.detail);
  assert.equal(out.github.exitCode, 1);
  assert.equal(out.github.stderr, DENIAL);
  assert.equal(gh.merges().length, 1, "exactly one attempt");
  assert.equal(gh.calls.some((c) => c.includes("--force") || c.includes("--auto") || (c[1] === "api" && c.includes("--method"))), false, "no force push, auto-merge, or settings write");

  // Unreadable branch protection: the exact GitHub message, no merge.
  const hidden = fakeGh();
  const run = async (bin, args) => (args[0] === "api" && /\/protection$/.test(args[1])
    ? { code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" }
    : hidden.run(bin, args));
  const blocked = await executeAdminMerge({ prRef: PR, consent: consentFor(), run });
  assert.equal(blocked.reason, "protection_unreadable");
  assert.match(blocked.detail, /Resource not accessible by integration \(HTTP 403\)/);
  assert.equal(hidden.merges().length, 0);
});

test("ordinary Merge never bypasses: REVIEW_REQUIRED halts and offers Admin Merge, GitHub refusals are not retried with --admin", async () => {
  const gh = fakeGh();
  const out = await executeSafePrMerge({ prRef: PR, expectedHeadSha: SHA, run: gh.run });
  assert.equal(out.reason, "review_required");
  assert.equal(out.adminMergeOffered, true);
  assert.equal(gh.merges().length, 0);

  // Clean PR but GitHub refuses the plain merge: halt with its message, no --admin retry.
  const clean = fakeGh({ view: { mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" }, plainMerge: { code: 1, stdout: "", stderr: "base branch policy prohibits the merge" } });
  const refused = await executeSafePrMerge({ prRef: PR, expectedHeadSha: SHA, run: clean.run });
  assert.equal(refused.reason, "gh_merge_failed");
  assert.match(refused.detail, /base branch policy prohibits the merge/);
  assert.equal(clean.merges().length, 1);
  assert.equal(clean.calls.some((c) => c.includes("--admin")), false);
});

// ─── supervisor + route ──────────────────────────────────────────────────

function tempSupervisor(gh, { now = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-admin-merge-"));
  const events = new EventEmitter();
  const delivered = [];
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    runtime: { events },
    deps: { run: gh.run, ...(now ? { now } : {}), executor: { deliver: async (p) => { delivered.push(p); return { status: "sent" }; } } }
  });
  const question = supervisor.store.upsertQuestion({
    dedupeKey: `ready:${PR}`,
    kind: "ready",
    threadKey: "paseo:host1.agent-1",
    prRef: PR,
    askedHead: SHA.slice(0, 7),
    title: "webapp #42 ready to merge",
    body: "Checks passed; waiting on a review.",
    options: ["merged", "later"]
  });
  const route = createFleetRoute({ supervisor });
  const post = (id, body, suffix = "admin-merge", actor = "owner") => {
    const p = `/fleet/api/cards/${encodeURIComponent(id)}/${suffix}`;
    return route("POST", p, new URL(`http://localhost${p}`), async () => body, { actor });
  };
  return { supervisor, question, post, delivered, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const adminAudit = (supervisor) => supervisor.store.actions(50).filter((a) => a.kind === "pr-admin-merge");

test("owner Admin Merge via the route: preview, confirm the exact consent, audit intent and GitHub result, no deploy", async () => {
  const gh = fakeGh();
  const t = tempSupervisor(gh);
  try {
    const preview = await t.post(t.question.id, { preview: true });
    assert.equal(preview.status, 200);
    const p = preview.body.result;
    assert.equal(p.ok, true);
    assert.equal(p.status, "preview");
    assert.deepEqual(p.plan.waives.map((w) => w.rule), ["required_review"]);
    assert.equal(p.consent.action, "admin_merge");
    assert.equal(p.consent.repo, REPO);
    assert.equal(p.consent.number, 42);
    assert.equal(p.consent.headSha, SHA);
    assert.equal(p.consent.baseRef, "main");
    assert.ok(p.consent.token.length >= 20);
    assert.equal(gh.merges().length, 0);
    assert.equal(adminAudit(t.supervisor).length, 0, "a preview is not an action");

    const done = await t.post(t.question.id, { consent: p.consent });
    assert.equal(done.status, 200);
    const r = done.body.result;
    assert.equal(r.ok, true);
    assert.equal(r.status, "merged");
    assert.equal(r.kind, "admin_merge");
    assert.equal(gh.merges().length, 1);
    assert.deepEqual(gh.merges()[0], ["gh", "pr", "merge", "42", "--repo", REPO, "--admin", "--squash", "--match-head-commit", SHA]);

    const [audit] = adminAudit(t.supervisor);
    assert.equal(audit.id, r.auditId);
    assert.equal(audit.by, "owner");
    assert.equal(audit.status, "done");
    assert.equal(audit.adminMerge.action, "admin_merge");
    assert.equal(audit.adminMerge.repo, REPO);
    assert.equal(audit.adminMerge.number, 42);
    assert.equal(audit.adminMerge.headSha, SHA);
    assert.deepEqual(audit.adminMerge.waives, ["required_review"]);
    assert.ok(audit.adminMerge.previewedAt && audit.adminMerge.confirmedAt);
    assert.equal(audit.adminMerge.result, "merged");
    assert.equal(audit.adminMerge.githubLogin, "owner-login");
    assert.equal(audit.adminMerge.github.exitCode, 0);

    assert.equal(t.supervisor.store.question(t.question.id).status, "resolved");
    assert.equal(t.delivered.length, 0, "Admin Merge never pings a deploy");
  } finally {
    t.cleanup();
  }
});

test("denied Admin Merge: no preview, reused, tampered, or expired consent never reaches GitHub", async () => {
  let clock = Date.parse("2026-11-23T12:00:00Z");
  const gh = fakeGh();
  const t = tempSupervisor(gh, { now: () => clock });
  try {
    // Made-up consent, never previewed.
    let r = (await t.post(t.question.id, { consent: { token: "x".repeat(24), ...consentFor() } })).body.result;
    assert.equal(r.status, "consent_required");

    // Tampered head SHA: refused, and the consent is spent.
    let p = (await t.post(t.question.id, { preview: true })).body.result;
    r = (await t.post(t.question.id, { consent: { ...p.consent, headSha: NEW_SHA } })).body.result;
    assert.equal(r.status, "consent_mismatch");
    r = (await t.post(t.question.id, { consent: p.consent })).body.result;
    assert.equal(r.status, "consent_required", "a consent is single-use even when it did not match");

    // Tampered base branch.
    p = (await t.post(t.question.id, { preview: true })).body.result;
    r = (await t.post(t.question.id, { consent: { ...p.consent, baseRef: "release" } })).body.result;
    assert.equal(r.status, "consent_mismatch");

    // Consent for another card.
    const other = t.supervisor.store.upsertQuestion({ dedupeKey: "ready:acme/webapp#43", kind: "ready", prRef: `${REPO}#43`, title: "other", options: ["merged"] });
    p = (await t.post(t.question.id, { preview: true })).body.result;
    r = (await t.post(other.id, { consent: p.consent })).body.result;
    assert.equal(r.status, "consent_mismatch");

    // Expired.
    p = (await t.post(t.question.id, { preview: true })).body.result;
    clock += 6 * 60_000;
    r = (await t.post(t.question.id, { consent: p.consent })).body.result;
    assert.equal(r.status, "consent_required");

    // Malformed body.
    const bad = await t.post(t.question.id, { consent: { token: "t" } });
    assert.equal(bad.status, 400);

    assert.equal(gh.merges().length, 0);
    assert.equal(adminAudit(t.supervisor).length, 0);
    assert.equal(t.supervisor.store.question(t.question.id).status, "open");
  } finally {
    t.cleanup();
  }
});

test("non-owner paths cannot Admin Merge: direct calls, card actions, agent tools, batch, and paired phones", async () => {
  const gh = fakeGh();
  const t = tempSupervisor(gh);
  try {
    const p = (await t.post(t.question.id, { preview: true })).body.result;
    for (const initiator of [undefined, null, "agent", "supervisor", "phone"]) {
      assert.equal((await t.supervisor.previewAdminMerge(t.question.id, { initiator })).status, "owner_required");
      assert.equal((await t.supervisor.adminMergeCard(t.question.id, { initiator, consent: p.consent })).status, "owner_required");
    }
    assert.equal((await t.supervisor.actCard(t.question.id, { op: "admin_merge" })).status, "owner_required");
    assert.equal((await t.supervisor.actCard(t.question.id, { op: "admin_merge", confirmed: true })).status, "owner_required");
    assert.equal((await t.post(t.question.id, { consent: p.consent }, "admin-merge", "agent")).status, 403);
    // The route's own card action path is no way in either.
    const viaAct = await t.post(t.question.id, { op: "admin_merge", confirmed: true }, "act");
    assert.equal(viaAct.body.result.status, "owner_required");

    // Agent tools cannot name it.
    const registry = new ToolRegistry();
    registerFleetTools(registry, t.supervisor);
    for (const name of ["fleet_act_card", "fleet_batch_cards"]) {
      const tool = registry.get(name);
      assert.ok(tool, name);
      assert.equal(tool.parameters.properties.op.enum.includes("admin_merge"), false, name);
    }
    // A paired phone's credential is not allowed on the route.
    assert.equal(isMobileRouteAllowed("POST", `/fleet/api/cards/${t.question.id}/admin-merge`), false);
    assert.equal(isMobileRouteAllowed("POST", `/fleet/api/cards/${t.question.id}/act`), true);

    assert.equal(gh.merges().length, 0);
    assert.equal(adminAudit(t.supervisor).length, 0);

    // The owner's preview from before still works: nothing above spent it.
    const done = (await t.post(t.question.id, { consent: p.consent })).body.result;
    assert.equal(done.status, "merged");
  } finally {
    t.cleanup();
  }
});

test("ordinary Merge card action on a review-blocked PR halts and offers Admin Merge without --admin", async () => {
  const gh = fakeGh();
  const t = tempSupervisor(gh);
  try {
    const r = await t.supervisor.actCard(t.question.id, { op: "merge" });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "review_required");
    assert.equal(r.adminMergeOffered, true);
    assert.equal(gh.merges().length, 0);
    assert.equal(t.supervisor.store.question(t.question.id).status, "open");
  } finally {
    t.cleanup();
  }
});

test("Admin Merge at the stale head or with failing checks halts through the route and is audited as blocked", async () => {
  const gh = fakeGh();
  const t = tempSupervisor(gh);
  try {
    const p = (await t.post(t.question.id, { preview: true })).body.result;
    gh.view.headRefOid = NEW_SHA; // a commit lands between preview and confirm
    const r = (await t.post(t.question.id, { consent: p.consent })).body.result;
    assert.equal(r.status, "halted");
    assert.equal(r.reason, "head_changed");
    assert.equal(gh.merges().length, 0);
    const [audit] = adminAudit(t.supervisor);
    assert.equal(audit.status, "blocked");
    assert.equal(audit.adminMerge.result, "halted");
    assert.equal(audit.adminMerge.resultReason, "head_changed");
    assert.equal(t.supervisor.store.question(t.question.id).status, "open");

    // Preview itself refuses a failing PR: no consent is ever issued.
    gh.view.headRefOid = SHA;
    gh.view.statusCheckRollup = [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
    const failing = (await t.post(t.question.id, { preview: true })).body.result;
    assert.equal(failing.ok, false);
    assert.equal(failing.reason, "ci_failed");
    assert.equal(failing.consent, undefined);
  } finally {
    t.cleanup();
  }
});

test("GitHub's Admin Merge refusal is shown verbatim, audited, and leaves the card open", async () => {
  const gh = fakeGh({ adminMerge: { code: 1, stdout: "", stderr: DENIAL } });
  const t = tempSupervisor(gh);
  try {
    const p = (await t.post(t.question.id, { preview: true })).body.result;
    const r = (await t.post(t.question.id, { consent: p.consent })).body.result;
    assert.equal(r.ok, false);
    assert.equal(r.reason, "github_rejected");
    assert.ok(r.detail.includes("You're not authorized to bypass the required review on this branch."));
    assert.equal(r.github.stderr, DENIAL);
    assert.equal(gh.merges().length, 1);
    const [audit] = adminAudit(t.supervisor);
    assert.equal(audit.status, "blocked");
    assert.equal(audit.adminMerge.resultReason, "github_rejected");
    assert.equal(audit.adminMerge.github.stderr, DENIAL);
    assert.equal(t.supervisor.store.question(t.question.id).status, "open");
  } finally {
    t.cleanup();
  }
});

test("a remote fleet computer accepts the owner's admin-merge request path", async () => {
  const seen = [];
  const capability = createFleetCapability({
    getState: () => ({ questions: [], actions: [], cards: [] }),
    previewAdminMerge: async (id, opts) => { seen.push(["preview", id, opts.initiator]); return { ok: false, status: "halted" }; },
    adminMergeCard: async (id, opts) => { seen.push(["confirm", id, opts.initiator]); return { ok: false, status: "halted" }; }
  });
  const res = await capability.invoke("request", { method: "POST", path: "/fleet/api/cards/q1/admin-merge", actor: "owner", body: { preview: true } });
  assert.equal(res.response.status, 200);
  assert.deepEqual(seen, [["preview", "q1", "owner"]]);
});

test("the main's remote proxy forwards only the owner's Admin Merge", async () => {
  const { RemoteFleetSupervisor } = await import("../src/fleet/remote.js");
  const sent = [];
  const proxy = Object.create(RemoteFleetSupervisor.prototype);
  proxy.request = async (method, p, body) => { sent.push([method, p, body]); return { result: { ok: true, status: "preview" } }; };
  assert.equal((await proxy.previewAdminMerge("q1", {})).status, "owner_required");
  assert.equal((await proxy.adminMergeCard("q1", { initiator: "agent", consent: consentFor() })).status, "owner_required");
  assert.equal(sent.length, 0);
  assert.equal((await proxy.previewAdminMerge("q1", { initiator: "owner" })).status, "preview");
  await proxy.adminMergeCard("q1", { initiator: "owner", consent: { token: "t", ...consentFor() } });
  assert.deepEqual(sent, [
    ["POST", "/fleet/api/cards/q1/admin-merge", { preview: true }],
    ["POST", "/fleet/api/cards/q1/admin-merge", { consent: { token: "t", ...consentFor() } }]
  ]);
});

test("fleet_admin_merge lets the authenticated owner run two-step Admin Merge from chat, fails fast on bad preflight, blocks non-owners, and respects owner-only allowAdminMergeOnOwnerApproval", async (testCtx) => {
  const { PendingActionStore } = await import("../src/pending-actions.js");
  const { ownerPrincipal, intentFamilies } = await import("../src/owner-authority.js");
  const { isHardRedLineAction } = await import("../src/fleet/preferences.js");

  const tmpPendingDir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-merge-pending-"));
  testCtx.after(() => fs.rmSync(tmpPendingDir, { recursive: true, force: true }));

  const gh = fakeGh();
  const t = tempSupervisor(gh);
  try {
    assert.equal(isHardRedLineAction("fleet_admin_merge", { cardId: t.question.id }), true, "fleet_admin_merge is always a Hard Red Line");

    const pending = new PendingActionStore({ filePath: path.join(tmpPendingDir, "pending.json") });
    const registry = new ToolRegistry();
    registry.pendingActions = pending;
    registerFleetTools(registry, t.supervisor);
    assert.ok(registry.has("fleet_admin_merge"));

    // 1. Non-owner call to fleet_admin_merge fails closed immediately (no pending card, no merge).
    const unauth = await registry.invoke("fleet_admin_merge", { cardId: t.question.id }, { sessionId: "s_unauth" });
    assert.equal(unauth.ok, false);
    assert.match(unauth.error, /authenticated owner/i);
    assert.equal(pending.list({ status: "pending" }).length, 0);

    // 2. Owner call on a PR failing preflight fails fast BEFORE prompting "yes NN".
    gh.view.statusCheckRollup = [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
    const owner = ownerPrincipal("owner");
    const badPre = await registry.invoke("fleet_admin_merge", { cardId: t.question.id }, {
      sessionId: "s_owner",
      __owner: owner,
      __turn: { intent: "so admin approval", isSupervisorThread: true }
    });
    assert.equal(badPre.ok, false);
    assert.match(badPre.error, /failing/i);
    assert.equal(pending.list({ status: "pending" }).length, 0);

    // 3. Owner call on a valid REVIEW_REQUIRED PR queues explicit confirmation with exact SHA & waiver, then merges on confirm!
    gh.view.statusCheckRollup = [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];
    const queued = await registry.invoke("fleet_admin_merge", { cardId: t.question.id }, {
      sessionId: "s_owner",
      __owner: owner,
      __turn: { intent: "so admin approval", isSupervisorThread: true }
    });
    assert.equal(queued.ok, true);
    assert.equal(queued.result.status, "awaiting_owner_confirmation");
    assert.equal(queued.result.executed, false);
    assert.match(queued.result.say, /Admin Merge acme\/webapp#42 at 0123456.*waives required approving review only/i);
    assert.equal(gh.merges().length, 0, "must not merge before owner confirms");

    const [card] = pending.list({ status: "pending" });
    assert.ok(card?.args?.consent?.token);
    const exec = await registry.invoke("fleet_admin_merge", card.args, {
      sessionId: "s_owner",
      __owner: owner,
      __confirmed: true
    });
    assert.equal(exec.ok, true);
    assert.equal(exec.result.status, "merged");
    assert.equal(gh.merges().length, 1);
    assert.ok(gh.merges()[0].includes("--admin"));
    assert.equal(t.supervisor.store.question(t.question.id).status, "resolved");

    // 4. Per-owner standing preference: defaults to false, but when enabled ONLY actor="owner" waives REVIEW_REQUIRED,
    //    and fleet_act_card confirmation label visibly indicates "(admin review-waiver enabled)".
    const gh2 = fakeGh();
    const t2 = tempSupervisor(gh2);
    try {
      assert.equal(t2.supervisor.store.preferences().allowAdminMergeOnOwnerApproval, false, "default remains false for fresh installs");
      t2.supervisor.updatePreferences({ mergePolicy: "admin_when_owner_approves", allowAdminMergeOnOwnerApproval: true });

      // Non-owner client actor must NOT trigger admin merge waiver even when owner opted in!
      const nonOwnerMerge = await t2.supervisor.actCard(t2.question.id, { op: "merge", actor: "client" });
      assert.equal(nonOwnerMerge.ok, false);
      assert.equal(nonOwnerMerge.reason, "review_required");
      assert.equal(gh2.merges().length, 0);

      // fleet_act_card summary reflects enabled admin review-waiver clearly!
      const reg2 = new ToolRegistry();
      reg2.pendingActions = new PendingActionStore({ filePath: path.join(tmpPendingDir, "pending2.json") });
      registerFleetTools(reg2, t2.supervisor);
      const mergePrompt = await reg2.invoke("fleet_act_card", { cardId: t2.question.id, op: "merge" }, {
        sessionId: "s_owner2",
        __owner: owner,
        __turn: { intent: "merge it", isSupervisorThread: true, untrusted: true }
      });
      assert.equal(mergePrompt.ok, true);
      if (mergePrompt.result.status === "awaiting_owner_confirmation") {
        assert.match(mergePrompt.result.say, /admin review-waiver enabled/i);
      } else {
        assert.equal(mergePrompt.result.status, "merged");
      }
    } finally {
      t2.cleanup();
    }

    // 5. Natural phrasing for remembering the owner's standing admin-merge rule matches `preferences` family.
    assert.ok(
      intentFamilies("remember that if I say to merge something and I give permission it can do admin merge").includes("preferences"),
      "owner rule to remember admin merge permission must match preferences family"
    );
    assert.ok(
      intentFamilies("so admin approval").includes("approve"),
      "'so admin approval' must match approve family"
    );
  } finally {
    t.cleanup();
  }
});

test("a merge closes the PR's questions for good: the agent's own ask to merge it is not opened again by the next scan", async () => {
  const SESSION = "paseo:host1.agent-1";
  // The agent's question beside the merge card. The scan asks it again as
  // long as the agent's message stands.
  const own = {
    dedupeKey: `ask:${SESSION}:ready`, kind: "agent-ask", threadKey: SESSION, prRef: PR,
    title: "webapp: ready to merge #42?", body: "CI is green. Merge #42?", options: ["merge", "later"],
    agentAskedAt: new Date(Date.now() - 60 * 60_000).toISOString()
  };
  const merges = {
    // The owner's Admin Merge on the merge card, through the route.
    "Admin Merge": async (t) => {
      const preview = await t.post(t.question.id, { preview: true });
      return (await t.post(t.question.id, { consent: preview.body.result.consent })).body.result;
    },
    // The owner's ordinary Merge on the agent's question itself.
    "Merge": (t, ask) => t.supervisor.actCard(ask.id, { op: "merge" })
  };
  const hubs = { "Admin Merge": fakeGh(), "Merge": fakeGh({ view: { mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" }, plainMerge: { code: 0, stdout: "Merged", stderr: "" } }) };
  for (const [name, merge] of Object.entries(merges)) {
    const t = tempSupervisor(hubs[name]);
    try {
      const store = t.supervisor.store;
      const ask = store.upsertQuestion(own);
      assert.equal((await merge(t, ask)).status, "merged", name);
      // Both closes say they are final. Their reasons name the merge four
      // ways, none of them the two wordings the store told a merge by until
      // 2026-12-17, so the agent's question came back on the next scan.
      assert.deepEqual([t.question.id, ask.id].map((id) => [store.question(id).status, store.question(id).resolvedFinal]), [["resolved", true], ["resolved", true]], name);
      const again = store.upsertQuestion(own);
      assert.deepEqual([again.suppressed, again.status, again.reopened], [true, "resolved", undefined], name);
      assert.deepEqual(store.openQuestions(), [], name);
    } finally {
      t.cleanup();
    }
  }
});
