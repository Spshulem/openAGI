import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { deriveGoalContract, evaluateGoalCompletion } from "../src/fleet/goal-contract.js";
import { buildOwnerRequestsLedger, RequestsLedgerStore } from "../src/fleet/requests-ledger.js";

const now = Date.parse("2026-12-13T12:00:00Z");
const at = (minutes = 0) => new Date(now + minutes * 60_000).toISOString();
const owner = (id, content, minutes, extra = {}) => ({ id, role: "user", content, createdAt: at(minutes), ...extra });
const reply = (id, content, minutes) => ({ role: "assistant", content, createdAt: at(minutes), metadata: { replyToMessageId: id } });

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("mixed owner asks keep separate owners, constraints and acceptance evidence", () => {
  const messages = [
    owner("mixed", "Fix Alpha's nightly import in paseo:host.alpha; separately, investigate Beta's billing export in paseo:host.beta. For both, do not deploy.", -12),
    reply("mixed", "Alpha: nightly import resolved and verified against the fixture. The Alpha nightly import returned all 12 rows.\nBeta: billing export investigation is still pending.", -11),
    owner("beta-fix", "Correction: Beta billing export is read-only.", -10, { metadata: { replyToMessageId: "mixed" } }),
    reply("beta-fix", "Beta billing export: I have not verified the result yet.", -9)
  ];
  const state = { organization: { projects: [
    { id: "alpha", name: "Alpha", pinned: true }, { id: "beta", name: "Beta", pinned: true }
  ] }, snapshot: { threads: [
    { key: "paseo:host.alpha", state: "idle" }, { key: "paseo:host.beta", state: "idle" }
  ] } };
  const { items, counts } = buildOwnerRequestsLedger({ messages, state, now });
  assert.equal(counts.total, 2);
  const alpha = items.find(item => item.project === "Alpha");
  const beta = items.find(item => item.project === "Beta");
  assert.notEqual(alpha.id, beta.id);
  assert.equal(alpha.threadKey, "paseo:host.alpha");
  assert.equal(beta.threadKey, "paseo:host.beta");
  assert.match(alpha.text, /do not deploy/);
  assert.match(beta.text, /do not deploy/);
  assert.equal(alpha.closedBy, "auto_shipped");
  assert.match(alpha.acceptanceEvidence.summary, /returned all 12 rows/);
  assert.equal(beta.stage, "moving_forward");
  assert.equal(beta.closedBy, null);
  assert.match(beta.scopeTurns.at(-1).text, /read-only/);
  assert.equal(alpha.scopeTurns.length, 1);
});

test("source receipt recovers accountability after rotation without replay or outcome inference", (t) => {
  const dir = directory(t);
  const original = owner("do-job", "Repair the export cursor and verify 42 rows are returned.", -120);
  const assistant = reply("do-job", "Handoff timed out; the message may have been sent.", -119);
  const first = new RequestsLedgerStore({ dataDir: dir }).reconcile({ messages: [original, assistant], now }).items[0];
  assert.equal(first.deliveryUncertain, true);
  assert.ok(first.suggestedActions.some(action => action.id === "verify_delivery"));
  assert.ok(!first.suggestedActions.some(action => action.kind === "retry"));

  const savedReceipt = new RequestsLedgerStore({ dataDir: dir });
  savedReceipt.reconcile({ messages: [original, assistant],
    followThroughWatches: [{ originMessageId: "do-job", threadKey: "paseo:host.export", sentAt: at(-118) }], now });
  const noWatch = new RequestsLedgerStore({ dataDir: dir }).reconcile({ messages: [original, assistant], now }).items[0];
  assert.equal(noWatch.threadKey, "paseo:host.export");
  assert.equal(noWatch.deliveryUncertain, false);

  const correction = owner("correction", "Correction: use 43 rows, and don't push.", -110, { metadata: { replyToMessageId: "do-job" } });
  const followThroughWatches = [{ originMessageId: "do-job", threadKey: "paseo:host.export", sentAt: at(-118) }];
  const store = new RequestsLedgerStore({ dataDir: dir });
  const reloaded = store.reconcile({ messages: [correction], followThroughWatches, now }).items[0];
  assert.equal(reloaded.id, first.id);
  assert.equal(reloaded.rootMessageId, "do-job");
  assert.equal(reloaded.threadKey, "paseo:host.export");
  assert.equal(reloaded.handoffConfirmed, true);
  assert.equal(reloaded.deliveryUncertain, false);
  assert.equal(reloaded.stage, "moving_forward");
  assert.match(reloaded.scopeTurns[0].text, /42 rows/);
  assert.match(reloaded.scopeTurns[1].text, /43 rows.*don't push/);

  const anotherRestart = new RequestsLedgerStore({ dataDir: dir });
  const { items } = anotherRestart.reconcile({ messages: [correction], now: now + 120 * 86_400_000 });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, first.id);
  assert.equal(items[0].scopeTurns.length, 2);
  assert.equal(items[0].threadKey, "paseo:host.export");
});

test("matching PR or a retry does not prove the requested workflow or cross repository boundaries", () => {
  const messages = [
    owner("deploy", "Verify the export on production from org/service#71 after deployment.", -12),
    reply("deploy", "org/service#71 merged. Production verification is still pending.", -11),
    owner("merge", "Merge other/service#71.", -10),
    reply("merge", "The merge retry was queued.", -9),
    owner("same", "Fix exporter serialization in paseo:host.shared.", -8),
    reply("same", "Sent to paseo:host.shared.", -7),
    owner("other", "Add billing alert banners in paseo:host.shared.", -6),
    reply("other", "Sent to paseo:host.shared.", -5)
  ];
  const { items } = buildOwnerRequestsLedger({
    messages, now, state: { terminalPrs: { "org/service#71": { state: "MERGED", verifiedAt: at(-11) } } }
  });
  assert.equal(items.length, 4);
  const first = items.find(item => item.messageId === "deploy");
  assert.equal(first.stage, "moving_forward");
  assert.match(first.statusReason, /outcome still needs verification/);
  assert.equal(items.find(item => item.messageId === "merge").stage, "moving_forward");
});

test("retention drops closed history before any open requests, regardless of read filters", (t) => {
  const dir = directory(t);
  const store = new RequestsLedgerStore({ dataDir: dir });
  const captured = Array.from({ length: 425 }, (_, index) => ({
    id: `req_${index}`, stage: "moving_forward", status: "moving_forward",
    summary: `fix exporter row ${index}`, createdAt: at(-index), updatedAt: at(-index)
  }));
  store.recordCaptured([...captured, { id: "done", stage: "done", status: "done", updatedAt: at() }]);
  const reopened = new RequestsLedgerStore({ dataDir: dir });
  assert.equal(reopened.reconcile({ statusFilter: "done", now }).items.length, 0);
  assert.equal(reopened.reconcile({ limit: 1, now }).counts.open, captured.length);
});

test("active work recovers an exact owner, rejects ambiguous PR ownership, and reopens changed acceptance", async (t) => {
  const dir = directory(t);
  let clock = now;
  const activeWork = new ActiveWorkManager({ dir, now: () => clock });
  const ask = "Fix the invoice delivery counts";
  const tracked = activeWork.trackWork({ goal: ask, originalAsk: ask, prRef: "org/app#12", threadKey: "codex:s1", doneCriteria: "All invoices counted" });
  const orphan = activeWork.trackWork({ goal: "Finish the billing PR", prRef: "org/app#34" });
  const copy = activeWork.trackWork({ goal: "Rewrite the billing notice", project: "app", repo: "org/app" });
  const liveSessions = [
    { key: "paseo:host.reimported", kind: "paseo", meta: { aliases: ["codex:s1"] } },
    { key: "paseo:host.lookalike", title: ask, prRefs: ["org/app#12"] },
    { key: "paseo:host.pr1", prRefs: ["org/app#34"] },
    { key: "paseo:host.pr2", prRefs: ["org/app#34"] },
    { key: "paseo:host.title-only", title: "Rewrite the billing notice", repo: "org/app" }
  ];
  assert.deepEqual(activeWork.autoBindUnassignedGoals(liveSessions), [{ itemId: tracked.item.id, threadKey: "paseo:host.reimported" }]);
  assert.equal(activeWork.state.items.find(item => item.id === orphan.item.id).owner.threadKey, null);
  assert.equal(activeWork.state.items.find(item => item.id === copy.item.id).owner.threadKey, null);
  await activeWork.verifyGoalProgress({ id: tracked.item.id, ownerConfirmedDone: true, cursor: { processed: 42, remaining: 0 } });
  clock += 60_000;
  const { item } = await activeWork.actOnWork(tracked.item.id, { op: "update_tracking", acceptanceCriteria: "Verify the total against 43 invoices in the reconciled CSV." });
  assert.equal(item.state, "active");
  assert.equal(item.outcomeVerified, false);
  assert.equal(item.verifiedAt, null);
  assert.equal(item.cursor, null);
  assert.equal(item.originalAsk, ask);
  assert.match(item.acceptanceCriteria, /43 invoices/);
  assert.equal(item.owner.threadKey, "paseo:host.reimported");
  const persisted = new ActiveWorkManager({ dir }).state.items.find(saved => saved.id === tracked.item.id);
  assert.equal(persisted.goalUpdatedAt, at(1));
  assert.equal(persisted.outcomeVerified, false);
});

test("goal contract requires evidence for explicit acceptance and retains later owner correction", () => {
  const thread = {
    key: "paseo:host.exact", agentStatus: "idle", lastUserText: "Repair the totals returned by the export.",
    lastUserAt: at(-5), lastAgentAt: at(-4), lastAgentText: "All requirements are met. All checks passed."
  };
  const activeGoal = {
    goal: thread.lastUserText, acceptanceCriteriaExplicit: true,
    acceptanceCriteria: "Verify the export returns 42 invoice rows."
  };
  const contract = deriveGoalContract(thread, { activeGoal, now });
  assert.notEqual(evaluateGoalCompletion(contract, thread).verdict, "verified_done");
  const verified = { ...thread, lastAgentAt: at(-3), lastAgentText: "All requirements are met. Verified the export returned 42 invoice rows." };
  assert.equal(evaluateGoalCompletion(contract, verified).verdict, "verified_done");
  assert.notEqual(evaluateGoalCompletion(contract, { ...verified, lastAgentText: verified.lastAgentText.replace("42", "41") }).verdict, "verified_done");
  const corrected = { ...verified, lastUserAt: at(-2), lastUserText: "Correction: keep all work local only. Do not deploy." };
  const amended = deriveGoalContract(corrected, { activeGoal, existingContract: { ...contract, status: "verified_done" }, now });
  assert.equal(amended.scopeAmendments.at(-1).text, corrected.lastUserText);
  assert.equal(amended.status, "active");
  assert.notEqual(evaluateGoalCompletion(amended, corrected).verdict, "verified_done");
  assert.equal(amended.localOnly, true);
  const edited = deriveGoalContract(corrected, {
    activeGoal: { ...activeGoal, acceptanceCriteria: "Verify the export returns 43 invoice rows.", goalUpdatedAt: at() },
    existingContract: amended, now
  });
  assert.equal(edited.localOnly, true);
  assert.equal(edited.deployAuthorized, false);
  assert.equal(edited.scopeAmendments.at(-1).text, corrected.lastUserText);
});

test("short acceptance identifiers require positive evidence for the exact subject", () => {
  for (const [criterion, subject] of [["API working", "API"], ["Verify CSV", "CSV"], ["UI working", "UI"]]) {
    const thread = {
      key: "paseo:host.exact", agentStatus: "idle", lastUserText: "Repair the totals returned by the export.",
      lastUserAt: at(-5), lastAgentAt: at(-4), lastAgentText: "All requirements are met. All checks passed."
    };
    const activeGoal = { goal: thread.lastUserText, acceptanceCriteriaExplicit: true, acceptanceCriteria: criterion };
    const contract = deriveGoalContract(thread, { activeGoal, now });
    const verdict = evidence => evaluateGoalCompletion(contract, {
      ...thread, lastAgentAt: at(-3), lastAgentText: "All requirements are met. " + evidence
    }).verdict;
    assert.equal(verdict("Verified the " + subject.toLowerCase() + "."), "verified_done");
    assert.notEqual(verdict("Unrelated checks passed."), "verified_done");
    assert.notEqual(verdict(subject + " not working."), "verified_done");
  }
});

test("old closure heuristics cannot hide unresolved work after source rotation", (t) => {
  const dir = directory(t);
  const store = new RequestsLedgerStore({ dataDir: dir });
  store.recordCaptured([
    { id: "old-idle", stage: "done", status: "done", closedBy: "auto_verified_stale", summary: "Check old exporter backlog", updatedAt: at(-60_000) },
    { id: "owner-done", stage: "done", status: "done", closedBy: "owner_override", summary: "Verified by owner", updatedAt: at(-60_000) }
  ]);
  assert.deepEqual(new RequestsLedgerStore({ dataDir: dir }).reconcile({ now }).items.map(item => [item.id, item.stage]),
    [["old-idle", "moving_forward"]]);
});

test("numbered independent asks are separate while dependent steps stay together", () => {
  const messages = [owner("list", "1. Fix invoice serialization.\n2. Rewrite onboarding banners.", -6),
    owner("steps", "1. Repair the report generator.\n2. Run the report smoke tests and verify the generator.", -5)];
  const { items } = buildOwnerRequestsLedger({ messages, now });
  assert.equal(items.filter(item => item.rootMessageId === "list").length, 2);
  assert.equal(items.filter(item => item.rootMessageId === "steps").length, 1);
});

test("paired Requests finds a late owner and refuses a page duplicated by re-ranking", async t => {
  const { createFleetRoute } = await import("../src/fleet/routes.js");
  const ask = "Repair the Cedar storefront checkout and check for duplicate receipts.";
  const rows = Array.from({length: 200}, (_, i) => ({id: "id_" + i, goal: "Unrelated change " + i}));
  const late = { id: "last", originalAsk: ask, owner: { threadKey: "coding:cedar" } };
  let torn = false;
  const supervisor = {
    getState: () => ({ snapshot: { threads: [{key: "coding:cedar", state:"idle"}] }}),
    getPortfolio: async () => ({ projects: [] }),
    getActiveWork: async ({offset}) => ({
      offset, totalMatching: 201, items: offset === 0 ? rows : [torn ? rows[0] : late]
    })
  };
  const route = createFleetRoute({ supervisor, dataDir: directory(t),
    getSupervisorChatMessages: () => [owner("source", ask, -10)], now: () => now });
  const read = () => route("GET", "/fleet/api/requests", new URL("http://localhost/fleet/api/requests"), async () => ({}));
  const response = await read();
  assert.equal(response.status, 200);
  assert.equal(response.body.items[0]?.threadKey, "coding:cedar");
  torn = true;
  assert.equal((await read()).status, 503);
});

test("a prior owner hold still applies after the request rotates out, until that hold is lifted", t => {
  const dataDir = directory(t); const store = new RequestsLedgerStore({dataDir});
  const message = owner("rotate-task", "Prepare a production-ready support workflow for the hardware desk.", -30);
  store.reconcile({ messages: [message], now });
  const ownerDirective = target => target.requestIds?.includes("rotate-task") ? {kind: "hold"} : null;
  const again = new RequestsLedgerStore({dataDir});
  const [held] = again.reconcile({ messages: [], now, ownerDirective }).items;
  assert.equal(held.ownerDirective, "hold");
  assert.equal(held.status, "dismissed");
  assert.deepEqual(held.suggestedActions, []);
  assert.equal(held.acceptanceEvidence, null);
  const [reopened] = again.reconcile({ messages: [], now, ownerDirective: () => null }).items;
  assert.equal(reopened.ownerDirective, undefined);
  assert.notEqual(reopened.stage, "done");
});
