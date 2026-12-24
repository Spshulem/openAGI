import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AnalyticsLog, ANALYTICS_RETENTION_MS } from "../src/fleet/analytics-log.js";
import { TranscriptUsageMeter } from "../src/fleet/transcript-usage.js";
import { analyticsItems, analyticsWindow, localAnalytics, summarizeAnalytics } from "../src/fleet/analytics.js";
import { mountAnalytics, renderAnalyticsPage } from "../src/fleet/analytics-page.js";
import { renderFleetPage } from "../src/fleet/page.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetCapability, isFleetCapabilityRequest, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { PendingActionStore } from "../src/pending-actions.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const ago = (days) => new Date(NOW - days * DAY).toISOString();

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-analytics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const row = (key, extra = {}) => ({ key, kind: key.split(":")[0], provider: "claude", title: "Work on " + key, repo: "acme/app", workspace: null,
  status: "idle", archived: false, lastActivityAt: ago(1), openChat: null, ...extra, meta: extra.meta ?? {} });
const question = (id, extra = {}) => ({ id, kind: "agent-ask", title: "Question " + id, status: "open", createdAt: ago(1), updatedAt: ago(1), ...extra });

function report(t, { state = {}, sessionRows = [], started = 0, usage = null, days = 7, ...rest } = {}) {
  const log = new AnalyticsLog({ dir: tempDir(t), now: () => NOW - started * DAY });
  log.observe({ state, ...rest });
  assert.equal(log.lastError, null);
  const input = { log, sessionRows, usage, evidence: {}, days, project: "", repo: "", now: NOW };
  return { log, input, summary: summarizeAnalytics(input) };
}

// ── the log ────────────────────────────────────────────────────────────────

test("the log appends only changes, survives a restart and a torn line, and holds no message text", (t) => {
  const dir = tempDir(t);
  const state = { questions: [question("q1", { body: "secret body", originalMessage: "secret message" })],
    ledger: { "claude:a": { nudges: [{ at: ago(1), playbook: "resume", route: "paseo-send", status: "queued" }] } } };
  const log = new AnalyticsLog({ dir, now: () => NOW });
  log.observe({ state, handoffs: [{ key: "h1", threadKey: "claude:a", status: "waiting", message: "secret handoff", createdAt: ago(1) }] });
  const first = fs.readFileSync(log.file, "utf8");
  assert.doesNotMatch(first, /secret/);
  assert.equal(fs.statSync(log.file).mode & 0o777, 0o600);
  log.observe({ state });
  assert.equal(fs.readFileSync(log.file, "utf8"), first);

  fs.appendFileSync(log.file, '{"type":"card","id":"q9","ti');
  state.ledger["claude:a"].nudges[0].status = "sent";
  const again = new AnalyticsLog({ dir, now: () => NOW + 1000 });
  assert.equal(again.startedAt, log.startedAt, "logging began once");
  assert.equal(again.list("card").length, 1);
  again.observe({ state });
  assert.equal(again.list("nudge").length, 1);
  assert.equal(again.list("nudge")[0].status, "sent");
});

test("a row trimmed from the live stores stays in the log; compaction drops only rows past retention", (t) => {
  let now = NOW - ANALYTICS_RETENTION_MS - DAY;
  const log = new AnalyticsLog({ dir: tempDir(t), now: () => now });
  log.observe({ state: { questions: [question("old")] } });
  now = NOW;
  log.observe({ state: { questions: [question("new")] } });
  assert.deepEqual(log.list("card").map((card) => card.id), ["new"]);
  log.observe({ state: { questions: [] } });
  const again = new AnalyticsLog({ dir: log.dir, now: () => now });
  assert.deepEqual(again.list("card").map((card) => card.id), ["new"]);
  assert.equal(again.startedAt, log.startedAt);
});

test("a card keeps each deferral after it wakes, and an inferred merge time is not logged as one", (t) => {
  const log = new AnalyticsLog({ dir: tempDir(t), now: () => NOW });
  log.observe({ state: { questions: [question("q", { snoozedAt: ago(1), snoozedUntil: ago(0.5) })],
    terminalPrs: { "Acme/App#1": { state: "MERGED", mergedAt: ago(0), mergedAtInferred: true } } } });
  log.observe({ state: { questions: [question("q")], lastPrReads: { "acme/app#1": { state: "OPEN" } } } });
  assert.deepEqual(log.prior("card", "q").deferredAt, [ago(1)]);
  assert.equal(log.prior("pr", "acme/app#1").mergedAt, null);
  assert.equal(log.prior("pr", "acme/app#1").state, "MERGED", "a late OPEN read never undoes a merge");
});

// ── tokens ─────────────────────────────────────────────────────────────────

const claudeLine = (id, output, extra = {}) => JSON.stringify({ type: "assistant", timestamp: extra.at ?? new Date(Date.now() + 1000).toISOString(),
  message: { id, model: "claude-test", usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } }) + "\n";
const codexLine = (input, output, last) => JSON.stringify({ type: "event_msg", timestamp: new Date(Date.now() + 1000).toISOString(), payload: { type: "token_count", info: {
  total_token_usage: { input_tokens: input, cached_input_tokens: 60, output_tokens: output }, last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 1 } } } }) + "\n";

test("tokens count from the first pass on: nothing earlier, no repeated reply, whole lines only", async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, ".claude/projects/app");
  const codex = path.join(dir, ".codex/sessions/2026/12/20");
  fs.mkdirSync(path.join(project, "s1/subagents"), { recursive: true });
  fs.mkdirSync(codex, { recursive: true });
  const claude = path.join(project, "s1.jsonl");
  const rollout = path.join(codex, "rollout-2026-12-20-01a28d13-809c-7442-acdc-53a382d43c13.jsonl");
  fs.writeFileSync(claude, claudeLine("m0", 1000));
  fs.writeFileSync(rollout, JSON.stringify({ type: "turn_context", payload: { model: "gpt-test" } }) + "\n" + codexLine(100, 5, 100));
  const make = () => new TranscriptUsageMeter({ dir, claudeHome: path.join(dir, ".claude"), codexHome: path.join(dir, ".codex") });
  const meter = make();
  await meter.collect();
  assert.equal(meter.lastError, null);
  assert.deepEqual(meter.report().rows, [], "history is skipped, not guessed at");

  const partial = claudeLine("m2", 7);
  fs.appendFileSync(claude, claudeLine("m0", 1000) + claudeLine("m1", 3) + claudeLine("m1", 20) + claudeLine("m1", 20) + partial.slice(0, 40));
  fs.writeFileSync(path.join(project, "s1/subagents/agent-1.jsonl"), claudeLine("s", 4) + claudeLine("copied", 999, { at: "2020-01-01T00:00:00.000Z" }));
  fs.appendFileSync(rollout, codexLine(150, 9, 50) + codexLine(150, 9, 50));
  await meter.collect();
  const by = (report, session) => report.rows.find((entry) => entry.session === session);
  assert.equal(by(meter.report(), "claude:s1").output, 24, "one reply's last count, plus its subagent's");
  assert.equal(by(meter.report(), "claude:s1").model, "claude-test");
  const counted = by(meter.report(), "codex:01a28d13-809c-7442-acdc-53a382d43c13");
  assert.deepEqual([counted.model, counted.input, counted.output, counted.cacheRead], ["gpt-test", 50, 4, 0]);

  fs.appendFileSync(claude, partial.slice(40));
  const restarted = make();
  await restarted.collect();
  assert.equal(by(restarted.report(), "claude:s1").output, 31);
  await restarted.collect();
  assert.equal(by(restarted.report(), "claude:s1").output, 31);

  // Codex archives a finished session by moving its file.
  fs.appendFileSync(rollout, codexLine(170, 14, 50));
  const archive = path.join(dir, ".codex/archived_sessions");
  fs.mkdirSync(archive);
  fs.renameSync(rollout, path.join(archive, path.basename(rollout)));
  await restarted.collect();
  await restarted.collect();
  const last = by(restarted.report(), "codex:01a28d13-809c-7442-acdc-53a382d43c13");
  assert.deepEqual([last.input, last.output], [70, 9]);
});

test("a Claude reply that straddles the first pass counts only what it adds, even when cut mid-line", async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, ".claude/projects/app"), { recursive: true });
  const file = path.join(dir, ".claude/projects/app/s2.jsonl");
  const cut = claudeLine("r", 8);
  fs.writeFileSync(file, claudeLine("r", 5) + cut.slice(0, 60));
  const meter = new TranscriptUsageMeter({ dir, claudeHome: path.join(dir, ".claude"), codexHome: path.join(dir, ".codex") });
  await meter.collect();
  fs.appendFileSync(file, cut.slice(60));
  await meter.collect();
  const [only] = meter.report().rows;
  assert.deepEqual([only.input, only.output, only.cacheRead], [0, 3, 0]);
});

test("a Codex total far behind the starting point is still the baseline", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, ".codex/sessions/rollout-x.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const noise = JSON.stringify({ type: "response_item", payload: { output: "x".repeat(700_000) } }) + "\n";
  fs.writeFileSync(file, codexLine(100, 5, 100) + noise.repeat(4));
  const meter = new TranscriptUsageMeter({ dir, claudeHome: path.join(dir, ".claude"), codexHome: path.join(dir, ".codex") });
  await meter.collect();
  fs.appendFileSync(file, codexLine(100, 5, 100));
  await meter.collect();
  assert.deepEqual(meter.report().rows, [], "a repeated total adds nothing");
  fs.appendFileSync(file, codexLine(130, 7, 30));
  await meter.collect();
  assert.deepEqual(meter.report().rows.map((entry) => [entry.input, entry.output]), [[30, 2]]);
});

test("a restored expired card keeps the day it expired, and running covers sessions outside this scan's turn", (t) => {
  const { input, summary } = report(t, {
    sessionRows: [row("claude:a"), row("claude:b")],
    state: { questions: [question("old", { status: "expired", createdAt: ago(20), expiredAt: ago(15), updatedAt: ago(0) })] }
  });
  assert.equal(summary.cards.expired, 0);
  const evidence = { snapshot: { threads: [{ key: "claude:a", agentStatus: "running" }] } };
  assert.equal(summarizeAnalytics({ ...input, evidence, running: ["claude:a", "claude:b"] }).sessions.running, 2);
});

test("a PR without a session takes the project its goals and cards agree on", (t) => {
  const open = { state: "OPEN", createdAt: ago(1), updatedAt: ago(1), readAt: ago(0) };
  const item = (id, pr, project) => ({ id, goal: id, state: "active", project, prRef: "acme/app#" + pr, createdAt: ago(1) });
  const { input } = report(t, {
    state: { lastPrReads: { "acme/app#1": open, "acme/app#2": open } },
    items: [item("w1", 1, "Launch"), item("w2", 2, "Launch"), item("w3", 2, "Billing")]
  });
  const refs = (project) => analyticsItems({ ...input, project }, { type: "prs" }).items.map((pr) => pr.ref);
  assert.deepEqual(refs("launch"), ["acme/app#1"], "two projects disagree about the second");
});

test("the Supervisor's own answers are never the owner's, and a handoff counts when it was delivered", (t) => {
  const { input, summary } = report(t, {
    state: { questions: [question("q", { status: "answered", answeredBy: "supervisor-chat", answeredAt: ago(1) })] },
    handoffs: [{ key: "h", threadKey: "claude:a", status: "delivered", createdAt: "2026-12-13T23:00:00.000Z", deliveredAt: "2026-12-14T01:00:00.000Z" }]
  });
  assert.deepEqual([summary.cards.answered, summary.cards.chat, summary.cards.auto], [0, 1, 0]);
  assert.deepEqual([summary.handoffs.total, summary.handoffs.delivered], [0, 1]);
  assert.equal(analyticsItems(input, { type: "handoffs", outcome: "delivered", by: "delivered" }).total, 1);
});

test("each number opens exactly the records behind it", (t) => {
  const day = (days) => ago(days).slice(0, 10);
  const spend = (days, session) => ({ day: day(days), session, model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
  const { input, summary } = report(t, {
    sessionRows: [row("claude:a", { lastActivityAt: ago(0) }), row("claude:b")],
    usage: { startedAt: ago(9), rows: [spend(3, "claude:a"), spend(0, "claude:a"), spend(3, "claude:gone")] },
    state: {
      questions: [question("open"), question("later", { snoozedAt: ago(0.5) }), question("odd", { status: "answered", answeredBy: "owner", answeredAt: ago(-1) })],
      providerFailovers: { "claude:a": { newKey: "codex:b", at: ago(1) } }
    },
    handoffs: [{ key: "h", threadKey: "claude:a", status: "queued", createdAt: ago(1) }]
  });
  const keys = (options) => analyticsItems(input, { type: "sessions", by: "tokens", ...options }).items.map((item) => item.key).sort();
  assert.deepEqual(keys({ bucket: day(3) }), ["claude:a", "claude:gone"], "by the day tokens were used");
  assert.deepEqual(keys({ bucket: day(1) }), []);
  assert.deepEqual(keys({}), ["claude:a", "claude:gone"]);
  const total = (options) => analyticsItems(input, options).total;
  assert.deepEqual([summary.cards.open, total({ type: "cards", outcome: "open" })], [2, 2]);
  assert.deepEqual([summary.cards.answered, total({ type: "cards", outcome: "answered", by: "closed" })], [0, 0]);
  assert.deepEqual([summary.handoffs.total, total({ type: "handoffs", outcome: "handoff" })], [1, 1]);
});

test("every PR a session names is linked, but only its own takes the session's activity", (t) => {
  const open = { state: "OPEN", createdAt: ago(20), updatedAt: ago(9), readAt: ago(0) };
  const { input, summary } = report(t, {
    sessionRows: [row("claude:a", { prRefs: ["acme/app#1", "acme/app#2"], meta: { prRef: "acme/app#1" } })],
    state: { lastPrReads: { "acme/app#1": open, "acme/app#2": open } }
  });
  assert.deepEqual([summary.prs.linked, summary.prs.open, summary.prs.stalled], [2, 1, 1]);
  assert.deepEqual(analyticsItems(input, { type: "prs", outcome: "stalled" }).items.map((pr) => [pr.ref, pr.sessions.length]), [["acme/app#2", 1]]);
});

test("a row written after a torn line survives the next restart", (t) => {
  const { log } = report(t, { state: { questions: [question("q")] } });
  fs.appendFileSync(log.file, '{"type":"card","id":"q","sta');
  const open = () => new AnalyticsLog({ dir: log.dir, now: () => NOW });
  open().observe({ state: { questions: [question("q", { status: "answered", answeredBy: "owner", answeredAt: ago(0) })] } });
  assert.equal(open().prior("card", "q").status, "answered");
});

test("a replaced or vanished goal is no longer stuck, and a verified one keeps its outcome", (t) => {
  const goal = (threadKey, goalDigest, status) => ({ threadKey, goalDigest, goal: goalDigest, status, createdAt: ago(20), updatedAt: ago(1) });
  const { log, input } = report(t, { sessionRows: [row("claude:a")],
    contracts: [goal("claude:a", "one", "blocked_on_owner"), goal("claude:b", "two", "active"), goal("claude:c", "three", "verified_done")] });
  log.observe({ contracts: [goal("claude:a", "next", "active")] });
  const { goals } = summarizeAnalytics(input);
  assert.deepEqual([goals.active, goals.waiting, goals.verified, goals.dropped], [1, 0, 1, 2]);
});

// ── the report ─────────────────────────────────────────────────────────────

test("windows are whole UTC days, and weeks for 90", () => {
  assert.deepEqual(analyticsWindow(7, NOW).buckets, ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"]);
  assert.equal(analyticsWindow(90, NOW).group, "week");
  assert.equal(analyticsWindow(90, NOW).buckets.length, 13);
});

test("one chat listed by its host app and its CLI counts once, with the CLI's tokens", (t) => {
  const { summary } = report(t, {
    threads: [{ key: "paseo:srv.a", kind: "paseo", provider: "claude", model: "claude-test", meta: { serverId: "srv" } }],
    sessionRows: [row("paseo:srv.a", { meta: { aliases: ["claude:x"], serverId: "srv" } }), row("claude:x"), row("codex:y", { provider: "lb" })],
    usage: { startedAt: ago(9), lastPassAt: ago(0), rows: [{ day: ago(0).slice(0, 10), session: "claude:x", model: "claude-test", input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }] }
  });
  assert.equal(summary.sessions.total, 2);
  assert.equal(summary.sessions.modelUnknown, 1);
  assert.equal(summary.tokens.total, 10);
  assert.equal(summary.byProject[0].tokens, 10);
  assert.deepEqual(summary.agents.provider.map((agent) => [agent.name, agent.sessions]), [["Claude", 1], ["Codex", 1]]);
  assert.deepEqual(summary.agents.host.map((host) => host.name).sort(), ["Fleet computer", "Paseo srv"]);
});

test("PRs: merged by GitHub's time, stalled only with evidence, and every PR seen counts", (t) => {
  const open = { state: "OPEN", createdAt: ago(20), readAt: ago(0) };
  const linked = (key, pr, last) => row(key, { lastActivityAt: ago(last), meta: { prRef: "acme/app#" + pr } });
  const { input, summary } = report(t, {
    sessionRows: [linked("claude:1", 1, 1), linked("claude:2", 2, 5), linked("claude:3", 3, 1), linked("claude:4", 4, 1), linked("claude:9", 9, 2)],
    state: {
      lastPrReads: { "acme/app#2": open, "acme/app#3": open, "acme/app#8": { ...open, createdAt: ago(1) } },
      terminalPrs: { "acme/app#1": { state: "MERGED", mergedAt: ago(1) }, "acme/app#4": { state: "MERGED", mergedAt: ago(40) } }
    },
    // Listed for the repository, named by nothing of ours.
    prs: [{ ref: "acme/app#20", ...open, updatedAt: ago(4) }, { ref: "acme/app#21", ...open, updatedAt: ago(1) },
      { ref: "acme/app#22", ...open, updatedAt: ago(5), readAt: ago(5) }, { ref: "acme/app#23", ...open, updatedAt: ago(15) }]
  });
  assert.deepEqual(summary.prs, { total: 10, linked: 5, opened: 1, merged: 1, closed: 0, stalled: 3, open: 2, activityUnknown: 1, stateUnknown: 2 });
  assert.deepEqual(analyticsItems(input, { type: "prs", outcome: "stalled" }).items.map((pr) => [pr.ref, pr.linked]), [["acme/app#20", false], ["acme/app#2", true], ["acme/app#23", false]]);
  const merged = analyticsItems(input, { type: "prs", outcome: "merged", by: "merged", bucket: ago(1).slice(0, 10) });
  assert.deepEqual(merged.items.map((pr) => [pr.ref, pr.sessions.length]), [["acme/app#1", 1]]);
});

test("decision, nudge and goal counts match the rows behind them", (t) => {
  const { input, summary } = report(t, {
    sessionRows: [row("claude:a")],
    state: {
      questions: [question("open"), question("later", { snoozedAt: ago(0.5) }), question("yes", { status: "answered", answeredBy: "owner", answeredAt: ago(0) }),
        question("rule", { status: "answered", answeredBy: "supervisor-rule", answeredAt: ago(0) }), question("who", { status: "answered", answeredAt: ago(0) }),
        question("gone", { status: "resolved", answeredAt: ago(0) }), question("ancient", { createdAt: ago(40), status: "expired", answeredAt: ago(39) })],
      ledger: { "claude:a": { nudges: [{ at: ago(1), playbook: "resume", status: "sent" }, { at: ago(2), playbook: "resume", status: "failed" }, { at: ago(3), playbook: "owner-answer", status: "owner-answer" }] } },
      providerFailovers: { "claude:a": { newKey: "codex:b", at: ago(1), fromModel: "one", toModel: "two" } }
    },
    contracts: [{ threadKey: "claude:a", goal: "Ship it", goalDigest: "g", status: "verified_done", createdAt: ago(3), updatedAt: ago(1) },
      { threadKey: "claude:b", goal: "Wait", goalDigest: "h", status: "blocked_on_owner", createdAt: ago(3) }],
    items: [{ id: "w", goal: "Done?", state: "done", outcomeVerified: false, createdAt: ago(2) }],
    handoffs: [{ key: "h", threadKey: "claude:a", status: "delivered", createdAt: ago(1), deliveredAt: ago(1) }]
  });
  const { cards, nudges, goals, handoffs } = summary;
  assert.deepEqual([cards.asked, cards.answered, cards.auto, cards.answeredUnknown, cards.deferred, cards.cleared, cards.open], [6, 1, 1, 1, 1, 1, 2]);
  assert.deepEqual([nudges.sent, nudges.failed, nudges.ownerMessages], [1, 1, 1]);
  assert.deepEqual([goals.verified, goals.unverified, goals.waiting], [1, 1, 1]);
  assert.deepEqual([handoffs.total, handoffs.delivered, handoffs.failovers], [1, 1, 1]);
  const total = (type, outcome, by) => analyticsItems(input, { type, outcome, by }).total;
  assert.deepEqual([total("cards", "", "asked"), total("cards", "deferred"), total("nudges", "sent"), total("nudges", "undelivered"), total("goals", "stuck"), total("handoffs", "switched")], [6, 1, 1, 1, 1, 1]);
});

test("time before logging began is marked, and an unrecorded day is never a zero", (t) => {
  const { summary } = report(t, { started: 2, state: { questions: [question("q", { createdAt: ago(4) })] } });
  assert.equal(summary.coverage.cards.status, "partial");
  const days = summary.trends.cards.map((point) => [point.value, point.complete]);
  assert.deepEqual(days, [[null, false], [null, false], [1, false], [null, false], [null, false], [0, true], [0, true]]);
  assert.equal(summary.tokens, null);
  assert.equal(summary.coverage.tokens.status, "unavailable");

  const never = summarizeAnalytics({ log: new AnalyticsLog({ dir: tempDir(t) }), days: 7, now: NOW });
  assert.deepEqual([never.prs, never.cards, never.nudges, never.goals, never.sessions, never.tokens], [null, null, null, null, null, null]);
});

test("project and repository filters scope every number, and short repository names join their full one", (t) => {
  const { input } = report(t, {
    sessionRows: [row("claude:a"), row("claude:b", { repo: "app" }), row("claude:c", { repo: "acme/site" })],
    usage: { startedAt: ago(9), rows: [{ day: ago(0).slice(0, 10), session: "claude:zz", model: null, input: 5, output: 0, cacheRead: 0, cacheWrite: 0 }] }
  });
  const only = summarizeAnalytics({ ...input, repo: "acme/app" });
  assert.equal(only.sessions.total, 2);
  assert.deepEqual(only.byRepo.map((entry) => entry.id), ["acme/app"]);
  assert.deepEqual(only.options.repos, ["acme/app", "acme/site"], "the menu still offers the others");
  assert.deepEqual([only.tokens.total, only.tokens.unlinked], [0, 5]);
  assert.equal(summarizeAnalytics({ ...input, project: "site" }).sessions.total, 1);
});

test("approvals come from receipts and dollars only from the budget meter", () => {
  const receipts = [
    { id: "1", status: "approved", toolName: "fleet_send_message", approvalSource: "automatic", args: { repo: "acme/app" }, createdAt: ago(1), decidedAt: ago(1) },
    { id: "2", status: "approved", toolName: "other", approvalSource: "owner", args: {}, createdAt: ago(1), decidedAt: ago(1) },
    { id: "3", status: "denied", toolName: "other", decidedBy: "owner", args: {}, createdAt: ago(1), decidedAt: ago(1) }];
  const local = localAnalytics({ receipts, budgetDays: { [ago(1).slice(0, 10)]: { usd: 1.25, calls: 3 }, [ago(20).slice(0, 10)]: { usd: 9, calls: 9 } }, days: 7, now: NOW });
  assert.deepEqual([local.approvals.automatic, local.approvals.manual, local.approvals.denied], [1, 1, 1]);
  assert.deepEqual([local.cost.usd, local.cost.calls], [1.25, 3]);
  assert.equal(localAnalytics({ receipts, days: 7, repo: "acme/app", now: NOW }).approvals.manual, 0);
  assert.deepEqual(localAnalytics({ days: 7, now: NOW }), { approvals: null, cost: null });
});

// ── over HTTP ──────────────────────────────────────────────────────────────

test("the route and page need sign-in, reject bad filters, and change nothing", async (t) => {
  const dir = tempDir(t);
  const supervisor = new FleetSupervisor({ dataDir: dir, config: { enabled: true }, deps: { now: () => NOW } });
  supervisor.start = () => false;
  supervisor.tick = () => assert.fail("a report must never scan");
  supervisor.store.upsertQuestion({ dedupeKey: "q", title: "Pick one", kind: "agent-ask" });
  supervisor.recordAnalytics();
  const files = [supervisor.store.statePath, supervisor.analyticsLog.file].map((file) => [file, fs.readFileSync(file, "utf8")]);
  const app = createHostedInterface({ fleetSupervisor: supervisor, pendingActions: new PendingActionStore({ dir: path.join(dir, "pending-actions"), now: () => NOW }), dataDir: dir },
    { authToken: "analytics-test-token", dataDir: dir, host: "127.0.0.1", port: 0, tickerMs: 0 });
  t.after(async () => { await app.close(); supervisor.stop(); });
  const base = (await app.listen()).url;
  const headers = { authorization: "Bearer analytics-test-token" };
  const get = (query) => fetch(base + "/fleet/api/analytics" + query, { headers });
  assert.equal((await fetch(base + "/fleet/api/analytics")).status, 401);
  assert.equal((await fetch(base + "/fleet/api/analytics", { method: "POST", headers })).status, 405);
  for (const bad of ["?days=8", "?view=items&type=secrets", "?view=items&offset=-1", "?view=items&bucket=yesterday"]) assert.equal((await get(bad)).status, 400, bad);
  const body = await (await get("?days=90")).json();
  assert.equal(body.cards.asked, 1);
  assert.equal(body.approvals.automatic, 0);
  const items = await (await get("?view=items&type=cards")).json();
  assert.equal(items.items[0].title, "Pick one");
  const page = await fetch(base + "/fleet/analytics", { headers });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /aria-label="Reporting window"/);
  assert.match(await (await fetch(base + "/fleet", { headers })).text(), /href="\/fleet\/analytics"/);
  for (const [file, before] of files) assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("a main server reads the fleet computer's report and adds its own receipts", async (t) => {
  const asked = [];
  const capability = createFleetCapability({ getState: () => ({}), analytics: async (options) => { asked.push(options); return options.items ? { items: [] } : { prs: { worked: 4 } }; } });
  const runtime = { nodeCapabilities: { dispatch: async (...args) => capability.invoke(args[2], args[3]) } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "worker" });
  const route = createFleetRoute({ supervisor: remote, pendingActions: { activityReceipts: () => [] }, dataDir: tempDir(t) });
  const get = (query) => route("GET", "/fleet/api/analytics", new URL("http://main/fleet/api/analytics" + query), async () => ({}));
  const whole = await get("?days=30&repo=acme/app");
  assert.equal(whole.body.prs.worked, 4);
  assert.equal(whole.body.approvals.automatic, 0);
  await get("?view=items&type=prs&outcome=merged&offset=50");
  assert.deepEqual(asked[0], { days: 30, project: "", repo: "acme/app", items: null });
  assert.deepEqual(asked[1].items, { type: "prs", outcome: "merged", bucket: "", by: "", offset: 50 });
  assert.ok(isFleetCapabilityRequest("GET", "/fleet/api/analytics"));

  // Offline: another computer's history never stands in for this one's.
  const tried = [];
  runtime.nodeCapabilities = { list: () => [{ nodeId: "other" }], dispatch: async (nodeId, ...rest) => {
    tried.push(nodeId);
    if (nodeId === "worker") throw new Error("selected node is not connected");
    return capability.invoke(rest[1], rest[2]);
  } };
  const down = await get("");
  assert.equal(down.status, 503);
  assert.match(down.body.error, /fleet computer/);
  assert.deepEqual(tried, ["worker"]);
});

test("the page's script is self-contained and shows record text as text only", () => {
  const html = renderAnalyticsPage();
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotMatch(mountAnalytics.toString(), /innerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.match(renderFleetPage(), /<a href="\/fleet" aria-current="page">Overview<\/a>/);
});
