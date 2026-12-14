import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  DEFAULT_PASEO_MODELS,
  ROUTINE_PASEO_MODELS,
  applyPreferencePatch,
  defaultPreferences,
  normalizePreferences
} from "../src/fleet/preferences.js";
import {
  isComplexTaskPrompt,
  resolveEffectiveSessionEffort,
  resolvePaseoAgentConfig,
  resolveSmartModelForTask,
  startNativeCodingSession
} from "../src/fleet/coordinator.js";
import {
  FleetSupervisor,
  STALE_NUDGE_COOLDOWN_MS,
  countThreadNudgesInWindow,
  lastStaleNudgeAt
} from "../src/fleet/supervisor.js";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { DirectRunnerManager } from "../src/coding/direct-runner/index.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue } from "../src/coding/queue.js";

function makeStubDriver(providerName, turnsLog) {
  return {
    async runTurn(args) {
      turnsLog.push({ provider: providerName, ...args });
      args.onPromptSubmitted?.();
      const reply = `${providerName} ack: ${args.text.slice(0, 60)}`;
      args.onDelta?.({ delta: reply, text: reply });
      return {
        text: reply,
        nativeSessionId: `${providerName}_native_${turnsLog.length}`,
        promptSubmitted: true
      };
    },
    interrupt() {}
  };
}

function makeNativeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-quota-routing-"));
  const repoDir = path.join(dir, "repos", "openAGI");
  fs.mkdirSync(repoDir, { recursive: true });
  const localNodeId = "node_local_quota";
  const codingStore = new CodingStore({ dataDir: dir });
  const leaseManager = new WriterLeaseManager({ dir: path.join(codingStore.dir, "leases") });
  const turnsLog = [];
  const directRunner = new DirectRunnerManager({
    store: codingStore,
    dataDir: dir,
    localHostNodeId: () => localNodeId,
    codexDriver: makeStubDriver("codex", turnsLog),
    claudeDriver: makeStubDriver("claude", turnsLog),
    antigravityDriver: makeStubDriver("antigravity", turnsLog)
  });
  const writeRouter = new CodingWriteRouter({
    store: codingStore,
    leaseManager,
    runners: { direct: directRunner.asWriteRunner() }
  });
  const chatQueue = new CodingChatQueue({
    dir: path.join(codingStore.dir, "queues"),
    writeRouter
  });

  const events = new EventEmitter();
  const runtime = {
    events,
    localNodeId,
    getLocalNodeId: () => localNodeId,
    getCodingStore: () => codingStore,
    getCodingDirectRunner: () => directRunner,
    getCodingWriteRouter: () => writeRouter,
    getCodingChatQueue: () => chatQueue
  };

  const supervisor = new FleetSupervisor({
    dataDir: dir,
    runtime,
    config: {
      paseo: { enabled: false },
      paths: { defaultCwd: repoDir }
    },
    deps: {
      getCodingStore: () => codingStore,
      getCodingDirectRunner: () => directRunner,
      getCodingWriteRouter: () => writeRouter,
      getCodingChatQueue: () => chatQueue,
      getLocalNodeId: () => localNodeId
    }
  });

  return {
    dir,
    repoDir,
    supervisor,
    turnsLog,
    async cleanup() {
      await chatQueue.close();
      await directRunner.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("preferences.js exports ROUTINE_PASEO_MODELS and validates smartModelRouting & maxNudgesPerThreadPerDay", () => {
  assert.deepEqual(ROUTINE_PASEO_MODELS, {
    claude: "claude-sonnet-5-5",
    codex: "gpt-6.3-astra",
    antigravity: "gemini-4-neon"
  });
  assert.equal(Object.isFrozen(ROUTINE_PASEO_MODELS), true);
  assert.deepEqual(DEFAULT_PASEO_MODELS, {
    claude: "claude-opus-5-5",
    codex: "gpt-6.3-astra",
    antigravity: "gemini-4-neon"
  });

  const defs = defaultPreferences({});
  assert.equal(defs.smartModelRouting, true);
  assert.equal(defs.maxNudgesPerThreadPerDay, 6);

  assert.equal(defaultPreferences({ OPENAGI_SMART_MODEL_ROUTING: "false" }).smartModelRouting, false);
  assert.equal(defaultPreferences({ OPENAGI_MAX_NUDGES_PER_THREAD_PER_DAY: "10" }).maxNudgesPerThreadPerDay, 10);

  // normalizePreferences preserves booleans and clamps 1..50
  const norm = normalizePreferences({ smartModelRouting: false, maxNudgesPerThreadPerDay: 99 });
  assert.equal(norm.smartModelRouting, false);
  assert.equal(norm.maxNudgesPerThreadPerDay, 50);

  const normInvalid = normalizePreferences({ smartModelRouting: "yes", maxNudgesPerThreadPerDay: 0 });
  assert.equal(normInvalid.smartModelRouting, true);
  assert.equal(normInvalid.maxNudgesPerThreadPerDay, 6);

  const normNeg = normalizePreferences({ maxNudgesPerThreadPerDay: -3 });
  assert.equal(normNeg.maxNudgesPerThreadPerDay, 6);

  // applyPreferencePatch updates smartModelRouting and maxNudgesPerThreadPerDay cleanly
  const patched1 = applyPreferencePatch(defs, { smartModelRouting: false, maxNudgesPerThreadPerDay: 12 });
  assert.equal(patched1.smartModelRouting, false);
  assert.equal(patched1.maxNudgesPerThreadPerDay, 12);

  const patched2 = applyPreferencePatch(patched1, { smartModelRouting: true, maxNudgesPerThreadPerDay: 100 });
  assert.equal(patched2.smartModelRouting, true);
  assert.equal(patched2.maxNudgesPerThreadPerDay, 50);

  const patchedIgnored = applyPreferencePatch(patched2, { smartModelRouting: "invalid", maxNudgesPerThreadPerDay: 0 });
  assert.equal(patchedIgnored.smartModelRouting, true);
  assert.equal(patchedIgnored.maxNudgesPerThreadPerDay, 50);

  const patchedReset = applyPreferencePatch(patched2, { maxNudgesPerThreadPerDay: null });
  assert.equal(patchedReset.maxNudgesPerThreadPerDay, 6);
});

test("resolveSmartModelForTask, resolveEffectiveSessionEffort, resolvePaseoAgentConfig, and startNativeCodingSession route routine vs complex prompts cleanly", async (t) => {
  assert.equal(isComplexTaskPrompt("Fix typo in button label"), false);
  assert.equal(isComplexTaskPrompt("Root-cause architecture refactor of scheduler"), true);
  assert.equal(isComplexTaskPrompt("Run checks", "Security audit for OAuth"), true);
  assert.equal(isComplexTaskPrompt("Debug deadlock and race condition in queue"), true);

  const smartPrefs = defaultPreferences({});
  const disabledPrefs = applyPreferencePatch(smartPrefs, { smartModelRouting: false });

  // Direct resolveSmartModelForTask
  assert.equal(
    resolveSmartModelForTask({ provider: "claude", prompt: "Fix button padding in CSS", preferences: smartPrefs }),
    "claude-sonnet-5-5"
  );
  assert.equal(
    resolveSmartModelForTask({ provider: "codex", prompt: "Update README badge link", preferences: smartPrefs }),
    "gpt-6.3-astra"
  );
  assert.equal(
    resolveSmartModelForTask({ provider: "antigravity", prompt: "Tweak card spacing", preferences: smartPrefs }),
    "gemini-4-neon"
  );
  assert.equal(
    resolveSmartModelForTask({ provider: "claude", prompt: "Root-cause architecture refactor of auth", preferences: smartPrefs }),
    "claude-opus-5-5"
  );
  assert.equal(
    resolveSmartModelForTask({ provider: "codex", prompt: "Deep dive race condition investigation", preferences: smartPrefs }),
    "gpt-6.3-astra"
  );
  // Explicit model always wins
  assert.equal(
    resolveSmartModelForTask({
      provider: "claude",
      explicitModel: "claude-opus-5-5",
      prompt: "Fix typo",
      preferences: smartPrefs
    }),
    "claude-opus-5-5"
  );
  // Disabled smartModelRouting returns flagship model
  assert.equal(
    resolveSmartModelForTask({ provider: "claude", prompt: "Fix typo", preferences: disabledPrefs }),
    "claude-opus-5-5"
  );
  assert.equal(
    resolveSmartModelForTask({ provider: "codex", prompt: "Fix typo", preferences: disabledPrefs }),
    "gpt-6.3-astra"
  );

  // Effort routing
  assert.equal(resolveEffectiveSessionEffort({ prompt: "Fix typo in README", preferences: smartPrefs }), "medium");
  assert.equal(resolveEffectiveSessionEffort({ prompt: "Root-cause architecture refactor", preferences: smartPrefs }), "xhigh");
  assert.equal(resolveEffectiveSessionEffort({ prompt: "Fix typo in README", preferences: disabledPrefs }), "high");
  assert.equal(resolveEffectiveSessionEffort({ effort: "high", prompt: "Fix typo in README", preferences: smartPrefs }), "high");

  // Paseo config routing (discovery + fallback)
  const mockPaseoApi = {
    providers: {
      waitForReady: async () => ({
        entries: [
          {
            provider: "claude",
            status: "ready",
            modes: [{ id: "bypassPermissions" }],
            models: [
              { id: "claude-opus-5-5", label: "Opus 5.5", thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }] },
              { id: "claude-sonnet-5-5", label: "Sonnet 5.5", thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }] }
            ]
          },
          {
            provider: "codex",
            status: "ready",
            modes: [{ id: "full-access" }],
            models: [
              { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }] },
              { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }] },
              { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }] }
            ]
          }
        ]
      })
    },
    agents: { list: async () => ({ entries: [] }) }
  };

  const paseoRoutineClaude = await resolvePaseoAgentConfig(mockPaseoApi, "/home/dev/openAGI", {
    provider: "claude",
    prompt: "Update footer copyright year",
    preferences: smartPrefs
  });
  assert.equal(paseoRoutineClaude.model, "claude-sonnet-5-5");
  assert.equal(paseoRoutineClaude.thinkingOptionId, "medium");

  const paseoRoutineCodex = await resolvePaseoAgentConfig(mockPaseoApi, "/home/dev/openAGI", {
    provider: "codex",
    prompt: "Rename button label",
    preferences: smartPrefs
  });
  assert.equal(paseoRoutineCodex.model, "gpt-6.3-astra");
  assert.equal(paseoRoutineCodex.thinkingOptionId, "medium");

  const paseoComplexClaude = await resolvePaseoAgentConfig(mockPaseoApi, "/home/dev/openAGI", {
    provider: "claude",
    prompt: "Root-cause architecture refactor of fleet coordinator",
    preferences: smartPrefs
  });
  assert.equal(paseoComplexClaude.model, "claude-opus-5-5");
  assert.equal(paseoComplexClaude.thinkingOptionId, "xhigh");

  const paseoExplicitOverride = await resolvePaseoAgentConfig(mockPaseoApi, "/home/dev/openAGI", {
    model: "claude-opus-5-5",
    prompt: "Fix typo",
    preferences: smartPrefs
  });
  assert.equal(paseoExplicitOverride.model, "claude-opus-5-5");

  // Discovery-down fallback also honors smartModelRouting
  const failedApi = {
    providers: {
      waitForReady: async () => { throw new Error("offline"); },
      snapshot: async () => ({ entries: [] })
    }
  };
  const fallbackRoutine = await resolvePaseoAgentConfig(failedApi, "/home/dev/openAGI", {
    provider: "codex",
    prompt: "Update copy text",
    preferences: smartPrefs
  });
  assert.equal(fallbackRoutine.model, "gpt-6.3-astra");
  assert.equal(fallbackRoutine.thinkingOptionId, "medium");

  // End-to-end startNativeCodingSession
  const h = makeNativeHarness();
  t.after(() => h.cleanup());

  const nativeRoutineClaude = await startNativeCodingSession(h.supervisor, {
    cwd: h.repoDir,
    provider: "claude",
    title: "Button copy tweak",
    prompt: "Change Save button label to Apply",
    forceNew: true
  });
  assert.equal(nativeRoutineClaude.model, "claude-sonnet-5-5");
  assert.equal(nativeRoutineClaude.effort, "medium");

  const nativeRoutineCodex = await startNativeCodingSession(h.supervisor, {
    cwd: h.repoDir,
    provider: "codex",
    title: "Small lint fix",
    prompt: "Fix unused import in helper.js",
    forceNew: true
  });
  assert.equal(nativeRoutineCodex.model, "gpt-6.3-astra");
  assert.equal(nativeRoutineCodex.effort, "medium");

  const nativeComplexClaude = await startNativeCodingSession(h.supervisor, {
    cwd: h.repoDir,
    provider: "claude",
    title: "Auth refactor",
    prompt: "Root-cause architecture refactor of token refresh deadlock",
    forceNew: true
  });
  assert.equal(nativeComplexClaude.model, "claude-opus-5-5");
  assert.equal(nativeComplexClaude.effort, "xhigh");

  const nativeExplicitModel = await startNativeCodingSession(h.supervisor, {
    cwd: h.repoDir,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Explicit flagship tweak",
    prompt: "Fix typo in README",
    forceNew: true
  });
  assert.equal(nativeExplicitModel.model, "claude-opus-5-5");

  await h.supervisor.updatePreferences({ smartModelRouting: false }, { by: "owner" });
  const nativeSmartOff = await startNativeCodingSession(h.supervisor, {
    cwd: h.repoDir,
    provider: "claude",
    title: "Routine with smart off",
    prompt: "Fix typo in README",
    forceNew: true
  });
  assert.equal(nativeSmartOff.model, "claude-opus-5-5");
  assert.equal(nativeSmartOff.effort, "high");
});

test("countThreadNudgesInWindow, lastStaleNudgeAt, hard 24h nudge cap, and 15m stale backoff protect threads without blocking owner actions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-nudge-cap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nowMs = Date.parse("2026-12-09T12:00:00.000Z");
  const deliveries = [];
  const executor = {
    deliver: async (args) => {
      deliveries.push({ ...args, at: nowMs });
      return { status: "sent", route: args.route, detail: "delivered" };
    }
  };
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: {
      mode: "auto",
      paseo: { enabled: false },
      decisions: { enabled: false }
    },
    deps: {
      now: () => nowMs,
      executor,
      nudgeJudge: { enabled: false },
      decisionsGate: { enabled: false }
    }
  });
  sup.setMode("auto");

  const threadKey = "paseo:srv_local.ebb6f635";
  const thread = {
    key: threadKey,
    kind: "paseo",
    id: "ebb6f635",
    title: "Loss review Batch A",
    workspace: "loss-review",
    agentStatus: "idle",
    prRefs: [],
    meta: { serverId: "srv_local", isLocalHost: true, paseoCwd: "/home/dev/loss-review" }
  };
  const byKey = new Map([[threadKey, thread]]);
  const makeDecision = (msg = "Continue next batch") => ({
    threadKey,
    state: "idle-no-pr",
    action: "nudge",
    playbook: "goal-continuation",
    route: "paseo-send",
    judged: true,
    reason: "active goal unverified",
    message: msg,
    messageHash: `hash_${msg.length}_${nowMs}`
  });

  // 1. Stale-nudge 15-minute backoff stops 2-minute stale hammering
  const staleAt = nowMs - 2 * 60_000;
  sup.store.recordAction({
    kind: "nudge",
    playbook: "goal-continuation",
    threadKey,
    status: "stale",
    at: new Date(staleAt).toISOString(),
    detail: "not sent: linked active work is no longer active"
  });
  assert.equal(lastStaleNudgeAt(sup.store, threadKey), staleAt);
  // Failed/stale delivery attempts do NOT burn the daily nudge cap.
  assert.equal(countThreadNudgesInWindow(sup.store, threadKey, { now: nowMs }), 0);

  // 2 minutes after stale -> MUST be skipped by STALE_NUDGE_COOLDOWN_MS (15m)
  const d1 = makeDecision("Batch try 1");
  await sup.act([d1], {
    mode: "auto",
    byKey,
    manager: null,
    started: nowMs,
    config: sup.config
  });
  assert.equal(deliveries.length, 0, "must not deliver during 15m stale nudge backoff");
  assert.match(d1.reason, /stale nudge backoff/i);

  // Advance past 15m stale backoff -> delivery succeeds!
  nowMs += STALE_NUDGE_COOLDOWN_MS;
  const d2 = makeDecision("Batch try 2");
  await sup.act([d2], {
    mode: "auto",
    byKey,
    manager: null,
    started: nowMs,
    config: sup.config
  });
  assert.equal(deliveries.length, 1, "delivery allowed once 15m stale backoff expires");
  // Most recent autonomous nudge is now "sent", so lastStaleNudgeAt is null
  assert.equal(lastStaleNudgeAt(sup.store, threadKey), null);
  // Action + ledger pair for the single delivery must NOT double-count (stale excluded -> 1 sent)
  assert.equal(countThreadNudgesInWindow(sup.store, threadKey, { now: nowMs }), 1);

  // Explicit owner actions, failed/stale attempts, and >24h old nudges must NOT count toward the 24h cap
  sup.store.recordNudge(threadKey, {
    playbook: "owner-answer",
    route: "paseo-send",
    status: "owner-answer",
    at: new Date(nowMs - 60_000).toISOString()
  });
  sup.store.recordAction({
    kind: "nudge",
    playbook: "owner-message",
    threadKey,
    status: "sent",
    by: "owner",
    at: new Date(nowMs - 30_000).toISOString()
  });
  sup.store.recordAction({
    kind: "nudge",
    playbook: "goal-continuation",
    threadKey,
    status: "stale",
    at: new Date(nowMs - 25 * 60 * 60_000).toISOString()
  });
  sup.store.recordAction({
    kind: "nudge",
    playbook: "resume",
    threadKey,
    status: "failed",
    at: new Date(nowMs - 10 * 60_000).toISOString()
  });
  assert.equal(countThreadNudgesInWindow(sup.store, threadKey, { now: nowMs }), 1);

  // 2. Hit the hard 24h cap (default maxNudgesPerThreadPerDay = 6) with sent/queued nudges
  for (let i = 0; i < 5; i += 1) {
    sup.store.recordNudge(threadKey, {
      playbook: "resume",
      route: "paseo-send",
      status: "sent",
      at: new Date(nowMs - (50 + i * 10) * 60_000).toISOString()
    });
  }
  assert.equal(countThreadNudgesInWindow(sup.store, threadKey, { now: nowMs }), 6);

  // Autonomous nudge attempt #7 -> blocked by hard 24h cap and surfaces ONE deduplicated #needs-you ask
  nowMs += 20 * 60_000;
  const dCapped1 = makeDecision("Batch try 7 blocked");
  await sup.act([dCapped1], {
    mode: "auto",
    byKey,
    manager: null,
    started: nowMs,
    config: sup.config
  });
  assert.equal(deliveries.length, 1, "hard 24h cap blocks autonomous nudge #7");
  assert.match(dCapped1.reason, /24h auto-nudge cap \(6\/6\)/i);

  const capQuestions1 = sup.store.openQuestions().filter((q) => q.dedupeKey === `nudge-cap:${threadKey}`);
  assert.equal(capQuestions1.length, 1, "surfaces exactly one nudge-cap escalation question");
  assert.match(capQuestions1[0].title, /paused auto-nudges \(6\/6 in 24h\)/i);
  assert.deepEqual(capQuestions1[0].options, ["resume", "mute 24h"]);

  // Repeat tick stays blocked and NEVER duplicates the escalation question
  nowMs += 5 * 60_000;
  const dCapped2 = makeDecision("Batch try 8 still blocked");
  await sup.act([dCapped2], {
    mode: "auto",
    byKey,
    manager: null,
    started: nowMs,
    config: sup.config
  });
  assert.equal(deliveries.length, 1, "repeat tick remains blocked by 24h cap");
  const capQuestions2 = sup.store.openQuestions().filter((q) => q.dedupeKey === `nudge-cap:${threadKey}`);
  assert.equal(capQuestions2.length, 1, "nudge-cap question stays deduplicated");

  // 3. Explicit owner answer is NEVER blocked even while autonomous nudges are capped
  const ownerAsk = sup.store.upsertQuestion({
    dedupeKey: `agent-ask:${threadKey}:confirm`,
    kind: "agent-ask",
    threadKey,
    title: "Loss review Batch A: proceed with batch 2?",
    body: "Ready for your go-ahead",
    options: ["Yes", "No"]
  });
  sup.lastThreads.set(threadKey, thread);
  const ownerReply = await sup.answerQuestion(ownerAsk.id, "Yes");
  assert.ok(ownerReply, "owner answer succeeds even when auto-nudge cap is hit");
  assert.equal(deliveries.length, 2, "explicit owner answer still delivers immediately");
  assert.equal(deliveries[1].playbook, "owner-answer");

  // 4. Owner clicking "resume" on the nudge-cap question resets the 24h cap window
  nowMs += 1_000;
  sup.applyOverride(capQuestions2[0], "resume");
  assert.equal(countThreadNudgesInWindow(sup.store, threadKey, { now: nowMs + 1_000 }), 0);

  nowMs += 20 * 60_000;
  const dAfterResume = makeDecision("Batch after owner resume");
  await sup.act([dAfterResume], {
    mode: "auto",
    byKey,
    manager: null,
    started: nowMs,
    config: sup.config
  });
  assert.equal(deliveries.length, 3, "autonomous nudging resumes after owner clicks resume");

  // 5. Owner clicking "mute 24h" mutes the thread for 24h
  sup.applyOverride(capQuestions2[0], "mute 24h");
  assert.ok(sup.store.mutedUntil(threadKey), "mute 24h mutes the thread");
});
