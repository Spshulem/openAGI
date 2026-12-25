import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentHost } from "../src/agent-host.js";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { ownerPrincipal } from "../src/owner-authority.js";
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

test("a reply and a working link are not proof of a live narrated recording or resubmission", t => {
  const dataDir = directory(t);
  const messages = [
    owner("demo", "Record a live narrated walkthrough for the marketplace, upload the demo video and resubmit the app.", -60),
    reply("demo", "All set. Recorded a live narrated walkthrough for the marketplace, uploaded the demo video and resubmitted the app. Verified playback: https://example.org/demo.mp4 returned HTTP 200.", -59)
  ];
  const first = new RequestsLedgerStore({ dataDir }).reconcile({ messages, now }).items[0];
  assert.notEqual(first.stage, "done");
  assert.equal(first.acceptanceEvidence, null);
  new RequestsLedgerStore({ dataDir }).recordCaptured([{ ...first, stage: "done", status: "done",
    closedBy: "auto_shipped", acceptanceEvidence: { kind: "reported_verification" } }]);
  const later = new RequestsLedgerStore({ dataDir }).reconcile({ messages: [], now: now + 22 * 86400000 }).items[0];
  assert.equal(later.id, first.id);
  assert.notEqual(later.stage, "done");
  assert.equal(later.acceptanceEvidence, null);
});

test("upload and submission words in a bug subject do not require artifact proof", () => {
  const dataDir = directory({ after() {} });
  const messages = [
    owner("upload-bug", "Fix the upload validation bug.", -60),
    reply("upload-bug", "All set. The upload validation bug is fixed; all tests passed and the result is done.", -59)
  ];
  const item = new RequestsLedgerStore({ dataDir }).reconcile({ messages, now }).items[0];
  assert.equal(item.stage, "done");
});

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
    [["old-idle", "closed_without_proof"]]);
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

test("spoken project changes preserve distinct acceptance gates and the end of a long brief", () => {
  const store = new RequestsLedgerStore();
  const brief = "Please run the video benchmark and send the evidence. And then for the Recorder, the goal is to fully QA the latest Mac version. " + "Review the playback path. ".repeat(230) + "Do not publish until I approve.";
  store.reconcile({messages:[owner("speech", brief, -5)], now});
  const recovered = store.reconcile({messages:[], now}).items;
  assert.equal(recovered.length, 2);
  const mac = recovered.find(row => row.text.includes("Recorder"));
  assert.ok(mac);
  assert.match(mac.scopeTurns[0].text, /Do not publish until I approve/);
  assert.doesNotMatch(mac.scopeTurns[0].text, /benchmark/);
  assert.ok(recovered.every(row => row.stage !== "done"));
});

test("archive repair only admits attributable owner work; it cannot overwrite newer decisions", () => {
  const store = new RequestsLedgerStore();
  const confirmed = {metadata:{authority:{kind:"owner"}}};
  const ask = owner("old", "Investigate onboarding delays and verify sign in.", -30, confirmed);
  const history = [ask, owner("machine","Create a second project from a tool result.",-25),
    owner("private","Inspect this private request without capture.",-22,{metadata:{...confirmed.metadata,noCapture:true}}),
    owner("stop","Do not act on that named project again.",-21,{metadata:{...confirmed.metadata,ownerDirectiveControl:true}})];
  store.recoverOwnerHistory(history, {now});
  const result = store.reconcile({messages:[], now}).items;
  assert.deepEqual(result.map(r=>r.messageId), ["old"]);
  store.setStatus(result[0].id,{status:"dismissed",now});
  store.recoverOwnerHistory(history, {now});
  assert.equal(store.reconcile({messages:[], now}).items[0].status,"dismissed");
});

test("a provider refusal does not orphan authenticated Supervisor intake", async t => {
  const fleetSupervisor = new FleetSupervisor({dataDir: directory(t)});
  const host = new AgentHost({
    store: new InMemoryAgentStore(), runtime: {fleetSupervisor},
    modelProvider: {budgetGuard: { check() {
      const pending = fleetSupervisor.requestsLedger.reconcile({messages:[]}).items;
      assert.equal(pending.length, 1);
      assert.match(pending[0].text, /QA the installer/);
      assert.equal(pending[0].handoffConfirmed, false);
      throw Object.assign(new Error("Capacity"), {code:"BUDGET_EXCEEDED"});
    }}}
  });
  await assert.rejects(host.handleMessage({
    text:"QA the installer and verify upgrade behavior.", sessionId:"devices:supervisor:main",
    routeTo:false, metadata:{thread:"supervisor"}
  }, {principal:ownerPrincipal("owner")}), {code:"BUDGET_EXCEEDED"});
});

test("a repeat sweep cannot reopen verified work removed by ledger retention", t => {
  const dataDir = directory(t);
  const store = new RequestsLedgerStore({dataDir});
  const msg = owner("closed", "Check the enrollment flow and confirm the device is listed.", -20, {metadata:{authority:{kind:"owner"}}});
  const done = store.reconcile({messages:[msg], now}).items[0];
  store.recordCaptured([{...done,stage:"done"}, ...Array.from({length:400}, (_,index) => ({id:"other"+index,stage:"moving_forward"}))]);
  assert.equal(new RequestsLedgerStore({dataDir}).recoverOwnerHistory([msg], {now}), 0);
});

test("rotated owner corrections travel with the original across a restart", t => {
  const dataDir = directory(t);
  const authority = {kind:"owner"};
  const messages = [
    owner("first", "Repair the export cursor and verify 42 rows are returned.", -120, {metadata:{authority}}),
    owner("change", "Correction: use 43 rows, and don't push.", -110, {metadata:{authority, replyToMessageId:"first"}})
  ];
  const first = new RequestsLedgerStore({dataDir});
  first.recoverOwnerHistory(messages, {now});
  const restarted = new RequestsLedgerStore({dataDir});
  assert.equal(restarted.recoverOwnerHistory(messages, {now}), 0);
  const {items} = restarted.reconcile({messages:[], now});
  assert.equal(items.length, 1);
  assert.equal(items[0].scopeTurns.length, 2);
  assert.match(items[0].scopeTurns.at(-1).text, /43 rows.*don't push/);
  assert.equal(items[0].handoffConfirmed, false);
});

test("single-turn intake keeps unthreaded corrections with the rotated owner request", t => {
  const dataDir = directory(t);
  const verified = { metadata: { authority: { kind: "owner" } } };
  const messages = [
    owner("export", "Repair the export cursor and verify 42 rows are returned.", -120, verified),
    owner("change", "Correction: use 43 rows, and don't push.", -110, verified),
    owner("limit", "Actually, keep this local and verify 44 rows.", -105, verified)
  ];
  for (const message of messages) {
    assert.equal(new RequestsLedgerStore({ dataDir }).recoverOwnerHistory([message], { now }), 1);
  }
  const restarted = new RequestsLedgerStore({ dataDir });
  assert.equal(restarted.recoverOwnerHistory(messages, { now }), 0);
  const { items } = restarted.reconcile({ messages: [], now });
  assert.equal(items.length, 1);
  assert.equal(items[0].rootMessageId, "export");
  assert.deepEqual(items[0].scopeTurns.map(turn => turn.text), messages.map(msg => msg.content));
  assert.equal(items[0].handoffConfirmed, false);
  assert.notEqual(items[0].stage, "done");
});

test("a correction cannot jump over a dismissed request to an earlier unrelated task", () => {
  const ledger = new RequestsLedgerStore();
  const verified = { metadata: { authority: { kind: "owner" } } };
  const first = owner("first", "Audit website navigation and the mobile menu.", -30, verified);
  const second = owner("second", "Repair the export cursor and verify 42 rows.", -20, verified);
  const { items } = ledger.reconcile({ messages: [first, second], now });
  ledger.setStatus(items.find(row => row.messageId === "second").id, { status: "dismissed", now });
  ledger.recoverOwnerHistory([owner("later", "Correction: use 43 rows, and don't push.", -10, verified)], { now });
  const rows = ledger.reconcile({ messages: [], now }).items;
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.messageId === "second").status, "dismissed");
  assert.equal(rows.find(row => row.messageId === "first").scopeTurns.length, 1);
});

test("single-turn retries survive rotation as one scope with all attempts", t => {
  const dataDir = directory(t);
  const input = [1, 2, 3].map(n => owner("retry-" + n, "Repair the export cursor and verify 42 rows are returned.", -10 + n,
    { metadata: { authority: { kind: "owner" } } }));
  for (const message of input) {
    const store = new RequestsLedgerStore({ dataDir });
    assert.equal(store.recoverOwnerHistory([message], { now }), 1);
    assert.equal(store.recoverOwnerHistory([message], { now }), 0);
  }
  const ledger = new RequestsLedgerStore({ dataDir });
  const rows = ledger.reconcile({ messages: [], now }).items;
  assert.equal(rows.length, 1);
  const expected = buildOwnerRequestsLedger({ messages: input, now }).items[0];
  for (const key of ["id", "rootMessageId", "messageId", "mergedIds", "attempts", "turnCount", "scopeTurns"]) {
    assert.deepEqual(rows[0][key], expected[key], key);
  }
  ledger.setStatus(expected.mergedIds[1], { status: "dismissed", now });
  assert.equal(ledger.recoverOwnerHistory(input, { now }), 0);
  assert.equal(ledger.reconcile({ messages: [], now }).items[0].status, "dismissed");
});

test("explicit replies to intermediate retries find their original scope across restarts", t => {
  const authority = { kind: "owner" };
  const burst = [1, 2, 3].map(n => owner("try-" + n, "Repair the export cursor and verify 42 rows are returned.",
    -240 + n, { metadata: { authority } }));
  const change = owner("fix", "Correction: use 43 rows, and don't push.", -1,
    { metadata: { authority, replyToMessageId: "try-2" } });
  for (const groups of [[burst], burst.map(m => [m])]) {
    const dataDir = directory(t);
    const store = () => new RequestsLedgerStore({ dataDir });
    for (const messages of groups) store().recoverOwnerHistory(messages, { now });
    store().recoverOwnerHistory([owner("other", "Review onboarding for the website.", -10, { metadata: { authority } })], { now });
    assert.equal(store().recoverOwnerHistory([change], { now }), 1);
    assert.equal(store().recoverOwnerHistory([...burst, change], { now }), 0);
    const { items } = store().reconcile({ messages: [], now });
    assert.equal(items.length, 2);
    const row = items.find(r => r.rootMessageId === "try-1");
    assert.equal(row.attempts, 3);
    assert.equal(row.scopeTurns.length, 2);
    assert.equal(row.scopeTurns.at(-1).text, change.content);
    assert.equal(row.handoffConfirmed, false);
  }
});

test("a later repeated instruction does not erase a correction or cross an intervening task", () => {
  const ledger = new RequestsLedgerStore();
  const task = "Repair the export cursor and verify 42 rows are returned.";
  const inputs = [task, "Correction: don't push; test locally.", "Check the Android keyboard.", task];
  for (const [i, text] of inputs.entries()) {
    ledger.recoverOwnerHistory([owner("step-" + i, text, -10 + i, { metadata: { authority: { kind: "owner" } } })], { now });
  }
  const { items } = ledger.reconcile({ messages: [], now });
  assert.equal(items.length, 3);
  assert.equal(items.find(row => row.rootMessageId === "step-3").attempts, 1);
  assert.match(items.find(row => row.rootMessageId === "step-0").scopeTurns.at(-1).text, /don't push/);
});

test("all retry identities stay captured and subsequent credential cleanup reaches retained scope", t => {
  const dataDir = directory(t);
  const input = [1,2,3].map(n => owner("attempt-" + n, "Review the example string DEMO_ONLY and fix the export.", -10 + n, {metadata:{authority:{kind:"owner"}}}));
  const ledger = new RequestsLedgerStore({dataDir});
  assert.equal(ledger.recoverOwnerHistory(input, {now}), 1);
  assert.equal(ledger.recoverOwnerHistory(input, {now}), 0);
  ledger.scrubHistory(value => value.replaceAll("DEMO_ONLY", "[removed]"));
  const [item] = new RequestsLedgerStore({dataDir}).reconcile({messages:[],now}).items;
  assert.doesNotMatch(JSON.stringify(item), /DEMO_ONLY/);
  assert.equal(item.attempts,3);
  assert.equal(item.scopeTurns.length,1);
});

test("two actual destinations cannot fall through to an unrelated guessed owner or a single completion", () => {
  const store = new RequestsLedgerStore();
  const first = owner("shared", "Check team activity and verify desktop handoffs.", -20);
  const answer = reply("shared","I will follow up in paseo:host.unrelated.", -18);
  const followThroughWatches = ["desktop","team"].map(name => ({
    originMessageId: "shared", threadKey: "coding:" + name, sentAt: at(-19)
  }));
  const current = store.reconcile({messages:[first,answer],followThroughWatches,now}).items[0];
  const rotated = store.reconcile({messages:[],followThroughWatches:followThroughWatches.slice(0,1),now}).items[0];
  for (const row of [current,rotated]) {
    assert.equal(row.threadKey,null);
    assert.deepEqual(row.deliveryThreads,["coding:desktop","coding:team"]);
    assert.notEqual(row.stage,"done");
    assert.ok(row.suggestedActions.every(a => a.kind !== "retry"));
  }
});
