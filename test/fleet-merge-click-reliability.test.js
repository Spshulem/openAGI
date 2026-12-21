// The owner's Merge / Admin Merge clicks on Needs You cards: one attempt per
// PR across every card naming it, every outcome visible on the card and in
// the action log, a closed card saying what replaced it, and a GitHub
// cooldown that ends at GitHub's reported reset. Every GitHub call is a mock.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { GithubThrottle } from "../src/fleet/github-throttle.js";
import { MergeAttempts, mergeAttemptKey } from "../src/fleet/merge-attempts.js";
import { normalizePreferences } from "../src/fleet/preferences.js";

const REPO = "acme/webapp";
const PR = `${REPO}#42`;
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NEW_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const PRIMARY_TEXT = "GraphQL: API rate limit already exceeded for user ID 1234567.";

// A fake `gh` for ordinary Merge and Admin Merge. `hold` keeps every merge
// call waiting until release(), so clicks can pile up while one runs.
function fakeGh({ view: viewOver = {}, plainMerge = null, adminMerge = null } = {}) {
  const calls = [];
  let release = () => {};
  let gate = null;
  const view = {
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    reviewDecision: "",
    headRefOid: SHA,
    baseRefName: "main",
    statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    url: `https://github.com/${REPO}/pull/42`,
    title: "Add widget",
    ...viewOver
  };
  const run = async (bin, args) => {
    calls.push([bin, ...args]);
    const [a, b] = args;
    if (a === "pr" && b === "view") return { code: 0, stdout: JSON.stringify(view), stderr: "" };
    if (a === "pr" && b === "merge") {
      if (gate) await gate;
      if (args.includes("--admin")) return adminMerge ?? { code: 0, stdout: "merged", stderr: "" };
      return plainMerge ?? { code: 0, stdout: "merged", stderr: "" };
    }
    if (a === "pr" && b === "checks") return { code: 0, stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
    if (a === "api" && b === "graphql" && String(args[3] ?? "").includes("branchProtectionRule")) {
      return { code: 0, stdout: JSON.stringify({ data: { repository: { ref: { branchProtectionRule: { requiresDeployments: false, requiredDeploymentEnvironments: [] } } } } }), stderr: "" };
    }
    if (a === "api" && b === "graphql") return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
    if (a === "api" && b === "user") return { code: 0, stdout: "owner-login\n", stderr: "" };
    const page = Number(/[?&]page=(\d+)/.exec(b ?? "")?.[1] ?? 0);
    if (a === "api" && /\/rules\/branches\//.test(b)) {
      const rules = [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }] } }];
      return { code: 0, stdout: JSON.stringify(page === 1 ? rules : []), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/check-runs/.test(b)) {
      const runs = [{ id: 1, name: "test", status: "completed", conclusion: "success", app: { id: 15368 } }];
      return { code: 0, stdout: JSON.stringify({ total_count: 1, check_runs: page === 1 ? runs : [] }), stderr: "" };
    }
    if (a === "api" && /\/commits\/[0-9a-f]+\/status/.test(b)) return { code: 0, stdout: JSON.stringify({ state: "success", statuses: [] }), stderr: "" };
    if (a === "api" && /\/protection$/.test(b)) return { code: 1, stdout: JSON.stringify({ message: "Branch not protected", status: "404" }), stderr: "gh: Branch not protected (HTTP 404)" };
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return {
    run,
    calls,
    view,
    hold() { gate = new Promise((resolve) => { release = () => { gate = null; resolve(); }; }); },
    release: () => release(),
    merges: () => calls.filter((c) => c[1] === "pr" && c[2] === "merge"),
    views: () => calls.filter((c) => c[1] === "pr" && c[2] === "view")
  };
}

// Two open cards for one PR, as on 2026-12-03: the scan's ready:<pr>:<head>
// card, and a reconciled "only a human approval left" ask from another chat
// that names the PR but no head.
function twoCards(gh, { throttle = null, now = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-merge-click-"));
  const resolvedOutreach = [];
  const runtime = {
    events: new EventEmitter(),
    outreach: { resolve: (id, decision, opts) => { resolvedOutreach.push({ id, decision, status: opts?.status }); } }
  };
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    runtime,
    deps: {
      run: gh.run,
      ...(throttle ? { githubThrottle: throttle } : {}),
      ...(now ? { now } : {}),
      executor: { deliver: async () => ({ status: "sent" }) }
    }
  });
  const ready = supervisor.store.upsertQuestion({
    dedupeKey: `ready:${PR}:${SHA.slice(0, 10)}`,
    kind: "ready",
    threadKey: "paseo:host1.agent-1",
    prRef: PR,
    askedHead: SHA,
    title: "webapp #42 ready. Needs approve.",
    body: `${PR} at ${SHA.slice(0, 10)}: CI green, review required.`,
    options: ["approved", "later"]
  });
  const reconciled = supervisor.store.upsertQuestion({
    dedupeKey: "reconcile:paseo:host1.agent-2:1796247575290",
    kind: "ready",
    playbook: "portfolio-reconcile",
    threadKey: "paseo:host1.agent-2",
    prRef: PR,
    askedHead: null,
    title: "Staging QA: only a human approval left",
    body: "Only a human approval is left on #42.",
    options: ["merge", "open thread", "dismiss"]
  });
  supervisor.store.updateQuestion?.(ready.id, { outreachId: "out_ready" });
  supervisor.store.updateQuestion?.(reconciled.id, { outreachId: "out_reconciled" });
  const route = createFleetRoute({ supervisor });
  const post = (id, body, suffix = "act") => {
    const p = `/fleet/api/cards/${encodeURIComponent(id)}/${suffix}`;
    return route("POST", p, new URL(`http://localhost${p}`), async () => body, { actor: "owner" });
  };
  // Main collapses duplicate cards for one PR into one (#444), so a question
  // may have no card of its own; its question carries the same attempt.
  const cardFor = (id) => {
    const state = supervisor.getState();
    return (state.cards ?? []).find((c) => c.questionId === id) ?? (state.questions ?? []).find((q) => q.id === id) ?? null;
  };
  const prCards = () => (supervisor.getState().cards ?? []).filter((c) => String(c.prRef ?? "").toLowerCase() === PR.toLowerCase());
  const actions = (kind) => supervisor.store.actions(200).filter((a) => !kind || a.kind === kind);
  return { supervisor, ready, reconciled, post, cardFor, prCards, actions, resolvedOutreach, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// ─── GitHub cooldown ─────────────────────────────────────────────────────

test("a cooldown with a known GitHub reset ends there: a reset-less throttle error never stretches it", () => {
  // buildbot3, 2026-12-03: held from 14:31:58Z with GitHub's reset at
  // 15:08:15Z, then a throttle error with no reset at 15:07:03Z stretched
  // it by the 30 min estimate to 15:37:03Z; nothing could lift it early.
  let now = Date.parse("2026-12-03T14:31:58.108Z");
  const throttle = new GithubThrottle({ now: () => now });
  throttle.observe({ code: 1, stdout: JSON.stringify({ errors: [{ type: "RATE_LIMIT", message: "API rate limit already exceeded" }], data: { rateLimit: { remaining: 0, resetAt: "2026-12-03T15:08:15Z" } } }), stderr: PRIMARY_TEXT });
  assert.equal(throttle.current().until, "2026-12-03T15:08:20.000Z");
  for (const at of ["2026-12-03T14:40:00Z", "2026-12-03T14:55:00Z", "2026-12-03T15:07:03.461Z"]) {
    now = Date.parse(at);
    throttle.observe({ code: 1, stdout: "", stderr: PRIMARY_TEXT });
  }
  assert.equal(throttle.current().until, "2026-12-03T15:08:20.000Z", "no estimate past GitHub's own reset");
  assert.match(throttle.blocking({ background: false }).message, /until 15:08/);
  now = Date.parse("2026-12-03T15:08:21Z");
  assert.equal(throttle.blocking({ background: false }), null, "the owner's Merge can call GitHub again after the reset");
});

test("a cooldown saved stretched past its known reset is released at that reset and says so", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-throttle-stretched-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "github-throttle.json");
  // The exact hold buildbot3 had on disk.
  fs.writeFileSync(file, JSON.stringify({ version: 2, slow: null, budget: { kind: "primary", until: "2026-12-03T15:37:03.461Z", since: "2026-12-03T14:31:58.108Z", resetKnown: true, windowResetAt: "2026-12-03T15:08:15.000Z", probed: false, remaining: 0 } }));
  let now = Date.parse("2026-12-03T15:00:00Z");
  const throttle = new GithubThrottle({ now: () => now, file });
  assert.equal(throttle.blocking({ background: false }).until, "2026-12-03T15:08:20.000Z");
  now = Date.parse("2026-12-03T15:09:00Z");
  assert.equal(throttle.blocking({ background: false }), null);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).budget, null);
});

// ─── a closed or stale card ──────────────────────────────────────────────

test("a Merge or Admin Merge click on a closed card says what closed it and which card replaced it, and is logged", async () => {
  const gh = fakeGh();
  const t = twoCards(gh);
  try {
    t.supervisor.store.answerQuestion(t.ready.id, "approved");
    const res = await t.post(t.ready.id, { op: "merge" });
    assert.equal(res.status, 404, "still the closed-card status");
    assert.equal(res.body.code, "closed");
    assert.match(res.body.error, /closed \(answered "approved"\)/);
    assert.match(res.body.error, /Staging QA: only a human approval left/, "names the open card for the same PR");
    assert.equal(res.body.replacedBy.questionId, t.reconciled.id);
    const admin = await t.post(t.ready.id, { preview: true }, "admin-merge");
    assert.equal(admin.status, 404);
    assert.match(admin.body.error, /closed/);
    assert.equal(gh.calls.length, 0, "nothing reached GitHub");
    const logged = t.actions().filter((a) => a.outcome === "stale");
    assert.deepEqual(logged.map((a) => a.kind).sort(), ["pr-admin-merge-preview", "pr-merge"]);
    assert.ok(logged.every((a) => a.questionId === t.ready.id && a.prRef === PR && a.status === "blocked"));
  } finally {
    t.cleanup();
  }
});

// ─── a throttled preflight ───────────────────────────────────────────────

test("a throttled Admin Merge preview or Merge says until when, on both cards, and in the action log", async () => {
  const gh = fakeGh({ view: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" } });
  const now = Date.parse("2026-12-03T14:40:00Z");
  const throttle = new GithubThrottle({ now: () => now });
  throttle.enter("primary", { resetAt: "2026-12-03T15:08:15Z", remaining: 0 });
  const t = twoCards(gh, { throttle });
  try {
    const preview = (await t.post(t.reconciled.id, { preview: true }, "admin-merge")).body.result;
    assert.equal(preview.ok, false);
    assert.equal(preview.reason, "github_rate_limited");
    assert.match(preview.detail, /until 15:08 UTC/);
    assert.equal(preview.consent, undefined);
    assert.equal(gh.calls.length, 0, "nothing was sent to GitHub");
    const [logged] = t.actions("pr-admin-merge-preview");
    assert.equal(logged.status, "blocked");
    assert.equal(logged.haltReason, "github_rate_limited");
    assert.equal(logged.retryAt, "2026-12-03T15:08:20.000Z");
    for (const id of [t.ready.id, t.reconciled.id]) {
      const attempt = t.cardFor(id)?.mergeAttempt;
      assert.equal(attempt?.status, "halted", `card ${id} shows the outcome`);
      assert.match(attempt.detail, /until 15:08 UTC/);
      assert.equal(attempt.retryAt, "2026-12-03T15:08:20.000Z");
    }
    const merge = await t.supervisor.actCard(t.ready.id, { op: "merge", actor: "owner" });
    assert.equal(merge.ok, false);
    assert.equal(merge.reason, "github_rate_limited");
    assert.equal(merge.mergeAttempt.status, "halted");
    const [halt] = t.actions("pr-merge");
    assert.equal(halt.status, "blocked");
    assert.equal(halt.prRef, PR);
    assert.equal(halt.retryAt, "2026-12-03T15:08:20.000Z");
    assert.equal(t.supervisor.store.question(t.ready.id).status, "open");
    assert.equal(t.supervisor.store.question(t.reconciled.id).status, "open");
  } finally {
    t.cleanup();
  }
});

// ─── duplicate cards and rapid clicks ────────────────────────────────────

test("five rapid Merge clicks across the two cards for one PR make one attempt with one outcome", async () => {
  const gh = fakeGh();
  const t = twoCards(gh);
  try {
    gh.hold();
    const clicks = [t.ready.id, t.reconciled.id, t.ready.id, t.reconciled.id, t.ready.id]
      .map((id) => t.supervisor.actCard(id, { op: "merge", actor: "owner" }));
    // While it runs, both cards say it is pending.
    await new Promise((resolve) => setImmediate(resolve));
    for (const id of [t.ready.id, t.reconciled.id]) assert.equal(t.cardFor(id)?.mergeAttempt?.status, "pending");
    // The one card the owner sees for this PR shows the running attempt.
    const visible = t.prCards();
    assert.equal(visible.length, 1, "one card for the PR (duplicates collapse)");
    assert.equal(visible[0].mergeAttempt?.status, "pending");
    gh.release();
    const results = await Promise.all(clicks);
    assert.equal(gh.merges().length, 1, "one merge reached GitHub");
    assert.ok(results.every((r) => r.status === "merged" && r.ok === true), "every click gets the same outcome");
    assert.equal(results.filter((r) => r.joined).length, 4);
    assert.ok(results.filter((r) => r.joined).every((r) => /joined the merge/.test(r.detail)));
    const merged = t.actions("pr-merge");
    assert.equal(merged.length, 1, "one attempt in the action log");
    assert.equal(merged[0].status, "done");
    assert.equal(merged[0].clicks, 5);
    // A verified merge clears both cards and their outreach copies.
    assert.notEqual(t.supervisor.store.question(t.ready.id).status, "open");
    assert.notEqual(t.supervisor.store.question(t.reconciled.id).status, "open");
    assert.equal((t.supervisor.getState().questions ?? []).filter((q) => q.prRef === PR).length, 0);
  } finally {
    t.cleanup();
  }
});

test("Merge on the card that names no head is pinned to the head the other card for that PR was shown", async () => {
  const gh = fakeGh();
  const t = twoCards(gh);
  try {
    gh.view.headRefOid = NEW_SHA; // a commit landed after the ready card was raised
    const r = await t.supervisor.actCard(t.reconciled.id, { op: "merge", actor: "owner" });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "head_changed");
    assert.equal(gh.merges().length, 0, "the moved head is not merged");
    assert.equal(t.cardFor(t.reconciled.id)?.mergeAttempt?.reason, "head_changed");
  } finally {
    t.cleanup();
  }
});

test("a verified Admin Merge clears both cards; a second confirm while it runs joins it", async () => {
  const gh = fakeGh({ view: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" } });
  const t = twoCards(gh);
  try {
    const preview = (await t.post(t.reconciled.id, { preview: true }, "admin-merge")).body.result;
    assert.equal(preview.ok, true);
    gh.hold();
    const first = t.post(t.reconciled.id, { consent: preview.consent }, "admin-merge");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(t.cardFor(t.ready.id)?.mergeAttempt?.status, "pending", "the duplicate card shows it running");
    const again = t.post(t.reconciled.id, { consent: preview.consent }, "admin-merge");
    const onOther = t.post(t.ready.id, { consent: preview.consent }, "admin-merge");
    gh.release();
    const [a, b, c] = (await Promise.all([first, again, onOther])).map((res) => res.body.result);
    assert.equal(a.status, "merged");
    assert.equal(b.status, "merged");
    assert.equal(b.joined, true, "not 'confirmation already used'");
    assert.equal(c.joined, true);
    assert.equal(gh.merges().length, 1);
    const audit = t.actions("pr-admin-merge");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].clicks, 3);
    assert.notEqual(t.supervisor.store.question(t.ready.id).status, "open", "the duplicate card is cleared");
    assert.notEqual(t.supervisor.store.question(t.reconciled.id).status, "open");
    assert.deepEqual(a.clearedCards, [t.ready.id]);
  } finally {
    t.cleanup();
  }
});

// ─── "merge" sent as an answer ───────────────────────────────────────────

test("'merge' answered on a merge card is refused visibly and logged, never a silent close with nothing merged", async () => {
  const gh = fakeGh();
  const t = twoCards(gh);
  try {
    const r = await t.supervisor.answerQuestion(t.reconciled.id, "merge");
    assert.equal(r.delivery.status, "blocked");
    assert.equal(r.delivery.outcome, "refused");
    assert.match(r.delivery.detail, /Not merged/);
    assert.equal(t.supervisor.store.question(t.reconciled.id).status, "open");
    assert.equal(gh.calls.length, 0);
    const [logged] = t.actions("pr-merge");
    assert.equal(logged.haltReason, "merge_answer_not_a_merge");
  } finally {
    t.cleanup();
  }
});

// ─── the registry itself ─────────────────────────────────────────────────

test("merge attempts key one PR however it is spelled and keep a finished outcome for a while", async () => {
  assert.equal(mergeAttemptKey("Acme/WebApp#42"), mergeAttemptKey("acme/webapp#42"));
  assert.equal(mergeAttemptKey("not a pr"), null);
  let now = Date.parse("2026-12-03T15:00:00Z");
  const attempts = new MergeAttempts({ now: () => now });
  let runs = 0;
  const [one, two] = await Promise.all([
    attempts.run("Acme/WebApp#42", { kind: "merge" }, async () => { runs += 1; return { ok: false, status: "halted", reason: "review_required", detail: "needs a review" }; }),
    attempts.run("acme/webapp#42", { kind: "merge" }, async () => { runs += 1; return { ok: true, status: "merged" }; })
  ]);
  assert.equal(runs, 1);
  assert.equal(two.joined, true);
  assert.equal(two.outcome, one.outcome);
  assert.equal(attempts.view("acme/other#1"), null, "another PR has none");
  assert.equal(attempts.view("acme/webapp#42").status, "halted");
  now += 7 * 60 * 60_000;
  assert.equal(attempts.view("acme/webapp#42"), null, "an old outcome is not shown");
});

// The owner's live settings since 2026-12-04 (set from his iPhone):
// mergePolicy manual_confirm, admin merge on approval off. A plain Merge on a
// PR that only lacks the required review must say so on the card and in the
// log, never vanish; nothing is waived and nothing reaches GitHub's merge.
test("with manual_confirm and admin merge off, Merge on a review-blocked PR says why on the card and is logged", async () => {
  const gh = fakeGh({ view: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" } });
  const t = twoCards(gh);
  try {
    const prefs = t.supervisor.store.preferences();
    assert.equal(prefs.mergePolicy, "manual_confirm");
    assert.notEqual(prefs.allowAdminMergeOnOwnerApproval, true);
    const result = await t.supervisor.actCard(t.ready.id, { op: "merge", actor: "owner" });
    assert.equal(result.ok, false);
    assert.equal(gh.merges().length, 0, "no merge was sent: the review is not waived");
    assert.match(String(result.detail ?? ""), /review/i, "the reason names the missing review");
    const attempt = t.cardFor(t.ready.id)?.mergeAttempt;
    assert.equal(attempt?.status, "halted", "the outcome stays on the card");
    assert.match(String(attempt?.detail ?? ""), /review/i);
    assert.ok(t.actions().some((a) => a.prRef === PR && a.status !== "done"), "the refusal is in the action log");
    assert.equal(t.supervisor.store.question(t.ready.id).status, "open", "the card stays for the owner's decision");
  } finally {
    t.cleanup();
  }
});

// The owner's live policy since 2026-12-05: mergePolicy admin_when_owner_approves
// (allowAdminMergeOnOwnerApproval kept in sync). His own Merge on a PR that only
// lacks the required review runs the guarded admin path once: full preflight,
// only the review waived, one GitHub merge however many clicks, logged as an
// admin merge, and every card for the PR cleared.
test("with admin_when_owner_approves, rapid Merge clicks on a review-blocked PR make one guarded admin merge", async () => {
  const gh = fakeGh({ view: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" } });
  const t = twoCards(gh);
  try {
    t.supervisor.store.savePreferences(normalizePreferences({ ...t.supervisor.store.preferences(), mergePolicy: "admin_when_owner_approves", allowAdminMergeOnOwnerApproval: true }));
    gh.hold();
    const clicks = [t.ready.id, t.reconciled.id, t.ready.id].map((id) => t.supervisor.actCard(id, { op: "merge", actor: "owner" }));
    await new Promise((resolve) => setImmediate(resolve));
    gh.release();
    const results = await Promise.all(clicks);
    const merges = gh.merges();
    assert.equal(merges.length, 1, "one merge reached GitHub");
    assert.ok(merges[0].includes("--admin"), "only the required review is waived, via --admin");
    assert.ok(results.every((r) => r.ok === true), JSON.stringify(results.map((r) => [r.status, r.detail])));
    const logged = t.actions("pr-admin-merge");
    assert.equal(logged.length, 1, "one admin merge in the action log");
    assert.equal(logged[0].clicks, 3);
    assert.notEqual(t.supervisor.store.question(t.ready.id).status, "open");
    assert.notEqual(t.supervisor.store.question(t.reconciled.id).status, "open");
  } finally {
    t.cleanup();
  }
});

test("with admin_when_owner_approves, failing CI is still never waived", async () => {
  const gh = fakeGh({ view: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] } });
  const t = twoCards(gh);
  try {
    t.supervisor.store.savePreferences(normalizePreferences({ ...t.supervisor.store.preferences(), mergePolicy: "admin_when_owner_approves", allowAdminMergeOnOwnerApproval: true }));
    const result = await t.supervisor.actCard(t.ready.id, { op: "merge", actor: "owner" });
    assert.equal(result.ok, false);
    assert.equal(gh.merges().length, 0, "nothing merged over failing CI");
    assert.equal(t.cardFor(t.ready.id)?.mergeAttempt?.status, "halted", "the refusal stays on the card");
  } finally {
    t.cleanup();
  }
});

// Codex (#466): a Merge & Deploy that joins a plain Merge already running for
// the PR keeps its deploy request. One GitHub merge, one deploy request (even
// with two such clicks), and none when the merge did not succeed.
test("a Merge & Deploy that joins a running plain Merge still sends its deploy request, once", async () => {
  const gh = fakeGh();
  const t = twoCards(gh);
  try {
    const deploys = [];
    t.supervisor.sendOwnerMessage = async (key, message) => { deploys.push({ key, message }); return { delivery: { status: "sent" } }; };
    gh.hold();
    const plain = t.supervisor.actCard(t.ready.id, { op: "merge", actor: "owner" });
    await new Promise((resolve) => setImmediate(resolve));
    const withDeploy = [t.reconciled.id, t.ready.id].map((id) => t.supervisor.actCard(id, { op: "merge_and_deploy", actor: "owner" }));
    await new Promise((resolve) => setImmediate(resolve));
    gh.release();
    const [first, ...joined] = await Promise.all([plain, ...withDeploy]);
    assert.equal(gh.merges().length, 1, "one GitHub merge");
    assert.equal(first.ok, true);
    assert.equal(deploys.length, 1, "exactly one deploy request for the joined Merge & Deploy");
    assert.match(deploys[0].message, /post-merge deployment/);
    assert.ok(joined.some((r) => r.kind === "merge_and_deploy" && /deploy/.test(r.detail)), "the joined click says its deploy went out");
    assert.equal(t.actions("pr-merge-deploy-request").length, 1, "logged once");
  } finally {
    t.cleanup();
  }
});

test("a joined Merge & Deploy sends no deploy when the merge did not go through", async () => {
  const gh = fakeGh({ view: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" } });
  const t = twoCards(gh);
  try {
    const deploys = [];
    t.supervisor.sendOwnerMessage = async (key, message) => { deploys.push({ key, message }); return { delivery: { status: "sent" } }; };
    const results = await Promise.all([
      t.supervisor.actCard(t.ready.id, { op: "merge", actor: "owner" }),
      t.supervisor.actCard(t.reconciled.id, { op: "merge_and_deploy", actor: "owner" })
    ]);
    assert.equal(gh.merges().length, 0);
    assert.equal(deploys.length, 0, "no deploy request without a merge");
    assert.ok(results.every((r) => r.ok === false));
  } finally {
    t.cleanup();
  }
});
