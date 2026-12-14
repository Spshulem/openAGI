// Regression tests for two Supervisor defects seen on BuildBot3 on
// 2026-11-24 (fixture: a read-only slice of that host's fleet journal):
//
// A. provider-failover ran twice for each of four source chats about 12 h
//    apart (each mute's expiry) and created a second continuation each time
//    instead of reusing the first. The first failovers left no persisted
//    source -> continuation link, and the lookups that remained only saw
//    this scan's shortlist and the newest 100 Paseo sessions, inside a
//    created-after-this-failure window; a list error fell through to create.
// B. fd938468 got the identical goal-continuation 15 times (the cap read a
//    ledger field that never existed) and one precedent directive 3 times.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";

const FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/fleet-2026-11-24-failover-and-continuation.json", import.meta.url), "utf8"));
const SERVER = "srv_4x2crHynU7yi";
const MIN = 60_000;
const HOUR = 60 * MIN;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-reuse-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const READY_PROVIDERS = {
  entries: [
    { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", isDefault: true }] },
    { provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5", isDefault: true }] }
  ]
};

// The source chat (codex) from the 2026-11-24 evidence, failing at failedAt.
function sourceAgent(failedAt) {
  return {
    id: "12e1fee0-a663-4f39-9d36-52d1fd59f7cf",
    title: "Make sure to coordinate with the other bob chats, but there'",
    status: "error",
    provider: "codex/gpt-6.2-sol",
    cwd: "/home/dev/paseo/migrated/mac/Users/shooby/Dev/bbapp/.conductor/bilbao",
    createdAt: "2026-11-16T03:44:51.970Z",
    updatedAt: failedAt,
    lastUserMessageAt: new Date(Date.parse(failedAt) - MIN).toISOString()
  };
}

function sourceEntries(failedAt, ownerText = "Ship the unified Bob chat.") {
  return [
    { timestamp: new Date(Date.parse(failedAt) - MIN).toISOString(), item: { type: "user_message", text: ownerText } },
    { timestamp: failedAt, item: { type: "assistant_message", text: "[System Error] You've hit your usage limit." } }
  ];
}

// The first continuation (claude) the first failover created.
function continuationAgent(status, { activeTurn = false } = {}) {
  return {
    id: "49578e76-b435-4235-9920-08f6918eddaf",
    title: "Make sure to coordinate with the other bob chats, but there'",
    status,
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: "/home/dev/paseo/migrated/mac/Users/shooby/Dev/bbapp/.conductor/bilbao",
    createdAt: "2026-11-24T02:57:01.347Z",
    updatedAt: "2026-11-24T02:57:56.167Z",
    ...(activeTurn ? { activeTurn: { startedAt: "2026-11-24T14:50:00.000Z" } } : {})
  };
}

const SOURCE_KEY = `paseo:${SERVER}.12e1fee0-a663-4f39-9d36-52d1fd59f7cf`;
const CONTINUATION_KEY = `paseo:${SERVER}.49578e76-b435-4235-9920-08f6918eddaf`;

// A Paseo host double: agents by id, a list (complete, paged, or failing),
// a create that records its specs (or fails), and session reads that can
// fail per id.
function paseoHost({ agents, list = "complete", createFails = false, unreadable = new Set() }) {
  const created = [];
  let createdCount = 0;
  const byId = () => new Map(agents().map((agent) => [agent.id, agent]));
  const factory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: SERVER }, hosts: [] }) },
    agents: {
      list: async ({ page } = {}) => {
        if (list === "error") throw new Error("socket hang up");
        const rows = agents().map((agent) => ({ agent }));
        if (list === "first-page-only") {
          // 927 sessions on the host: the newest 100 hold neither chat.
          const filler = Array.from({ length: 100 }, (_, i) => ({ agent: { id: `other-${i}`, title: `Other ${i}`, status: "idle", provider: "claude", cwd: "/elsewhere", createdAt: "2026-11-24T14:00:00.000Z", updatedAt: "2026-11-24T14:58:00.000Z" } }));
          if (!page?.cursor) return { entries: filler, pageInfo: { hasMore: true, nextCursor: "p2" } };
          return { entries: rows, pageInfo: { hasMore: false } };
        }
        if (list === "partial") return { entries: rows.slice(0, 1), pageInfo: { hasMore: true, nextCursor: null } };
        return { entries: rows, pageInfo: { hasMore: false } };
      },
      ref: (id) => ({
        refresh: async () => { if (unreadable.has(id)) throw new Error("Paseo host unavailable"); },
        current: () => byId().get(id) ?? null,
        timeline: { refetch: async () => ({ entries: [] }) }
      }),
      create: async (spec) => {
        created.push(spec);
        if (createFails) throw new Error("Paseo request timed out");
        createdCount += 1;
        return { id: `new-continuation-${createdCount}` };
      }
    },
    providers: { waitForReady: async () => READY_PROVIDERS }
  });
  return { factory, created };
}

function supervisor(dir, { now, threads, factory, delivered = [] }) {
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false }, decisions: { enabled: false } },
    deps: {
      now,
      paseoFactory: factory,
      listPaseoThreads: async () => threads(),
      fetchPrStates: async () => new Map(),
      executor: {
        deliver: async (args) => { delivered.push(args); return { status: "sent", route: args.route, detail: "ok" }; },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  // The hourly self-diagnosis (due at these daytime clocks) is out of scope.
  sup.diagnoseTick = async () => {};
  sup.store.savePreferences({ ...sup.store.preferences(), paseoFailoverOwner: "openagi" });
  return sup;
}

function localThread(agent, entries = []) {
  const thread = paseoThread(agent, SERVER, entries, true);
  thread.meta.isLocalHost = true;
  return thread;
}

test("fixture: the 2026-11-24 duplicates, and no persisted link from the first failovers", () => {
  const bySource = new Map();
  for (const row of FIXTURE.providerFailovers) {
    const source = /Continued from (\S+) in (\S+)/.exec(row.detail);
    assert.ok(source, row.detail);
    if (!bySource.has(source[1])) bySource.set(source[1], []);
    bySource.get(source[1]).push({ at: Date.parse(row.at), continuation: source[2], route: row.route });
  }
  assert.equal(bySource.size, 4);
  for (const [source, rows] of bySource) {
    assert.equal(rows.length, 2, source);
    assert.ok(rows.every((row) => row.route === "paseo-create"), "both were creates, never paseo-reuse");
    assert.notEqual(rows[0].continuation, rows[1].continuation, "two different continuation chats");
    // The second came right after the first failover's default 12 h mute.
    const gapH = (rows[1].at - rows[0].at) / HOUR;
    assert.ok(gapH > 12 && gapH < 12.3, `${source}: ${gapH.toFixed(2)} h`);
  }
  // The store kept 16 links (of 300) and inserted the first at 08:20:
  // none of the 02:57-03:20 failovers left one to reuse.
  const firstLinkAt = Date.parse(FIXTURE.providerFailoversStateKeysInInsertionOrder[0][1]);
  assert.ok(firstLinkAt > Date.parse("2026-11-24T08:00:00Z"));
  for (const source of bySource.keys()) {
    const at = Date.parse(FIXTURE.providerFailoversStateKeysInInsertionOrder.find(([key]) => key === source)[1]);
    assert.ok(at > Date.parse("2026-11-24T14:00:00Z"), `${source} was linked only by its second failover`);
  }
  // Defect B: 15 identical sends, one hash, a counter that never reset.
  const sends = FIXTURE.fd938468.goalContinuationSends.filter((row) => row.status === "sent");
  assert.equal(sends.length, 15);
  assert.deepEqual([...new Set(sends.map((row) => row.messageHash))], ["769fae4fe24f1474"]);
  assert.equal(FIXTURE.fd938468.ledgerAfter.attemptsWithoutProgress, 20);
  assert.equal(FIXTURE.fd938468.ledgerAfter.lastProgressMark, null);
  assert.equal(FIXTURE.fd938468.precedentSends.filter((row) => row.status === "sent" && row.messageHash === "aea2725c0226ed18").length, 3);
});

test("a second failover after a restart reuses the first continuation, even sleeping and past the newest 100 sessions", async (t) => {
  const dir = tempDir(t);
  const firstFailure = "2026-11-24T02:56:17.661Z";
  let nowMs = Date.parse("2026-11-24T02:57:00.000Z");
  let source = sourceAgent(firstFailure);
  let entries = sourceEntries(firstFailure);
  let continuation = null;
  const host = paseoHost({ agents: () => [source, ...(continuation ? [continuation] : [])], list: "first-page-only" });

  const first = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, entries)], factory: host.factory });
  await first._tick("timer");
  assert.equal(host.created.length, 1, "the first failure creates one continuation");
  const link = first.store.providerFailoverFor(SOURCE_KEY);
  assert.equal(link?.newKey, `paseo:${SERVER}.new-continuation-1`);

  // The continuation finished its turn and its process closed (sleeping).
  continuation = { ...continuationAgent("closed"), id: "new-continuation-1", createdAt: "2026-11-24T02:57:01.000Z" };

  // Restart, 12 h later: the mute expired and the source failed again (the
  // owner typed into the old chat). A new failure, a new signature.
  nowMs = Date.parse("2026-11-24T14:59:00.000Z");
  const secondFailure = "2026-11-24T14:58:30.000Z";
  source = sourceAgent(secondFailure);
  entries = sourceEntries(secondFailure, "Only process tenant 42 from now on.");
  const delivered = [];
  const second = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, entries), localThread(continuation)], factory: host.factory, delivered });
  await second._tick("timer");

  assert.equal(host.created.length, 1, "no second continuation is created");
  assert.equal(second.store.providerFailoverFor(SOURCE_KEY)?.newKey, `paseo:${SERVER}.new-continuation-1`);
  const reuse = second.store.actions(50).find((action) => action.playbook === "provider-failover" && action.route === "paseo-reuse");
  assert.ok(reuse, "the reuse is journaled as paseo-reuse");
  assert.match(reuse.reason, /sleeping/);
  const queued = second.store.queuedOwnerMessages(`paseo:${SERVER}.new-continuation-1`);
  assert.equal(queued.length, 1, "a handoff note is queued for the continuation");
  assert.equal(queued[0].source, "provider-failover");
  assert.match(queued[0].message, /^\[OpenAGI supervisor\]/);
  assert.match(queued[0].message, /Owner: Only process tenant 42 from now on\./, "the owner's new instruction travels with the note");
  assert.doesNotMatch(queued[0].message, /hit your usage limit\.\n/, "the provider error itself is not forwarded as news");
  assert.ok(second.store.mutedUntil(SOURCE_KEY), "the source is muted again");

  // The next scans deliver the note once (it wakes the sleeping chat), and
  // the same failure seen again adds nothing.
  nowMs += 13 * HOUR;
  await second._tick("timer");
  await second._tick("timer");
  assert.equal(host.created.length, 1);
  const notes = delivered.filter((d) => d.thread?.key === `paseo:${SERVER}.new-continuation-1`);
  assert.equal(notes.length, 1, "the handoff note goes out once");
  assert.equal(notes[0].playbook, "owner-message");
  assert.equal(second.store.queuedOwnerMessages(`paseo:${SERVER}.new-continuation-1`).length, 0);
});

test("a busy continuation is reused with the note queued behind its turn, not duplicated", async (t) => {
  const dir = tempDir(t);
  const failure = "2026-11-24T14:58:30.000Z";
  let nowMs = Date.parse("2026-11-24T14:59:00.000Z");
  let continuation = continuationAgent("running", { activeTurn: true });
  const source = sourceAgent(failure);
  const host = paseoHost({ agents: () => [source, continuation] });
  const delivered = [];
  const sup = supervisor(dir, {
    now: () => nowMs,
    threads: () => [localThread(source, sourceEntries(failure)), localThread(continuation)],
    factory: host.factory,
    delivered
  });
  // The first failover (02:57Z) persisted its link; the source fails anew.
  sup.store.recordProviderFailover(SOURCE_KEY, { newKey: CONTINUATION_KEY, failureSig: "02:57-failure" });

  await sup._tick("timer");
  assert.equal(host.created.length, 0, "a running continuation is reused, never cloned");
  assert.equal(sup.store.providerFailoverFor(SOURCE_KEY)?.newKey, CONTINUATION_KEY);
  const queued = sup.store.queuedOwnerMessages(CONTINUATION_KEY);
  assert.equal(queued.length, 1);
  assert.match(sup.store.actions(50).find((action) => action.route === "paseo-reuse")?.detail ?? "", /queued behind its turn/);

  // While the turn runs the note waits in the queue.
  const busy = new Map([[CONTINUATION_KEY, localThread(continuation)]]);
  await sup.drainQueuedOwnerMessages({ byKey: busy, started: nowMs });
  assert.equal(delivered.filter((d) => d.thread?.key === CONTINUATION_KEY).length, 0, "nothing typed into a running turn");
  assert.equal(sup.store.queuedOwnerMessages(CONTINUATION_KEY).length, 1);

  // The turn ends: the note goes out once.
  continuation = { ...continuationAgent("idle"), updatedAt: "2026-11-24T15:10:00.000Z" };
  nowMs = Date.parse("2026-11-24T15:11:00.000Z");
  await sup.drainQueuedOwnerMessages({ byKey: new Map([[CONTINUATION_KEY, localThread(continuation)]]), started: nowMs });
  const toContinuation = delivered.filter((d) => d.thread?.key === CONTINUATION_KEY);
  assert.equal(toContinuation.length, 1);
  assert.equal(toContinuation[0].queue, true);
  assert.equal(sup.store.queuedOwnerMessages(CONTINUATION_KEY).length, 0);
});

test("an ambiguous lookup never creates a session: list error, partial list, unreadable continuation", async (t) => {
  const failure = "2026-11-24T14:58:30.000Z";
  const cases = [
    { name: "Paseo list error", list: "error" },
    { name: "partial list", list: "partial" },
    { name: "continuation state unknown", list: "complete", linked: true, unreadable: new Set([continuationAgent("idle").id]) }
  ];
  for (const scenario of cases) {
    const dir = tempDir(t);
    let nowMs = Date.parse("2026-11-24T14:59:00.000Z");
    const source = sourceAgent(failure);
    const host = paseoHost({ agents: () => [source, continuationAgent("idle")], list: scenario.list, unreadable: scenario.unreadable ?? new Set() });
    const sup = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure))], factory: host.factory });
    if (scenario.linked) sup.store.recordProviderFailover(SOURCE_KEY, { newKey: CONTINUATION_KEY, failureSig: "02:57-failure" });

    await sup._tick("timer");
    nowMs += 6 * MIN;
    await sup._tick("timer");

    assert.equal(host.created.length, 0, `${scenario.name}: nothing created`);
    const held = sup.store.openQuestions().filter((q) => String(q.dedupeKey).startsWith(`failover-blocked:${SOURCE_KEY}:`));
    assert.equal(held.length, 1, `${scenario.name}: one owner-visible question`);
    assert.equal(held[0].kind, "stuck");
    assert.match(held[0].body, /will not create one/);
    assert.deepEqual(held[0].options, ["keep going", "stop"]);
    if (scenario.linked) assert.equal(sup.store.providerFailoverFor(SOURCE_KEY)?.newKey, CONTINUATION_KEY, "the link is kept");
  }
});

test("an unconfirmed earlier create never creates another, across a restart, until the owner says so", async (t) => {
  const dir = tempDir(t);
  const failure = "2026-11-24T02:56:17.661Z";
  let nowMs = Date.parse("2026-11-24T02:57:00.000Z");
  const source = sourceAgent(failure);
  const failing = paseoHost({ agents: () => [source], createFails: true });
  const first = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure))], factory: failing.factory });
  await first._tick("timer");
  assert.equal(failing.created.length, 1, "Paseo was asked once and never answered");

  // Restart; Paseo is healthy again and lists no matching session.
  nowMs += 10 * MIN;
  const healthy = paseoHost({ agents: () => [source] });
  const second = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure))], factory: healthy.factory });
  await second._tick("timer");
  assert.equal(healthy.created.length, 0, "an unconfirmed create is never repeated on its own");
  assert.equal(second.store.failoverIntent(SOURCE_KEY)?.status, "pending", "the attempt was recorded before Paseo was asked");
  const held = second.store.openQuestions().find((q) => String(q.dedupeKey).startsWith(`failover-blocked:${SOURCE_KEY}:`));
  assert.ok(held, "the owner is asked");
  assert.match(held.body, /never confirmed/);

  // The owner says create one: exactly one is created.
  await second.answerQuestion(held.id, "keep going");
  nowMs += 6 * MIN;
  await second._tick("timer");
  assert.equal(healthy.created.length, 1);
  assert.equal(second.store.failoverIntent(SOURCE_KEY), null, "the go-ahead is used up");
  nowMs += 6 * MIN;
  await second._tick("timer");
  assert.equal(healthy.created.length, 1);
});

test("an approved create that also goes unconfirmed asks the owner again", async (t) => {
  const dir = tempDir(t);
  const failure = "2026-11-24T02:56:17.661Z";
  let nowMs = Date.parse("2026-11-24T02:57:00.000Z");
  const source = sourceAgent(failure);
  const host = paseoHost({ agents: () => [source], createFails: true });
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure))], factory: host.factory });
  await sup._tick("timer");
  nowMs += 6 * MIN;
  await sup._tick("timer");
  const first = sup.store.openQuestions().find((q) => String(q.dedupeKey).startsWith(`failover-blocked:${SOURCE_KEY}:`));
  assert.ok(first);
  await sup.answerQuestion(first.id, "keep going");
  nowMs += 6 * MIN;
  await sup._tick("timer");
  assert.equal(host.created.length, 2, "the approved create was tried, and timed out too");
  nowMs += 6 * MIN;
  await sup._tick("timer");
  assert.equal(host.created.length, 2, "still no third create on its own");
  const again = sup.store.openQuestions().filter((q) => String(q.dedupeKey).startsWith(`failover-blocked:${SOURCE_KEY}:`));
  assert.equal(again.length, 1, "a new hold question, not suppressed as the answered one");
  assert.notEqual(again[0].id, first.id);
});

test("a muted continuation is reused but gets no automatic note, and a waiting note holds while it is muted", async (t) => {
  const dir = tempDir(t);
  const failure = "2026-11-24T14:58:30.000Z";
  const nowMs = Date.parse("2026-11-24T14:59:00.000Z");
  const continuation = continuationAgent("idle");
  const source = sourceAgent(failure);
  const host = paseoHost({ agents: () => [source, continuation] });
  const delivered = [];
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure))], factory: host.factory, delivered });
  sup.store.recordProviderFailover(SOURCE_KEY, { newKey: CONTINUATION_KEY, failureSig: "02:57-failure" });
  sup.store.mute(CONTINUATION_KEY, nowMs + 24 * HOUR);
  await sup._tick("timer");
  assert.equal(host.created.length, 0);
  assert.equal(sup.store.providerFailoverFor(SOURCE_KEY)?.newKey, CONTINUATION_KEY);
  assert.equal(sup.store.queuedOwnerMessages(CONTINUATION_KEY).length, 0, "no automatic work for a muted chat");

  // A note queued before the mute waits until the mute ends.
  sup.store.enqueueOwnerMessage({ threadKey: CONTINUATION_KEY, message: "[OpenAGI supervisor] handoff", source: "provider-failover", idempotencyKey: "failover:test" });
  const byKey = new Map([[CONTINUATION_KEY, localThread(continuation)]]);
  await sup.drainQueuedOwnerMessages({ byKey, started: nowMs });
  assert.equal(delivered.filter((d) => d.thread?.key === CONTINUATION_KEY).length, 0);
  sup.store.unmute(CONTINUATION_KEY);
  await sup.drainQueuedOwnerMessages({ byKey, started: nowMs });
  assert.equal(delivered.filter((d) => d.thread?.key === CONTINUATION_KEY).length, 1);
});

function goalThread({ lastAgentAt, lastAgentText }) {
  return {
    key: FIXTURE.fd938468.threadKey,
    kind: "paseo",
    id: "fd938468-c615-4aa5-821a-29d50ec616db",
    title: "🧭 AppFolio Rubric Expectations Review",
    workspace: "buildbetter",
    repo: "buildbetter-app/buildbetter",
    branch: "main",
    agentStatus: "idle",
    archived: false,
    excluded: null,
    lastActivityAt: lastAgentAt,
    lastUserAt: "2026-11-24T02:18:00.000Z",
    lastUserText: "Generate and verify the AppFolio Lifecycles report.",
    lastAgentAt,
    lastAgentText,
    lastAgentFull: lastAgentText,
    prRefs: [],
    meta: {
      serverId: SERVER,
      isLocalHost: true,
      paseoCwd: "/home/dev/buildbetter",
      provider: "claude",
      requiresAttention: true,
      attentionReason: "finished",
      historyKnown: true,
      conversation: [
        { role: "user", text: "Generate and verify the AppFolio Lifecycles report.", at: "2026-11-24T02:18:00.000Z" },
        { role: "assistant", text: lastAgentText, at: lastAgentAt }
      ]
    }
  };
}

test("the same goal continuation goes out at most twice while the goal's evidence is unchanged, then one owner question", async (t) => {
  const dir = tempDir(t);
  let nowMs = Date.parse("2026-11-24T03:20:00.000Z");
  const delivered = [];
  let thread = goalThread({ lastAgentAt: "2026-11-24T03:00:00.000Z", lastAgentText: "Working on the report." });
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [thread], factory: () => { throw new Error("no Paseo calls expected"); }, delivered });
  sup.knownThreads.set(thread.key, thread);
  const tracked = sup.trackWork({
    project: "buildbetter",
    goal: "Generate and verify AppFolio Lifecycles & Rubric Expectations report via buildbetter-staging MCP",
    doneCriteria: "Report generated and verified with zero gaps",
    threadKey: thread.key,
    permittedNudges: "resume_owner"
  });

  for (let i = 0; i < 8; i += 1) {
    await sup._tick("timer");
    // Another playbook's send in between (a policy nudge with its own
    // progress-mark shape): on main it reset attemptsWithoutProgress, so
    // the cap never held.
    sup.store.recordNudge(thread.key, { playbook: "idle-report", status: "owner-answer", at: new Date(nowMs + MIN).toISOString() }, { head: null, unresolved: null });
    nowMs += 15 * MIN;
    // The agent replies every time; a reply alone is not progress.
    const replyAt = new Date(nowMs - 3 * MIN).toISOString();
    thread = goalThread({ lastAgentAt: replyAt, lastAgentText: `Still on it (pass ${i + 2}); checking the MCP report again.` });
  }

  const sends = delivered.filter((d) => d.playbook === "goal-continuation");
  assert.equal(sends.length, 2, "two sends of the same continuation, not 8");
  assert.equal(new Set(sends.map((d) => d.message)).size, 1);
  const stalled = sup.store.openQuestions().filter((q) => String(q.dedupeKey).startsWith(`goal-stalled:${tracked.item.id}:`));
  assert.equal(stalled.length, 1, "exactly one owner-visible question");
  assert.equal(stalled[0].kind, "stuck");
  assert.match(stalled[0].title, /goal continuation sent 2×/);
  assert.match(stalled[0].body, /^Sent 2× since 03:20Z; still unverified, no cursor, no PR\./);
  assert.match(stalled[0].body, /AppFolio Lifecycles/);
  assert.equal(stalled[0].meta?.goalId, tracked.item.id);
  assert.match(stalled[0].meta?.agentReply ?? "", /^Still on it/);

  // Real progress (the goal's cursor moved) is a new state: it may go out again.
  await sup.verifyGoalProgress({ id: tracked.item.id, evidenceSummary: "batch 2 verified", cursor: { processed: 2, remaining: 3, total: 5 } });
  nowMs += 15 * MIN;
  await sup._tick("timer");
  assert.equal(delivered.filter((d) => d.playbook === "goal-continuation").length, 3);
});

test("a continuation whose background delivery never reached the agent does not spend its budget", async (t) => {
  const dir = tempDir(t);
  let nowMs = Date.parse("2026-11-24T03:20:00.000Z");
  let thread = goalThread({ lastAgentAt: "2026-11-24T03:00:00.000Z", lastAgentText: "Working on the report." });
  const sends = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false }, decisions: { enabled: false }, limits: { maxNudgesWithoutProgress: 10 } },
    deps: {
      now: () => nowMs,
      listPaseoThreads: async () => [thread],
      fetchPrStates: async () => new Map(),
      executor: {
        // Accepted for a background route, then confirmed never delivered.
        deliver: async (args) => { sends.push(args); return { status: "sent", route: args.route, detail: "started", done: Promise.resolve(false) }; },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  sup.diagnoseTick = async () => {};
  sup.knownThreads.set(thread.key, thread);
  sup.trackWork({ project: "buildbetter", goal: "Verify the AppFolio report", doneCriteria: "Zero gaps", threadKey: thread.key, permittedNudges: "resume_owner" });
  for (let i = 0; i < 4; i += 1) {
    await sup._tick("timer");
    await new Promise((resolve) => setImmediate(resolve));
    nowMs += 15 * MIN;
    thread = goalThread({ lastAgentAt: new Date(nowMs - 3 * MIN).toISOString(), lastAgentText: "Still checking." });
  }
  assert.equal(sends.filter((d) => d.playbook === "goal-continuation").length, 4, "undelivered sends are retried");
  assert.equal(sup.store.openQuestions().filter((q) => String(q.dedupeKey).startsWith("goal-stalled:")).length, 0, "no stalled question for sends that never arrived");
});

test("the owner's keep going on a stalled continuation allows a new round that asks again at its cap", async (t) => {
  const dir = tempDir(t);
  let nowMs = Date.parse("2026-11-24T03:20:00.000Z");
  const delivered = [];
  let thread = goalThread({ lastAgentAt: "2026-11-24T03:00:00.000Z", lastAgentText: "Working on the report." });
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [thread], factory: () => { throw new Error("no Paseo calls expected"); }, delivered });
  sup.knownThreads.set(thread.key, thread);
  sup.trackWork({ project: "buildbetter", goal: "Verify the AppFolio report", doneCriteria: "Zero gaps", threadKey: thread.key, permittedNudges: "resume_owner" });
  const tick = async () => {
    await sup._tick("timer");
    nowMs += 15 * MIN;
    thread = goalThread({ lastAgentAt: new Date(nowMs - 3 * MIN).toISOString(), lastAgentText: "Still checking." });
  };
  for (let i = 0; i < 4; i += 1) await tick();
  assert.equal(delivered.filter((d) => d.playbook === "goal-continuation").length, 2);
  const first = sup.store.openQuestions().find((q) => String(q.dedupeKey).startsWith("goal-stalled:"));
  assert.ok(first);
  await sup.answerQuestion(first.id, "keep going");
  for (let i = 0; i < 4; i += 1) await tick();
  assert.equal(delivered.filter((d) => d.playbook === "goal-continuation").length, 4, "two more after keep going");
  const again = sup.store.openQuestions().filter((q) => String(q.dedupeKey).startsWith("goal-stalled:"));
  assert.equal(again.length, 1);
  assert.notEqual(again[0].id, first.id, "a new question for the new round");
});

test("a precedent directive goes out once per owner turn even when Paseo's lastUserAt moves with the Supervisor's own sends", async (t) => {
  const dir = tempDir(t);
  let nowMs = Date.parse("2026-11-24T03:03:00.000Z");
  const delivered = [];
  const blockedText = "Blocked: production BuildBetter MCP workspace returned no result for AppFolio Lifecycles create_report.";
  const ownerAt = "2026-11-24T02:18:00.000Z";
  let thread = {
    ...goalThread({ lastAgentAt: "2026-11-24T02:50:00.000Z", lastAgentText: blockedText }),
    lastUserAt: ownerAt
  };
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [thread], factory: () => { throw new Error("no Paseo calls expected"); }, delivered });

  await sup._tick("timer");
  const precedent = () => delivered.filter((d) => String(d.playbook).startsWith("precedent:"));
  assert.equal(precedent().length, 1);

  // Hours later the agent restates the same block. The bounded history
  // holds no new owner message, so Paseo's lastUserMessageAt (moved by the
  // Supervisor's own goal continuations) is what lastUserAt reads.
  for (let i = 0; i < 4; i += 1) {
    nowMs += 25 * MIN;
    const at = new Date(nowMs - 2 * MIN).toISOString();
    thread = {
      ...goalThread({ lastAgentAt: at, lastAgentText: blockedText }),
      lastUserAt: new Date(nowMs - 10 * MIN).toISOString(),
      lastUserText: ""
    };
    await sup._tick("timer");
  }
  assert.equal(precedent().length, 1, "the same directive is not re-sent without a real owner turn");

  // A real owner message is a new turn: the directive may go out once more.
  nowMs += 25 * MIN;
  const ownerAgain = new Date(nowMs - 20 * MIN).toISOString();
  const replyAt = new Date(nowMs - 2 * MIN).toISOString();
  const base = goalThread({ lastAgentAt: replyAt, lastAgentText: blockedText });
  thread = {
    ...base,
    lastUserAt: ownerAgain,
    lastUserText: "Try the report again.",
    meta: { ...base.meta, conversation: [...base.meta.conversation, { role: "user", text: "Try the report again.", at: ownerAgain }, { role: "assistant", text: blockedText, at: replyAt }] }
  };
  await sup._tick("timer");
  assert.equal(precedent().length, 2);
});

test("a continuation that fails too is never handed back to the session it continued", async (t) => {
  const dir = tempDir(t);
  // A (codex) was created minutes ago and fails; its continuation B (claude)
  // fails within five minutes of A's creation, so A matches B's lookup
  // window, title, cwd and alternate provider.
  const aFailedAt = "2026-11-24T03:01:00.000Z";
  let nowMs = Date.parse("2026-11-24T03:01:30.000Z");
  const a = { ...sourceAgent(aFailedAt), createdAt: "2026-11-24T02:59:00.000Z" };
  const agents = [a];
  const host = paseoHost({ agents: () => agents });
  let threads = [localThread(a, sourceEntries(aFailedAt))];
  const sup = supervisor(dir, { now: () => nowMs, threads: () => threads, factory: host.factory });
  await sup._tick("timer");
  assert.equal(host.created.length, 1);
  const bKey = `paseo:${SERVER}.new-continuation-1`;
  assert.equal(sup.store.providerFailoverFor(SOURCE_KEY)?.newKey, bKey);

  const bFailedAt = "2026-11-24T03:02:30.000Z";
  nowMs = Date.parse("2026-11-24T03:03:00.000Z");
  const b = { id: "new-continuation-1", title: a.title, status: "error", provider: "claude", model: "claude-opus-5-5", cwd: a.cwd, createdAt: "2026-11-24T03:01:31.000Z", updatedAt: bFailedAt, lastUserMessageAt: "2026-11-24T03:01:31.000Z" };
  agents.push(b);
  threads = [localThread(a, sourceEntries(aFailedAt)), localThread(b, [
    { timestamp: "2026-11-24T03:01:31.000Z", item: { type: "user_message", text: "[OpenAGI supervisor] Automatic provider failover..." } },
    { timestamp: bFailedAt, item: { type: "assistant_message", text: "[System Error] You've hit your usage limit." } }
  ])];
  await sup._tick("timer");
  const bLink = sup.store.providerFailoverFor(bKey);
  assert.notEqual(bLink?.newKey, SOURCE_KEY, "B is not linked back to A");
  assert.equal(host.created.length, 2, "B gets a working continuation of its own");
  assert.equal(bLink?.newKey, `paseo:${SERVER}.new-continuation-2`);
});

test("a continuation accepted by Paseo with its turn unconfirmed still counts toward the cap", async (t) => {
  const dir = tempDir(t);
  let nowMs = Date.parse("2026-11-24T03:20:00.000Z");
  let thread = goalThread({ lastAgentAt: "2026-11-24T03:00:00.000Z", lastAgentText: "Working on the report." });
  const sends = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false }, decisions: { enabled: false } },
    deps: {
      now: () => nowMs,
      listPaseoThreads: async () => [thread],
      fetchPrStates: async () => new Map(),
      executor: {
        // The turn starts late: Paseo took the message, the send reads blocked.
        deliver: async (args) => { sends.push(args); return { status: "blocked", route: args.route, detail: "Message accepted; turn start unconfirmed. No automatic resend." }; },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  sup.diagnoseTick = async () => {};
  sup.knownThreads.set(thread.key, thread);
  sup.trackWork({ project: "buildbetter", goal: "Verify the AppFolio report", doneCriteria: "Zero gaps", threadKey: thread.key, permittedNudges: "resume_owner" });
  for (let i = 0; i < 6; i += 1) {
    await sup._tick("timer");
    nowMs += 15 * MIN;
    thread = goalThread({ lastAgentAt: new Date(nowMs - 3 * MIN).toISOString(), lastAgentText: "Still checking." });
  }
  assert.equal(sends.filter((d) => d.playbook === "goal-continuation").length, 2, "two accepted sends, then it stops");
  assert.equal(sup.store.openQuestions().filter((q) => String(q.dedupeKey).startsWith("goal-stalled:")).length, 1);
});

test("a chain of failovers is followed to the current continuation", async (t) => {
  const dir = tempDir(t);
  const failure = "2026-11-24T14:58:30.000Z";
  let nowMs = Date.parse("2026-11-24T03:00:00.000Z");
  const source = sourceAgent(failure);
  // A -> B (B then hit its own limit) -> C, the chat doing the work now.
  const b = { ...continuationAgent("error"), updatedAt: "2026-11-24T09:00:00.000Z" };
  const c = { ...continuationAgent("idle"), id: "c-continuation", provider: "codex", model: "gpt-6.2-sol", createdAt: "2026-11-24T09:01:00.000Z" };
  const cKey = `paseo:${SERVER}.c-continuation`;
  const host = paseoHost({ agents: () => [source, b, c] });
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure, "Only process tenant 42 from now on."))], factory: host.factory });
  sup.store.recordProviderFailover(SOURCE_KEY, { newKey: CONTINUATION_KEY, failureSig: "02:57-failure" });
  sup.store.recordProviderFailover(CONTINUATION_KEY, { newKey: cKey, failureSig: "09:00-failure" });
  const goal = sup.trackWork({ project: "buildbetter", goal: "Ship the unified Bob chat", doneCriteria: "PR green", threadKey: SOURCE_KEY });
  nowMs = Date.parse("2026-11-24T14:59:00.000Z");

  await sup._tick("timer");
  assert.equal(host.created.length, 0);
  assert.equal(sup.store.providerFailoverFor(SOURCE_KEY)?.newKey, cKey, "linked to the current continuation, not the failed middle one");
  const queued = sup.store.queuedOwnerMessages(cKey);
  assert.equal(queued.length, 1, "the note goes to the chat doing the work");
  assert.match(queued[0].message, /Owner: Only process tenant 42/);
  assert.equal(sup.store.queuedOwnerMessages(CONTINUATION_KEY).length, 0);
  assert.equal(sup.activeWork.findActiveGoalForThread(cKey)?.id, goal.item.id, "the goal moves to the current continuation");
});

test("a watch-only continuation is reused but never gets the automatic note", async (t) => {
  const dir = tempDir(t);
  const failure = "2026-11-24T14:58:30.000Z";
  let nowMs = Date.parse("2026-11-24T03:00:00.000Z");
  const continuation = continuationAgent("idle");
  const source = sourceAgent(failure);
  const host = paseoHost({ agents: () => [source, continuation] });
  const delivered = [];
  const sup = supervisor(dir, { now: () => nowMs, threads: () => [localThread(source, sourceEntries(failure))], factory: host.factory, delivered });
  sup.config.watchOnlySessionIds = [continuation.id];
  sup.store.recordProviderFailover(SOURCE_KEY, { newKey: CONTINUATION_KEY, failureSig: "02:57-failure" });
  nowMs = Date.parse("2026-11-24T14:59:00.000Z");
  await sup._tick("timer");
  assert.equal(host.created.length, 0);
  assert.equal(sup.store.queuedOwnerMessages(CONTINUATION_KEY).length, 0, "no automatic work for a watch-only chat");

  // A note that was already waiting holds too.
  sup.store.enqueueOwnerMessage({ threadKey: CONTINUATION_KEY, message: "[OpenAGI supervisor] handoff", source: "provider-failover", idempotencyKey: "failover:test" });
  await sup.drainQueuedOwnerMessages({ byKey: new Map([[CONTINUATION_KEY, localThread(continuation)]]), started: nowMs });
  assert.equal(delivered.filter((d) => d.thread?.key === CONTINUATION_KEY).length, 0);
});

test("a status check sent in place of a continuation is not charged to the continuation's budget", (t) => {
  const dir = tempDir(t);
  const sup = supervisor(dir, { now: () => Date.parse("2026-11-24T03:20:00.000Z"), threads: () => [], factory: () => { throw new Error("no Paseo calls expected"); } });
  const budget = { key: "t|precedent:p|h", evidenceKey: "e1", threadKey: "t" };
  const action = { threadKey: "t", playbook: "precedent:p", route: "paseo-send", budget, messageHash: "h" };
  const unconfirmed = "Message accepted; turn start unconfirmed. No automatic resend.";
  sup.recordSend(action, { status: "blocked", route: "paseo-send", statusCheck: true, detail: unconfirmed });
  assert.equal(sup.store.continuationBudget(budget.key), null, "only the status check went out");
  sup.recordSend(action, { status: "blocked", route: "paseo-send", detail: unconfirmed });
  assert.equal(sup.store.continuationBudget(budget.key)?.sends, 1, "the proposed words, accepted but unconfirmed, count");
  sup.recordSend(action, { status: "blocked", route: "paseo-send", detail: "Paseo chat is active, closed, or unavailable" });
  assert.equal(sup.store.continuationBudget(budget.key)?.sends, 1, "a send refused before dispatch does not");
});
