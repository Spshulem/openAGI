import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { extractMentionedModelId, isModelUnavailableError, isProviderFailoverErrorReason, isRateLimitOrCooldownError } from "../src/fleet/proxy-health.js";
import { failoverPaseoSessionProvider } from "../src/fleet/paseo-delivery.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-20T01:00:00.000Z");

function tmpDir(t, prefix = "openagi-audit3-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSupervisor(t, overrides = {}) {
  const dir = tmpDir(t);
  const config = resolveFleetConfig({
    OPENAGI_FLEET_MODE: "auto",
    OPENAGI_FLEET_PASEO: "1"
  });
  config.limits = { ...DEFAULTS, ...config.limits, maxSendsPerTick: 10, maxNudgesWithoutProgress: 2 };
  config.paseo = { ...config.paseo, enabled: true };
  return new FleetSupervisor({
    dataDir: dir,
    config,
    now: () => NOW,
    ...overrides
  });
}

test("isModelUnavailableError matches 429 credential cooling-down and rate_limit_error strings", () => {
  assert.equal(
    isModelUnavailableError("API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.)"),
    true
  );
  assert.equal(
    isModelUnavailableError("API Error: Request rejected (429) · This request would exceed your account's rate limit."),
    true
  );
  assert.equal(isModelUnavailableError("rate_limit_error"), true);
  assert.equal(isModelUnavailableError("SyntaxError: Unexpected token"), false);
});

test("coordinateBlockedDependencies skips closed Paseo siblings and backs off blocked deliveries", async (t) => {
  let deliverCalls = 0;
  let nowMs = NOW;
  const sup = makeSupervisor(t, {
    now: () => nowMs,
    deps: {
      executor: {
        deliver: async () => {
          deliverCalls += 1;
          return { status: "blocked", route: "paseo-send", detail: "Paseo chat is active, closed, or unavailable" };
        }
      }
    }
  });

  const blockedThread = {
    key: "paseo:srv_1.blocked",
    kind: "paseo",
    title: "Blocked worker",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: { paseoClosed: false },
    lastAgentAt: new Date(NOW - 15 * MIN).toISOString(),
    lastActivityAt: new Date(NOW - 15 * MIN).toISOString(),
    lastAgentText: "Blocked waiting for sibling session to fix the shared environment."
  };
  const siblingClosed = {
    key: "paseo:srv_1.closed_sib",
    kind: "paseo",
    title: "Closed sibling",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: { paseoClosed: true },
    lastAgentAt: new Date(NOW - 10 * MIN).toISOString(),
    lastActivityAt: new Date(NOW - 10 * MIN).toISOString(),
    lastAgentText: "Done."
  };
  const siblingOpen = {
    key: "paseo:srv_1.open_sib",
    kind: "paseo",
    title: "Open sibling",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: { paseoClosed: false },
    lastAgentAt: new Date(NOW - 2 * MIN).toISOString(),
    lastActivityAt: new Date(NOW - 2 * MIN).toISOString(),
    lastAgentText: "Updated."
  };

  // 1. pendingSiblingSend targeting a closed sibling is dropped without calling executor.deliver.
  sup.blockerCoordinations.set(blockedThread.key, {
    blockedThreadKey: blockedThread.key,
    siblingThreadKey: siblingClosed.key,
    siblingLabel: siblingClosed.title,
    blockerFingerprint: "fp1",
    siblingMessage: "please help",
    pendingSiblingSend: true,
    startedAt: NOW - 2 * MIN,
    expiresAt: NOW + 30 * MIN
  });
  await sup.processDependencyBlockersAndEnrichAlerts({
    items: [
      { thread: blockedThread, classified: { state: "stopped" } },
      { thread: siblingClosed, classified: { state: "idle-no-pr" } }
    ],
    byKey: new Map([[blockedThread.key, blockedThread], [siblingClosed.key, siblingClosed]]),
    decisions: [],
    asks: [],
    askedThreadKeys: new Set(),
    prs: new Map(),
    started: nowMs,
    config: sup.config,
    attempted: new Set(),
    typedInto: new Set(),
    sends: 0,
    deferUi: false
  });
  assert.equal(deliverCalls, 0);
  assert.equal(sup.blockerCoordinations.has(blockedThread.key), false);

  // 2. unblock-dependency resume onto an open thread that returns blocked backs off for 15m and drops after 2 failures.
  sup.blockerCoordinations.set(blockedThread.key, {
    blockedThreadKey: blockedThread.key,
    siblingThreadKey: siblingOpen.key,
    siblingLabel: siblingOpen.title,
    blockerFingerprint: "fp2",
    pendingSiblingSend: false,
    passiveWatch: false,
    startedAt: NOW - 10 * MIN,
    expiresAt: NOW + 30 * MIN
  });
  const callCoord = () => sup.processDependencyBlockersAndEnrichAlerts({
    items: [
      { thread: blockedThread, classified: { state: "stopped" } },
      { thread: siblingOpen, classified: { state: "idle-no-pr" } }
    ],
    byKey: new Map([[blockedThread.key, blockedThread], [siblingOpen.key, siblingOpen]]),
    decisions: [],
    asks: [],
    askedThreadKeys: new Set(),
    prs: new Map(),
    started: nowMs,
    config: sup.config,
    attempted: new Set(),
    typedInto: new Set(),
    sends: 0,
    deferUi: false
  });

  await callCoord();
  assert.equal(deliverCalls, 1);
  // Immediately retrying within 15m must NOT call executor.deliver again.
  nowMs += 45_000;
  await callCoord();
  assert.equal(deliverCalls, 1);
  // After 15m backoff, second blocked attempt deletes the watch and records cooldown.
  nowMs += 16 * MIN;
  await callCoord();
  assert.equal(deliverCalls, 2);
  assert.equal(sup.blockerCoordinations.has(blockedThread.key), false);
  assert.ok(sup.blockerCoordinationHistory.size >= 1);

  // 3. Closed blocked thread is never sent unblock-dependency blindly.
  const closedBlocked = { ...blockedThread, key: "paseo:srv_1.closed_blocked", meta: { paseoClosed: true } };
  sup.blockerCoordinations.set(closedBlocked.key, {
    blockedThreadKey: closedBlocked.key,
    siblingThreadKey: siblingOpen.key,
    siblingLabel: siblingOpen.title,
    blockerFingerprint: "fp3",
    pendingSiblingSend: false,
    passiveWatch: false,
    startedAt: NOW - 10 * MIN,
    expiresAt: NOW + 30 * MIN
  });
  await sup.processDependencyBlockersAndEnrichAlerts({
    items: [
      { thread: closedBlocked, classified: { state: "stopped" } },
      { thread: siblingOpen, classified: { state: "idle-no-pr" } }
    ],
    byKey: new Map([[closedBlocked.key, closedBlocked], [siblingOpen.key, siblingOpen]]),
    decisions: [],
    asks: [],
    askedThreadKeys: new Set(),
    prs: new Map(),
    started: nowMs,
    config: sup.config,
    attempted: new Set(),
    typedInto: new Set(),
    sends: 0,
    deferUi: false
  });
  assert.equal(deliverCalls, 2);
});

test("hasOpenActionableCardForPrOrThread blocks duplicate generic judge asks against open ready/goal-gate cards", (t) => {
  const sup = makeSupervisor(t);
  sup.store.upsertQuestion({
    dedupeKey: "ready:buildbetter-app/buildbetter#12438:abc",
    kind: "ready",
    threadKey: "paseo:srv_1.other",
    prRef: "buildbetter-app/buildbetter#12438",
    title: "buildbetter #12438 ready. Needs approve.",
    options: ["approved", "later"]
  });

  // Same PR in different casing / different thread is detected as already covered.
  assert.equal(
    sup.hasOpenActionableCardForPrOrThread("paseo:srv_1.judge_thread", "BuildBetter-App/buildbetter#12438"),
    true
  );
  // Different PR and thread is not covered.
  assert.equal(
    sup.hasOpenActionableCardForPrOrThread("paseo:srv_1.other2", "buildbetter-app/buildbetter#99999"),
    false
  );
  // Pending ask queued this tick also suppresses duplicate generic judge ask.
  assert.equal(
    sup.hasOpenActionableCardForPrOrThread("paseo:srv_1.new", "buildbetter-app/bb-website#358", [
      { question: { kind: "agent-ask", threadKey: "paseo:srv_1.gg", prRef: "buildbetter-app/bb-website#358", title: "bb-website #358: approve merge and cuts?" } }
    ]),
    true
  );
  // Generic judge card itself does NOT count as a canonical blocker suppressing real asks.
  sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv_1.gen:1",
    kind: "agent-ask",
    askedBy: "judge",
    threadKey: "paseo:srv_1.gen",
    prRef: "buildbetter-app/buildbetter#55555",
    title: "buildbetter #55555: Needs your decision",
    options: ["continue", "open thread"]
  });
  assert.equal(
    sup.hasOpenActionableCardForPrOrThread("paseo:srv_1.gen2", "buildbetter-app/buildbetter#55555"),
    false
  );
});

test("act() auto-fails over sleeping 429 cooling-down Paseo session on attempt 1 and clears session-error card", async (t) => {
  const switches = [];
  const sup = makeSupervisor(t);
  sup.switchPaseoProvider = async (key, opts) => {
    switches.push({ key, opts });
    return {
      ok: true,
      reused: false,
      fromProvider: "claude",
      fromModel: "claude-opus-5-5",
      toProvider: "codex",
      toModel: "gpt-6.3-astra",
      provider: "codex/gpt-6.3-astra",
      newKey: "paseo:srv_1.respawned",
      detail: "Switched to codex/gpt-6.3-astra"
    };
  };

  const errText = "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: rate limit exceeded)";
  const sleepingErrThread = {
    key: "paseo:srv_1.bob_release",
    kind: "paseo",
    title: "Coordinate BoB release",
    agentStatus: "error",
    watchOnly: false,
    meta: { provider: "claude/claude-opus-5-5", model: "claude-opus-5-5", paseoClosed: true, requiresAttention: true, attentionReason: "error" },
    error: { kind: "overloaded", text: errText },
    lastAgentAt: new Date(NOW - 30 * MIN).toISOString(),
    lastActivityAt: new Date(NOW - 30 * MIN).toISOString()
  };
  const errCard = sup.store.upsertQuestion({
    dedupeKey: "session-error:paseo:srv_1.bob_release:1",
    kind: "session-error",
    threadKey: sleepingErrThread.key,
    title: "Coordinate BoB release: session hit an error",
    body: errText,
    options: ["Switch model", "Try another provider", "Retry", "Got it"]
  });
  const watchOnlyThread = {
    ...sleepingErrThread,
    key: "paseo:srv_1.watch_only_bob",
    watchOnly: true,
    meta: { ...sleepingErrThread.meta, watchOnly: true }
  };

  // Also seed duplicate generic judge ask alongside canonical ready card to verify scan() dedupe.
  const readyCard = sup.store.upsertQuestion({
    dedupeKey: "ready:buildbetter-app/bb-recorder#468:head",
    kind: "ready",
    threadKey: "paseo:srv_1.rec",
    prRef: "buildbetter-app/bb-recorder#468",
    title: "bb-recorder #468 ready. Needs approve.",
    options: ["approved", "later"]
  });
  const dupJudgeCard = sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv_1.rec_judge:1",
    kind: "agent-ask",
    askedBy: "judge",
    threadKey: "paseo:srv_1.rec_judge",
    prRef: "buildbetter-app/bb-recorder#468",
    title: "bb-recorder #468: Needs your decision",
    options: ["continue", "open thread"]
  });

  await sup.act(
    [],
    {
      mode: "auto",
      config: sup.config,
      manager: null,
      items: [
        { thread: sleepingErrThread, classified: { state: "stopped", reason: "error" }, pr: null },
        { thread: watchOnlyThread, classified: { state: "stopped", reason: "error" }, pr: null }
      ],
      prs: new Map([
        ["buildbetter-app/bb-recorder#468", {
          ref: "buildbetter-app/bb-recorder#468",
          state: "OPEN",
          ci: { state: "SUCCESS" },
          reviewDecision: "REVIEW_REQUIRED",
          mergeable: "MERGEABLE"
        }]
      ]),
      byKey: new Map([
        [sleepingErrThread.key, sleepingErrThread],
        [watchOnlyThread.key, watchOnlyThread],
        ["paseo:srv_1.rec", {
          key: "paseo:srv_1.rec",
          kind: "paseo",
          title: "bb-recorder #468",
          agentStatus: "idle",
          meta: { paseoClosed: false },
          lastAgentAt: new Date(NOW - 10 * MIN).toISOString(),
          lastActivityAt: new Date(NOW - 10 * MIN).toISOString()
        }]
      ]),
      started: NOW,
      skipReview: true
    }
  );

  assert.equal(switches.length, 1, "only non-watchOnly 429 thread should fail over");
  assert.equal(switches[0].key, sleepingErrThread.key);
  assert.equal(switches[0].opts.respawnSleeping, true);

  const openIds = new Set(sup.store.openQuestions().map((q) => q.id));
  assert.ok(!openIds.has(errCard.id), "open session-error card should be cleared after failover");
  assert.ok(openIds.has(readyCard.id), "canonical ready card must remain open");
  assert.ok(!openIds.has(dupJudgeCard.id), "duplicate generic judge 'Needs your decision' card must be closed");
});

test("proxy-health helpers classify 429 cooldown reasons and extract real model IDs", () => {
  const cooldownMsg = "[System Error] API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit.)";
  assert.equal(isRateLimitOrCooldownError(cooldownMsg), true);
  assert.equal(isRateLimitOrCooldownError("CI red on bb-recorder#472"), false);
  assert.equal(isProviderFailoverErrorReason(cooldownMsg, null), true);
  assert.equal(isProviderFailoverErrorReason("CI red on bb-recorder#472", null), false);
  assert.equal(extractMentionedModelId(cooldownMsg), "claude-opus-5-5");
  assert.equal(extractMentionedModelId("The model is unavailable right now"), null);
});

test("failoverPaseoSessionProvider with respawnSleeping and 429 cooldown reason crosses over to codex instead of staying on claude", async () => {
  const created = [];
  const existingAgents = [
    {
      id: "sleeping-429",
      title: "Coordinate BoB release",
      cwd: "/home/dev/Dev/buildbetter",
      provider: "claude",
      model: "claude-opus-5-5",
      status: "closed",
      updatedAt: "2026-12-20T00:30:00.000Z"
    }
  ];
  const api = {
    serverId: "srv_local",
    providers: {
      waitForReady: async () => ({
        entries: [
          {
            provider: "claude",
            status: "ready",
            models: [{ id: "claude-opus-5-5", label: "Opus 5.5" }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5" }],
            modes: [{ id: "bypassPermissions", label: "Bypass" }]
          },
          {
            provider: "codex",
            status: "ready",
            models: [{ id: "gpt-6.3-astra", label: "Astra" }],
            modes: [{ id: "full-access", label: "Full access" }]
          }
        ]
      })
    },
    agents: {
      ref: (id) => ({
        current: () => existingAgents.find((a) => a.id === id) ?? null,
        refresh: async () => {},
        send: async () => { throw new Error("should not call ref.send on closed 429 failover"); },
        applyConfig: async () => { throw new Error("should not call ref.applyConfig on closed 429 failover"); },
        timeline: {
          refetch: async () => ({
            entries: [
              { item: { type: "user_message", text: "Coordinate the authorized BoB release." } },
              { item: { type: "assistant_message", text: "Checking release PRs now." } }
            ]
          })
        }
      }),
      list: async () => ({ entries: existingAgents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      create: async (opts) => {
        created.push(opts);
        const rec = {
          id: `cont-${created.length}`,
          title: opts.title,
          cwd: opts.cwd,
          provider: String(opts.config.provider).split("/")[0],
          model: String(opts.config.provider).split("/")[1],
          status: "idle",
          createdAt: "2026-12-20T01:25:05.000Z",
          updatedAt: "2026-12-20T01:25:05.000Z"
        };
        existingAgents.push(rec);
        return { id: rec.id, ...rec };
      }
    }
  };
  const client = {
    ...api,
    info: { serverId: "srv_local" },
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_local" }, hosts: [{ serverId: "srv_local", enabled: true, status: "online" }] }),
      client: async () => api
    }
  };
  const thread = {
    key: "paseo:srv_local.sleeping-429",
    id: "sleeping-429",
    kind: "paseo",
    title: "Coordinate BoB release",
    lastAgentAt: "2026-12-20T00:30:00.000Z",
    error: null,
    meta: { serverId: "srv_local", paseoCwd: "/home/dev/Dev/buildbetter", provider: "claude", model: "claude-opus-5-5", paseoClosed: true }
  };
  const res = await failoverPaseoSessionProvider({
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws" } },
    thread,
    reason: "[System Error] API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit.)",
    factory: () => client,
    respawnSleeping: true
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.toProvider, "codex");
  assert.equal(res.toModel, "gpt-6.3-astra");
  assert.equal(created.length, 1);
  assert.match(created[0].prompt, /Automatic provider failover/);
  assert.doesNotMatch(created[0].prompt, /Continuing sleeping session/);
});

test("act() recovers aborted Paseo thread with open 429 session-error card and dedupes rewritten judge cards", async (t) => {
  const switches = [];
  const sup = makeSupervisor(t);
  sup.switchPaseoProvider = async (key, opts) => {
    switches.push({ key, opts });
    return {
      ok: true,
      reused: false,
      fromProvider: "claude",
      fromModel: "claude-opus-5-5",
      toProvider: "codex",
      toModel: "gpt-6.3-astra",
      provider: "codex/gpt-6.3-astra",
      newKey: "paseo:srv_1.aborted_respawned",
      detail: "Switched to codex/gpt-6.3-astra"
    };
  };

  const errText = "[System Error] API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: rate limit exceeded)";
  const abortedThread = {
    key: "paseo:srv_1.sales_aborted",
    kind: "paseo",
    title: "Sales v1 PR review",
    agentStatus: "aborted",
    watchOnly: false,
    meta: { provider: "claude/claude-opus-5-5", model: "claude-opus-5-5", paseoClosed: false },
    error: null,
    lastAgentAt: new Date(NOW - 30 * MIN).toISOString(),
    lastActivityAt: new Date(NOW - 30 * MIN).toISOString()
  };
  const abortedWatchOnly = {
    ...abortedThread,
    key: "paseo:srv_1.sales_watch_only",
    watchOnly: true,
    meta: { ...abortedThread.meta, watchOnly: true }
  };
  const abortedErrCard = sup.store.upsertQuestion({
    dedupeKey: "session-error:paseo:srv_1.sales_aborted:1",
    kind: "session-error",
    threadKey: abortedThread.key,
    title: "Sales v1 PR review: session hit an error",
    body: errText,
    options: ["Switch model", "Retry", "Got it"]
  });
  const watchOnlyErrCard = sup.store.upsertQuestion({
    dedupeKey: "session-error:paseo:srv_1.sales_watch_only:1",
    kind: "session-error",
    threadKey: abortedWatchOnly.key,
    title: "Sales v1 watchOnly: session hit an error",
    body: errText,
    options: ["Switch model", "Retry", "Got it"]
  });

  // Rewritten judge card on #12438 alongside canonical ready card, plus standalone judge card on #9300.
  const ready12438 = sup.store.upsertQuestion({
    dedupeKey: "ready:buildbetter-app/buildbetter#12438:head",
    kind: "ready",
    threadKey: "paseo:srv_1.pr12438",
    prRef: "buildbetter-app/buildbetter#12438",
    title: "buildbetter #12438 ready. Needs approve.",
    options: ["approved", "later"]
  });
  const rewrittenDupJudge = sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv_1.pr12438_judge:1",
    kind: "agent-ask",
    askedBy: "judge",
    threadKey: "paseo:srv_1.pr12438_judge",
    prRef: "buildbetter-app/buildbetter#12438",
    title: "buildbetter #12438: approve optional tools fix?",
    options: ["approve PR #12438", "wait"]
  });
  const standaloneJudge9300 = sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv_1.pr9300_judge:1",
    kind: "agent-ask",
    askedBy: "judge",
    threadKey: "paseo:srv_1.pr9300_judge",
    prRef: "buildbetter-app/buildbetter#9300",
    title: "buildbetter #9300: approve staff import changes?",
    options: ["approve PR #9300", "wait"]
  });

  await sup.act(
    [],
    {
      mode: "auto",
      config: sup.config,
      manager: null,
      items: [
        { thread: abortedThread, classified: { state: "stopped", reason: "aborted" }, pr: null },
        { thread: abortedWatchOnly, classified: { state: "stopped", reason: "aborted" }, pr: null }
      ],
      prs: new Map([
        ["buildbetter-app/buildbetter#12438", { ref: "buildbetter-app/buildbetter#12438", state: "OPEN", ci: { state: "SUCCESS" }, reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE" }],
        ["buildbetter-app/buildbetter#9300", { ref: "buildbetter-app/buildbetter#9300", state: "OPEN", ci: { state: "SUCCESS" }, reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE" }]
      ]),
      byKey: new Map([
        [abortedThread.key, abortedThread],
        [abortedWatchOnly.key, abortedWatchOnly],
        ["paseo:srv_1.pr12438", { key: "paseo:srv_1.pr12438", kind: "paseo", title: "buildbetter #12438", agentStatus: "idle", meta: { paseoClosed: false }, lastAgentAt: new Date(NOW - 10 * MIN).toISOString(), lastActivityAt: new Date(NOW - 10 * MIN).toISOString() }],
        ["paseo:srv_1.pr9300_judge", { key: "paseo:srv_1.pr9300_judge", kind: "paseo", title: "buildbetter #9300", agentStatus: "idle", meta: { paseoClosed: false }, lastAgentAt: new Date(NOW - 10 * MIN).toISOString(), lastActivityAt: new Date(NOW - 10 * MIN).toISOString() }]
      ]),
      started: NOW,
      skipReview: true
    }
  );

  assert.equal(switches.length, 1, "only non-watchOnly aborted 429 thread should fail over");
  assert.equal(switches[0].key, abortedThread.key);
  assert.equal(switches[0].opts.respawnSleeping, true);
  assert.match(switches[0].opts.reason, /cooling down/i);

  const openIds = new Set(sup.store.openQuestions().map((q) => q.id));
  assert.ok(!openIds.has(abortedErrCard.id), "aborted thread 429 session-error card must resolve after failover");
  assert.ok(openIds.has(watchOnlyErrCard.id), "watchOnly thread session-error card must remain open");
  assert.ok(openIds.has(ready12438.id), "canonical ready card #12438 must remain open");
  assert.ok(!openIds.has(rewrittenDupJudge.id), "rewritten duplicate judge card on #12438 must be closed");
  assert.ok(openIds.has(standaloneJudge9300.id), "standalone judge card on #9300 must remain open");
});
