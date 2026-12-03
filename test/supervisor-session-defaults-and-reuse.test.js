import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveEffectiveSessionEffort,
  resolvePaseoAgentConfig,
  startPaseoSession
} from "../src/fleet/coordinator.js";
import { enforceCreatedPaseoSessionSettings } from "../src/fleet/paseo-settings.js";
import { applyPreferencePatch, defaultPreferences, normalizePreferences } from "../src/fleet/preferences.js";
import { dispatchManagerGoal, isBareHomeOrTempDir } from "../src/fleet/themes.js";

test("defaultEffort defaults to high, persists in preferences, and resolves complex prompts and owner rules cleanly", async () => {
  const base = defaultPreferences();
  assert.equal(base.defaultEffort, "high");
  const patched = applyPreferencePatch(base, { defaultEffort: "xhigh" });
  assert.equal(patched.defaultEffort, "xhigh");
  assert.equal(normalizePreferences(patched).defaultEffort, "xhigh");

  assert.equal(resolveEffectiveSessionEffort({ prompt: "Fix typo in button label" }), "high");
  assert.equal(resolveEffectiveSessionEffort({ prompt: "Investigate root cause and security audit of auth token race condition" }), "xhigh");
  assert.equal(
    resolveEffectiveSessionEffort({
      prompt: "Fix typo",
      ownerRules: [{ content: "Always use extra high effort for coding sessions." }]
    }),
    "xhigh"
  );
  assert.equal(
    resolveEffectiveSessionEffort({
      effort: "low",
      prompt: "Investigate root cause",
      preferences: { defaultEffort: "xhigh" }
    }),
    "low",
    "explicit effort argument always wins"
  );

  const mockApi = {
    providers: {
      waitForReady: async () => ({
        entries: [{
          provider: "claude",
          status: "ready",
          modes: [{ id: "default" }, { id: "bypassPermissions" }],
          models: [{
            id: "claude-opus-5-5",
            label: "Opus 5.5",
            defaultThinkingOptionId: "medium",
            thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }]
          }]
        }]
      })
    },
    agents: { list: async () => ({ entries: [] }) }
  };

  // Routine prompt never omits thinkingOptionId (avoids Paseo's medium default on claude-opus-5-5).
  const routineCfg = await resolvePaseoAgentConfig(mockApi, "/home/dev/openAGI", { prompt: "Update README link" });
  assert.equal(routineCfg.thinkingOptionId, "high");
  assert.equal(routineCfg.modeId, "bypassPermissions");

  // Complex architecture/audit prompt automatically selects xhigh when model supports it.
  const complexCfg = await resolvePaseoAgentConfig(mockApi, "/home/dev/openAGI", { prompt: "Deep dive root-cause audit of Supervisor reliability incident" });
  assert.equal(complexCfg.thinkingOptionId, "xhigh");
});

test("enforceCreatedPaseoSessionSettings repairs post-create medium effort and restrictive permission controls", async () => {
  let state = {
    id: "ag_123",
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "default",
    thinkingOptionId: "medium",
    effectiveThinkingOptionId: "medium",
    controls: [{
      key: "permissionMode",
      label: "Permissions",
      type: "select",
      choices: [
        { value: "default", label: "Always Ask" },
        { value: "bypassPermissions", label: "Bypass" }
      ]
    }],
    options: { permissionMode: "default" }
  };
  const mutations = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setThinkingOption: async (val) => {
      mutations.push(["thinking", val]);
      state = { ...state, thinkingOptionId: val, effectiveThinkingOptionId: val };
    },
    setOptions: async (opts) => {
      mutations.push(["options", opts]);
      state = { ...state, options: { ...state.options, ...opts }, modeId: opts.permissionMode ?? state.modeId };
    }
  };
  const api = {
    agents: { ref: () => ref }
  };
  const handle = { id: "ag_123", current: () => state };

  const verification = await enforceCreatedPaseoSessionSettings(
    api,
    handle,
    "ag_123",
    { thinkingOptionId: "xhigh", modeId: "bypassPermissions" },
    { permissionMode: "bypass" }
  );
  assert.equal(verification.verified, true);
  assert.equal(verification.effectiveThinkingOptionId, "xhigh");
  assert.equal(verification.effectivePermissions, "bypassPermissions");
  assert.deepEqual(mutations, [
    ["thinking", "xhigh"],
    ["options", { permissionMode: "bypassPermissions" }]
  ]);

  // Respects permissionMode="ask": never escalates to bypass when owner wants ask.
  state = { ...state, options: { permissionMode: "bypassPermissions" }, modeId: "bypassPermissions" };
  mutations.length = 0;
  const askVerify = await enforceCreatedPaseoSessionSettings(
    api,
    handle,
    "ag_123",
    { thinkingOptionId: "high", modeId: "default" },
    { permissionMode: "ask" }
  );
  assert.equal(askVerify.verified, true);
  assert.equal(askVerify.effectivePermissions, "default");
});

test("startPaseoSession runs post-create enforcement and exposes verified effort/permissions", async () => {
  let agentState = {
    id: "ag_new_1",
    status: "running",
    cwd: "/home/dev/openAGI",
    title: "Audit Supervisor",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "default",
    thinkingOptionId: "medium",
    effectiveThinkingOptionId: "medium",
    controls: [{
      key: "permissionMode",
      label: "Permissions",
      type: "select",
      choices: [{ value: "default", label: "Ask" }, { value: "bypassPermissions", label: "Bypass" }]
    }],
    options: { permissionMode: "default" },
    updatedAt: new Date().toISOString()
  };
  let createArg = null;
  const ref = {
    current: () => agentState,
    refresh: async () => ({ agent: agentState }),
    setThinkingOption: async (v) => { agentState = { ...agentState, thinkingOptionId: v, effectiveThinkingOptionId: v }; },
    setOptions: async (opts) => { agentState = { ...agentState, options: { ...agentState.options, ...opts }, modeId: opts.permissionMode ?? agentState.modeId }; }
  };
  const fakeApi = {
    providers: {
      waitForReady: async () => ({
        entries: [{
          provider: "claude",
          status: "ready",
          modes: [{ id: "default" }, { id: "bypassPermissions" }],
          models: [{
            id: "claude-opus-5-5",
            thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }]
          }]
        }]
      })
    },
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ref,
      create: async (arg) => {
        createArg = arg;
        return { id: "ag_new_1", current: () => agentState };
      }
    }
  };
  const factory = () => ({
    info: { serverId: "srv_1" },
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_1" }, hosts: [{ serverId: "srv_1", enabled: true, status: "online" }] }),
      client: async () => fakeApi
    },
    providers: fakeApi.providers,
    agents: fakeApi.agents
  });
  const sup = {
    config: { paseo: { enabled: true, url: "ws://localhost:1", timeoutMs: 5000 } },
    store: {
      preferences: () => defaultPreferences(),
      recordAction: () => {}
    },
    lastThreads: new Map(),
    knownThreads: new Map(),
    emitFleet: () => {}
  };

  const started = await startPaseoSession(sup, {
    workspace: "openAGI",
    cwd: "/home/dev/openAGI",
    serverId: "srv_1",
    title: "Audit Supervisor",
    prompt: "Run a deep dive root-cause audit of Supervisor reliability",
    factory
  });
  assert.equal(createArg.config.thinkingOptionId, "xhigh");
  assert.equal(createArg.config.modeId, "bypassPermissions");
  assert.equal(started.effort, "xhigh");
  assert.equal(started.settingsVerification?.verified, true);
  assert.equal(started.settingsVerification?.effectivePermissions, "bypassPermissions");
});

test("isBareHomeOrTempDir detects bare home/tmp directories and dispatchManagerGoal refuses cloning waiting owners or spawning in bare /home/dev", async () => {
  assert.equal(isBareHomeOrTempDir("/home/dev"), true);
  assert.equal(isBareHomeOrTempDir("/Users/shooby/"), true);
  assert.equal(isBareHomeOrTempDir("/tmp"), true);
  assert.equal(isBareHomeOrTempDir("/home/dev/openAGI"), false);
  assert.equal(isBareHomeOrTempDir("/home/dev/paseo/worktrees/buildbetter/main"), false);

  // 1. Waiting (permission-blocked) owner matching exact PR blocks duplicate clone creation.
  let startCalled = false;
  const waitingThread = {
    key: "paseo:srv_1.ag_wait",
    kind: "paseo",
    title: "Fix Strictly Metrics TLS cert #410",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "waiting",
    state: "needs-human",
    prRefs: ["org/strictly#410"],
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly", pendingPermission: true }
  };
  const supWaiting = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[waitingThread.key, waitingThread]]),
    knownThreads: new Map([[waitingThread.key, waitingThread]]),
    activeWork: { state: { items: [] } },
    trackWork: () => ({ item: { id: "aw_1" } }),
    startPaseoSession: async () => { startCalled = true; return { key: "paseo:srv_1.dup" }; },
    getState: () => ({
      snapshot: { threads: [waitingThread] },
      questions: [],
      preferences: defaultPreferences()
    })
  };

  const blockedRes = await dispatchManagerGoal(supWaiting, {
    project: "strictly",
    goal: "Continue fixing PR #410 TLS cert warning"
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.status, "blocked_waiting_session");
  assert.equal(blockedRes.matchedSession?.key, waitingThread.key);
  assert.equal(startCalled, false, "must NOT spawn a duplicate clone of a waiting owner");

  // 2. Named project whose only known cwd is bare /home/dev refuses spawning into bare home dir.
  const bareThread = {
    key: "paseo:srv_1.ag_bare",
    kind: "paseo",
    title: "Unrelated chat",
    workspace: "strictly",
    cwd: "/home/dev",
    agentStatus: "idle",
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev" }
  };
  const supBare = {
    ...supWaiting,
    lastThreads: new Map([[bareThread.key, bareThread]]),
    knownThreads: new Map([[bareThread.key, bareThread]]),
    getState: () => ({
      snapshot: { threads: [bareThread] },
      questions: [],
      preferences: defaultPreferences()
    })
  };
  await assert.rejects(
    () => dispatchManagerGoal(supBare, { project: "strictly", goal: "Build brand new billing dashboard", mode: "force_new" }),
    /Refusing to start a new "strictly" session in bare directory "\/home\/dev"/
  );
});
