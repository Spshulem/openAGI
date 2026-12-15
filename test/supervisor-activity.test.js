import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeApprovedAction } from "../src/approval-executor.js";
import { summarizeSupervisorActivity } from "../src/fleet/activity-summary.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { foldTerminalOutcome } from "../src/fleet/terminal-prs.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ToolRegistry } from "../src/tool-registry.js";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const MIN = 60_000;
const DAY = 1440 * MIN;
const at = (ms = 0) => new Date(NOW - ms).toISOString();
const alpha = "paseo:host.alpha";
const fresh = () => ({
  at: at(MIN), enabled: true, sourceErrors: {},
  threads: [{ key: alpha, kind: "paseo", repo: "example/alpha", live: true, agentStatus: "running" }]
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-supervisor-activity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("message approval rate uses durable gate receipts, including approved messages that did not deliver", async (t) => {
  const dir = tempDir(t);
  let now = NOW - 30 * MIN;
  const store = new PendingActionStore({ dir, now: () => now });
  const tools = new ToolRegistry();
  tools.bindPendingActions(store);
  tools.register({ name: "fleet_send_message", needsConfirmation: true, supervisorAutoApprove: true, handler: (args) => {
    if (args.blocked) throw new Error("That session is unavailable.");
    return args.queue ? { status: "queued" } : { status: "sent", turnId: "recorded-turn" };
  } });
  tools.register({ name: "fleet_dispatch_goal", needsConfirmation: true, handler: () => ({ status: "sent" }) });
  const run = (tool, args, turn) => tools.invoke(tool, { key: alpha, ...args }, {
    sessionId: "supervisor", __owner: ownerPrincipal("owner", "test"), __turn: { isSupervisorThread: true, ...turn }
  });
  const settings = { autoApproveCategories: { session_messaging: "auto" } };
  const blocked = await run("fleet_send_message", { blocked: true }, { ...settings, intent: "Send a message to Alpha" });
  assert.equal(blocked.ok, false);
  await run("fleet_send_message", {}, { ...settings, intent: "yes", previousAssistantText: "Should I send the update to Alpha?" });
  await run("fleet_dispatch_goal", {}, { ...settings, intent: "Route this to Alpha" });
  // A receipt may retain a category label even when the owner actually assented.
  const receipts = [...store.activityReceipts()];
  assert.equal(receipts[0].approvalSource, "automatic");
  assert.equal(receipts[1].approvalSource, "owner");
  assert.equal(receipts[1].autoApproveCategory, "session_messaging");
  assert.equal(receipts[2].approvalSource, "automatic");

  const manual = store.enqueue({ toolName: "fleet_send_message", args: { queue: true, key: alpha } });
  const denied = store.enqueue({ toolName: "reply_to_coding_agent", args: { key: alpha } });
  const cancelled = store.enqueue({ toolName: "fleet_send_message", args: { key: alpha } });
  store.enqueue({ toolName: "fleet_send_message", args: { key: alpha } }); // still pending
  now += 10 * MIN;
  await executeApprovedAction({ tools, pendingActions: store }, manual.id);
  now += 10 * MIN;
  store.decide(denied.id, { decision: "deny", decidedBy: "owner:voice" });
  store.decide(cancelled.id, { decision: "deny", decidedBy: "system" });

  // Reopen from the journal to verify the same classification after restart.
  const loaded = new PendingActionStore({ dir, now: () => NOW });
  const summary = summarizeSupervisorActivity({ receipts: loaded.activityReceipts(), now: NOW, evidence: { snapshot: fresh() } });
  assert.deepEqual(summary.approvals.messages, {
    status: "recorded", automatic: 1, manual: 2, denied: 1, unknown: 0,
    resolved: 4, rate: 25, lowerBound: false, delivery: { confirmed: 1, queued: 1, unconfirmed: 1 }
  });
  assert.deepEqual(summary.approvals.categories, [{ category: "session_messaging", count: 2 }]);
  assert.deepEqual(summary.approvals.latency, { samples: 2, medianMs: 15 * MIN, p95Ms: 20 * MIN });
});

test("legacy ambiguity stays visible, projects use linked evidence, and the window uses decision time", () => {
  const base = { createdAt: at(31 * DAY), decidedAt: at(1), mode: "owner", status: "approved",
    toolName: "fleet_send_message", autoApproveCategory: "session_messaging", args: { key: alpha } };
  const rows = [
    { ...base, id: "legacy-category", claimedAt: at(7 * DAY), decidedBy: "owner:web:category:session_messaging" },
    { ...base, id: "legacy-ambiguous", decidedBy: "owner:web" },
    { ...base, id: "legacy-category", decidedBy: "owner:web:category:session_messaging" },
    { ...base, id: "too-old", claimedAt: at(7 * DAY + 1), approvalSource: "automatic" },
    { ...base, id: "launch", approvalSource: "automatic", toolName: "fleet_start_session", autoApproveCategory: "session_launch" },
    { ...base, id: "unmapped", approvalSource: "automatic", args: { key: "paseo:host.gone" } }
  ];
  const evidence = { snapshot: fresh(), organization: { threadAssignments: { [alpha]: { project: "Alpha product" } } } };
  const summary = summarizeSupervisorActivity({ receipts: rows, evidence, project: "alpha product", now: NOW });
  assert.equal(summary.approvals.messages.automatic, 1);
  assert.equal(summary.approvals.messages.unknown, 1);
  assert.equal(summary.approvals.messages.resolved, 2);
  assert.equal(summary.approvals.messages.rate, 50);
  assert.equal(summary.approvals.messages.lowerBound, true);
  assert.equal(summary.approvals.messages.status, "partial");
  assert.equal(summary.approvals.unattributed, 1);
  assert.deepEqual(summary.approvals.categories, [{ category: "session_launch", count: 1 }, { category: "session_messaging", count: 1 }]);
  const expanded = summarizeSupervisorActivity({ receipts: rows, evidence, days: 30, now: NOW });
  assert.equal(expanded.approvals.messages.automatic, 3);
  assert.equal(expanded.approvals.messages.resolved, 4);
  const noAttribution = summarizeSupervisorActivity({ receipts: [rows[1]], now: NOW });
  assert.equal(noAttribution.approvals.messages.rate, null, "an ambiguous receipt does not establish a 0% rate");
});

test("current owner wait excludes expired, snoozed, and informational items; agent counts omit failed sources", () => {
  const q = (id, age, fields) => ({ id, title: id, kind: "agent-ask", createdAt: at(age), status: "open", ...fields });
  const snapshot = fresh();
  snapshot.unknownPrefixes = ["paseo:offline."];
  snapshot.threads.push(
    { key: "paseo:offline.running", kind: "paseo", live: true, agentStatus: "running" },
    { key: "paseo:host.blocked", kind: "paseo", live: true, agentStatus: "waiting", state: "needs-human" },
    { key: "codex:idle", kind: "codex", live: true, agentStatus: "idle" },
    { key: "codex:unknown", kind: "codex", live: false, agentStatus: "running" },
    snapshot.threads[0]
  );
  const questions = [
    q("waiting", 120 * MIN, { threadKey: "paseo:host.blocked" }),
    q("snoozed", 10 * DAY, { snoozedUntil: at(-MIN) }),
    q("expired", 10 * DAY, { expiresAt: at() }),
    q("informational", 3 * DAY, { kind: "completed" }),
    q("reopened", 2 * DAY, { reopenedAt: at(MIN) })
  ];
  const receipts = [
    { id: "pending", status: "pending", createdAt: at(90 * MIN), summary: "Reply to a session" },
    { id: "old-expired", status: "pending", createdAt: at(DAY), expiresAt: at(), summary: "Expired" },
    { id: "executing", status: "executing", createdAt: at(DAY), summary: "Already executing" }
  ];
  const data = summarizeSupervisorActivity({ receipts, evidence: { snapshot, questions }, now: NOW });
  assert.equal(data.wait.item.id, "waiting");
  assert.equal(data.wait.item.ageMs, 120 * MIN);
  assert.equal(data.approvals.latency.medianMs, null);
  assert.deepEqual(data.agents, { status: "partial", asOf: snapshot.at, counts: { running: 1, blocked: 1, idle: 1, other: 1 } });
  const stale = summarizeSupervisorActivity({ receipts, evidence: { snapshot, questions: null }, now: NOW + 20 * MIN });
  assert.deepEqual(stale.agents, { status: "stale", asOf: snapshot.at, counts: null });
  assert.equal(stale.wait.status, "partial");
  assert.equal(stale.wait.item.id, "pending");
});

test("longest wait uses the current question lifetime and includes local remote self-fix decisions", (t) => {
  const reused = {
    id: "reused", title: "reused", kind: "agent-ask", status: "open",
    createdAt: at(2 * DAY), reopenedAt: at(MIN), liveSince: at(2 * MIN)
  };
  const resumed = summarizeSupervisorActivity({
    receipts: [], evidence: { snapshot: fresh(), questions: [reused] }, now: NOW
  });
  assert.equal(resumed.wait.item.id, "reused");
  assert.equal(resumed.wait.item.ageMs, 2 * MIN);
  const paseo = summarizeSupervisorActivity({
    receipts: [], evidence: {
      snapshot: { ...fresh(), threads: [{ key: "paseo:host.running", kind: "paseo", live: false, agentStatus: "running" }] }
    }, now: NOW
  });
  assert.equal(paseo.agents.counts.running, 1, "Paseo running status does not require a live peer");

  const dir = tempDir(t);
  const mirror = new RemoteFleetSupervisor({ nodeId: "remote-self-fix", dataDir: dir, runtime: {} });
  mirror.state.snapshot = fresh();
  mirror.state.questions = [];
  mirror.questionsAuthoritative = true;
  const local = mirror.selfFixHub.store.upsertQuestion({
    dedupeKey: "self-fix:activity", kind: "agent-ask", title: "Apply local fix?",
    body: "Review this local fix.", options: ["apply", "dismiss"]
  });
  const expired = mirror.selfFixHub.store.upsertQuestion({
    dedupeKey: "self-fix:expired", kind: "agent-ask", title: "Expired local fix?",
    body: "This should stay out of the activity wait.", options: ["apply", "dismiss"]
  });
  const expiredStored = mirror.selfFixHub.store.state.questions.find((question) => question.id === expired.id);
  Object.assign(expiredStored, { createdAt: at(2 * DAY), liveSince: at(2 * DAY), expiresAt: at() });
  const snoozed = mirror.selfFixHub.store.upsertQuestion({
    dedupeKey: "self-fix:snoozed", kind: "agent-ask", title: "Snoozed local fix?",
    body: "This should stay out of the activity wait.", options: ["apply", "dismiss"]
  });
  const stored = mirror.selfFixHub.store.state.questions.find((question) => question.id === local.id);
  Object.assign(stored, { createdAt: at(MIN), liveSince: at(MIN), expiresAt: at(-DAY) });
  const snoozedStored = mirror.selfFixHub.store.state.questions.find((question) => question.id === snoozed.id);
  Object.assign(snoozedStored, { createdAt: at(DAY), liveSince: at(DAY), snoozedUntil: at(-MIN), expiresAt: at(-DAY) });
  const evidence = mirror.activityEvidence(NOW);
  const localSummary = summarizeSupervisorActivity({ receipts: [], evidence, now: NOW });
  assert.equal(localSummary.wait.item.id, local.id);
  assert.equal(localSummary.wait.item.kind, "question");
  mirror.questionsAuthoritative = false;
  const outageSummary = summarizeSupervisorActivity({ receipts: [], evidence: mirror.activityEvidence(NOW), now: NOW });
  assert.equal(outageSummary.wait.item.id, local.id);
  assert.equal(outageSummary.wait.status, "partial");
});

test("work blockers remain in activity after their ordinary question expiry", () => {
  const blocker = {
    id: "blocker", title: "Blocked recording", kind: "work-blocker", status: "open",
    createdAt: at(3 * DAY), expiresAt: at(DAY), meta: { workId: "tw_blocked" }
  };
  const result = summarizeSupervisorActivity({ receipts: [], evidence: { snapshot: fresh(), questions: [blocker] }, now: NOW });
  assert.equal(result.wait.item.id, "blocker");
});

test("merge buckets use GitHub's time, UTC Monday weeks, and case-insensitive repo plus PR identity", () => {
  const merge = (mergedAt, props) => ({ state: "MERGED", mergedAt, verifiedAt: at(MIN), ...props });
  const ledger = {
    "Example/Alpha#7": merge("2026-11-29T23:59:59Z"), // Sunday
    "example/alpha#7": merge("2026-11-29T23:59:59Z"),
    "example/beta#7": merge("2026-11-30T00:00:00Z"), // Monday, same PR number
    "example/alpha#8": merge(at(10 * DAY)),
    "example/alpha#9": merge(at(5 * DAY), { mergedAtInferred: true }),
    "example/alpha#10": merge(null),
    "example/alpha#11": merge(at(5 * DAY), { state: "CLOSED" }),
    "example/alpha#12": merge(at(5 * DAY), { verifiedAt: at(31 * DAY) })
  };
  const snapshot = fresh();
  snapshot.threads[0].pr = { ref: "example/alpha#100", state: "MERGED" }; // no GitHub timestamp
  const evidence = { snapshot, terminalPrs: ledger, freshness: { sources: [{ id: "github", status: "live", lastSuccessAt: at(MIN) }] } };
  const daily = summarizeSupervisorActivity({ now: NOW, evidence });
  assert.equal(daily.merges.total, 2);
  assert.equal(daily.merges.status, "partial");
  assert.equal(daily.merges.missingTime, 2);
  assert.deepEqual(daily.merges.projects, [{ name: "alpha", count: 1 }, { name: "beta", count: 1 }]);
  assert.deepEqual(daily.merges.buckets.map((b) => [b.period, b.count]), [["2026-11-30", 1], ["2026-11-29", 1]]);
  assert.equal(daily.merges.buckets[0].projects[0].items[0].href, "https://github.com/example/beta/pull/7");
  const weekly = summarizeSupervisorActivity({ now: NOW, evidence, days: 30, group: "week", project: "alpha" });
  assert.equal(weekly.merges.total, 2);
  assert.deepEqual(weekly.merges.buckets.map((b) => [b.period, b.count]), [["2026-11-23", 2]]);

  const source = {};
  foldTerminalOutcome(source, "example/alpha#9", { state: "MERGED" }, { now: NOW - 2 * MIN });
  foldTerminalOutcome(source, "example/alpha#9", ledger["example/alpha#9"], { now: NOW - MIN });
  assert.equal(source["example/alpha#9"].mergedAtInferred, true, "filling a missing timestamp does not verify an inference");
  foldTerminalOutcome(source, "example/alpha#9", { state: "MERGED", mergedAt: at(5 * DAY), via: "poll" }, { now: NOW });
  assert.equal(source["example/alpha#9"].mergedAtInferred, false, "GitHub can confirm the same timestamp that was initially inferred");
});

test("missing sources and stale remote data do not return false zeros or trigger a remote read", () => {
  const noData = summarizeSupervisorActivity({ now: NOW });
  assert.equal(noData.approvals.messages.status, "unavailable");
  assert.equal(noData.approvals.messages.rate, null);
  assert.equal(noData.wait.status, "unavailable");
  assert.equal(noData.agents.counts, null);
  assert.equal(noData.merges.total, null);
  const mirror = new RemoteFleetSupervisor({ nodeId: "remote-test", runtime: {
    nodeCapabilities: { dispatch: () => assert.fail("GET summary must not dispatch to a node") }
  } });
  mirror.state.snapshot = fresh();
  mirror.state.questions = [{ id: "cached", status: "open", title: "A cached request", createdAt: at(MIN) }];
  mirror.terminalPrs = { "example/alpha#7": { state: "MERGED", mergedAt: at(DAY), verifiedAt: at(MIN) } };
  const cached = summarizeSupervisorActivity({ now: NOW, receipts: [], evidence: mirror.activityEvidence(NOW) });
  assert.equal(cached.wait.item, null);
  assert.equal(cached.wait.status, "partial");
  assert.equal(cached.agents.status, "stale");
  assert.equal(cached.agents.counts, null);
  assert.equal(cached.merges.total, 1);
  assert.equal(cached.merges.status, "partial");
});

test("HTTP activity summary is authenticated and read-only, even with expired live records", async (t) => {
  const push = process.env.OPENAGI_PUSH;
  process.env.OPENAGI_PUSH = "0";
  t.after(() => { if (push === undefined) delete process.env.OPENAGI_PUSH; else process.env.OPENAGI_PUSH = push; });
  const dir = tempDir(t);
  let now = NOW - DAY - MIN;
  const supervisor = new FleetSupervisor({ dataDir: dir, config: { enabled: true }, deps: { now: () => now } });
  const store = new PendingActionStore({ dir: path.join(dir, "pending-actions"), now: () => now });
  const q = supervisor.store.upsertQuestion({ dedupeKey: "expired", title: "Old decision", kind: "agent-ask" });
  now = NOW - 2 * MIN;
  const expired = store.enqueue({ toolName: "fleet_send_message", args: { message: "private message body" }, ttlMs: MIN });
  supervisor.store.upsertQuestion({ dedupeKey: "live", title: "Open decision", kind: "agent-ask" });
  supervisor.store.recordSnapshot(fresh());
  supervisor.start = () => false;
  // Must not use a status getter that repairs state or asks a provider to refresh.
  supervisor.getState = () => assert.fail("getState mutates fleet state");
  supervisor.tick = () => assert.fail("activity must never launch a scan");
  const snapshot = fs.readFileSync(supervisor.store.statePath, "utf8");
  const journal = fs.readFileSync(path.join(store.dir, "journal.jsonl"), "utf8");
  const app = createHostedInterface({ fleetSupervisor: supervisor, pendingActions: store, dataDir: dir }, {
    authToken: "activity-test-token", dataDir: dir, host: "127.0.0.1", port: 0, tickerMs: 0
  });
  t.after(async () => { await app.close(); });
  const base = (await app.listen()).url;
  // Let the hosted interface's one-shot startup recovery finish first.
  await new Promise(setImmediate);
  now = NOW;
  const route = base + "/fleet/api/activity-summary";
  const headers = { authorization: "Bearer activity-test-token" };
  assert.equal((await fetch(route)).status, 401);
  assert.equal((await fetch(route, { method: "POST", headers })).status, 405);
  assert.equal((await fetch(route + "?days=8", { headers })).status, 400);
  const res = await fetch(route, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const raw = await res.text();
  assert.doesNotMatch(raw, /private message body|Old decision|confirmCode/);
  const result = JSON.parse(raw);
  assert.equal(result.days, 7);
  assert.equal(result.group, "day");
  assert.equal(result.wait.item.title, "Open decision");
  assert.equal(result.wait.item.kind, "question");
  assert.equal(result.approvals.messages.resolved, 0);
  assert.equal(result.agents.counts.running, 1);
  assert.equal(supervisor.store.state.questions.find((item) => item.id === q.id).status, "open");
  assert.equal(store.actions.get(expired.id).status, "pending");
  assert.equal(fs.readFileSync(supervisor.store.statePath, "utf8"), snapshot);
  assert.equal(fs.readFileSync(path.join(store.dir, "journal.jsonl"), "utf8"), journal);
});
