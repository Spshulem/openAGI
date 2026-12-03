import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveEffectiveSessionEffort,
  resolvePaseoAgentConfig,
  startPaseoSession
} from "../src/fleet/coordinator.js";
import { enforceCreatedPaseoSessionSettings } from "../src/fleet/paseo-settings.js";
import { resolveModelThinkingOptionId } from "../src/fleet/paseo-delivery.js";
import { applyPreferencePatch, defaultPreferences, normalizePreferences } from "../src/fleet/preferences.js";
import { dispatchManagerGoal, isBareHomeOrTempDir } from "../src/fleet/themes.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { ownerPrincipal } from "../src/owner-authority.js";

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

test("Codex PR #443 fixes: archived Active Work recall stays excluded, missing readback is unverified, fleet_dispatch_goal propagates blocked_waiting_session, and failover maps effort aliases", async () => {
  // 1. Archived thread (archived: true with agentStatus: 'idle') must NOT be recalled via Active Work.
  const archivedThread = {
    key: "paseo:srv_1.ag_arch",
    kind: "paseo",
    title: "Strictly Metrics TLS cert #410",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    archived: true,
    prRefs: ["org/strictly#410"],
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly" }
  };
  const liveThread = {
    key: "paseo:srv_1.ag_live",
    kind: "paseo",
    title: "Strictly Metrics web",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    archived: false,
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly" }
  };
  const supArch = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[archivedThread.key, archivedThread], [liveThread.key, liveThread]]),
    knownThreads: new Map([[archivedThread.key, archivedThread], [liveThread.key, liveThread]]),
    activeWork: {
      state: {
        items: [{
          id: "aw_arch",
          state: "active",
          project: "strictly",
          goal: "Fix Strictly Metrics TLS cert #410",
          prRef: "org/strictly#410",
          owner: { threadKey: archivedThread.key, label: "Strictly Metrics TLS cert #410" }
        }]
      }
    },
    getState: () => ({
      snapshot: { threads: [archivedThread, liveThread] },
      questions: [],
      preferences: defaultPreferences()
    })
  };
  const previewArch = await dispatchManagerGoal(supArch, {
    project: "strictly",
    goal: "Continue fixing PR #410 TLS cert warning",
    mode: "preview"
  });
  assert.notEqual(previewArch.matchedSession?.key, archivedThread.key, "archived Active Work owner is excluded from routing");

  // 2. Missing readback for requested modeId must NOT report verified: true and attempts setMode.
  let setModeCalledWith = null;
  const partialApi = {
    agents: {
      ref: () => ({
        current: () => ({ id: "ag_1", thinkingOptionId: "high", effectiveThinkingOptionId: "high" }),
        refresh: async () => ({ agent: { id: "ag_1", thinkingOptionId: "high", effectiveThinkingOptionId: "high" } }),
        setMode: async (m) => { setModeCalledWith = m; }
      })
    }
  };
  const verifyRes = await enforceCreatedPaseoSessionSettings(
    partialApi,
    { id: "ag_1", current: () => ({ id: "ag_1", thinkingOptionId: "high" }) },
    "ag_1",
    { thinkingOptionId: "high", modeId: "bypassPermissions" },
    { permissionMode: "bypass" }
  );
  assert.equal(setModeCalledWith, "bypassPermissions", "setMode is attempted even when initial snapshot omitted modeId");
  assert.equal(verifyRes.verified, false, "unconfirmed modeId readback must not report verified: true");
  assert.ok(verifyRes.mismatch?.some((m) => /readback unconfirmed/i.test(m)));

  // 3. fleet_dispatch_goal tool wrapper propagates blocked_waiting_session without calling mode: 'force_new'.
  const waitingThread = {
    key: "paseo:srv_1.ag_wait_tool",
    kind: "paseo",
    title: "Fix Strictly Metrics TLS cert #410",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "waiting",
    state: "needs-human",
    prRefs: ["org/strictly#410"],
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly", pendingPermission: true }
  };
  let spawnCalls = 0;
  const supTool = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[waitingThread.key, waitingThread]]),
    knownThreads: new Map([[waitingThread.key, waitingThread]]),
    activeWork: { state: { items: [] } },
    startPaseoSession: async () => { spawnCalls += 1; return { key: "paseo:srv_1.clone" }; },
    getState: () => ({
      snapshot: { threads: [waitingThread] },
      questions: [],
      preferences: defaultPreferences()
    }),
    dispatchGoal: (opts) => dispatchManagerGoal(supTool, opts)
  };
  const registry = new ToolRegistry();
  registerFleetTools(registry, supTool);
  const toolRes = await registry.invoke(
    "fleet_dispatch_goal",
    { project: "strictly", goal: "Continue fixing PR #410 TLS cert warning" },
    {
      sessionId: "local:user:main",
      __owner: ownerPrincipal("owner"),
      __turn: { isSupervisorThread: true, supervisorAutoApprove: true, intent: "continue fixing PR #410 in strictly" }
    }
  );
  assert.equal(toolRes.ok, true);
  assert.equal(toolRes.result?.status, "blocked_waiting_session", "fleet_dispatch_goal propagates blocked_waiting_session");
  assert.equal(toolRes.result?.matchedSession?.key, waitingThread.key);
  assert.equal(spawnCalls, 0, "waiting owner is never cloned through fleet_dispatch_goal");

  // 4. Failover/recovery maps inherited effort aliases to the replacement model's supported thinkingOptions.
  const codexModel = {
    id: "gpt-6.2-sol",
    thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }]
  };
  assert.equal(resolveModelThinkingOptionId(codexModel, "max"), "xhigh", "Claude 'max' maps to Codex 'xhigh'");
  assert.equal(resolveModelThinkingOptionId(codexModel, "medium"), "high", "downgraded 'medium' upgrades to 'high'");
  assert.equal(
    resolveModelThinkingOptionId({ id: "opus", thinkingOptions: [{ id: "low" }, { id: "high" }, { id: "max" }] }, "xhigh"),
    "max",
    "Codex 'xhigh' maps to Claude 'max'"
  );

  // 5. Bare-directory guard fires in preview mode too (blocking fleet_dispatch_goal from pinning /home/dev as explicit cwd).
  const bareOnlyThread = {
    key: "paseo:srv_1.ag_bare_prev",
    kind: "paseo",
    title: "Unrelated chat",
    workspace: "strictly",
    cwd: "/home/dev",
    agentStatus: "idle",
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev" }
  };
  let bareSpawnCalls = 0;
  const supBareTool = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[bareOnlyThread.key, bareOnlyThread]]),
    knownThreads: new Map([[bareOnlyThread.key, bareOnlyThread]]),
    activeWork: { state: { items: [] } },
    startPaseoSession: async () => { bareSpawnCalls += 1; return { key: "paseo:srv_1.bad" }; },
    getState: () => ({ snapshot: { threads: [bareOnlyThread] }, questions: [], preferences: defaultPreferences() }),
    dispatchGoal: (opts) => dispatchManagerGoal(supBareTool, opts)
  };
  const bareReg = new ToolRegistry();
  registerFleetTools(bareReg, supBareTool);
  const bareToolRes = await bareReg.invoke(
    "fleet_dispatch_goal",
    { project: "strictly", goal: "Build brand new billing dashboard" },
    {
      sessionId: "local:user:main",
      __owner: ownerPrincipal("owner"),
      __turn: { isSupervisorThread: true, supervisorAutoApprove: true, intent: "build billing dashboard in strictly" }
    }
  );
  assert.equal(bareToolRes.ok, false, "fleet_dispatch_goal refuses bare /home/dev during preview before pinning cwd");
  assert.match(String(bareToolRes.error ?? ""), /Refusing to start a new "strictly" session in bare directory/);
  assert.equal(bareSpawnCalls, 0);

  // 6. Active Work recall respects explicit theme filter (never pulls Frontend owner when theme='Backend').
  const frontendThread = {
    key: "paseo:srv_1.ag_fe",
    kind: "paseo",
    title: "Frontend billing dashboard UI",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly", theme: "Frontend" }
  };
  const backendThread = {
    key: "paseo:srv_1.ag_be",
    kind: "paseo",
    title: "Backend API services",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly", theme: "Backend" }
  };
  const supTheme = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[frontendThread.key, frontendThread], [backendThread.key, backendThread]]),
    knownThreads: new Map([[frontendThread.key, frontendThread], [backendThread.key, backendThread]]),
    activeWork: {
      state: {
        items: [{
          id: "aw_fe",
          state: "active",
          project: "strictly",
          theme: "Frontend",
          goal: "Build billing dashboard UI",
          owner: { threadKey: frontendThread.key, label: "Frontend billing dashboard UI" }
        }]
      }
    },
    getState: () => ({ snapshot: { threads: [frontendThread, backendThread] }, questions: [], preferences: defaultPreferences() })
  };
  const themePreview = await dispatchManagerGoal(supTheme, {
    project: "strictly",
    theme: "Backend",
    goal: "Build billing dashboard UI",
    mode: "preview"
  });
  assert.notEqual(themePreview.matchedSession?.key, frontendThread.key, "explicit theme='Backend' excludes Frontend Active Work owner");

  // 7. Negated owner rules ("Never use maximum reasoning effort") do NOT trigger positive effort overrides.
  assert.equal(
    resolveEffectiveSessionEffort({
      prompt: "Fix typo in button label",
      preferences: { defaultEffort: "low" },
      ownerRules: [{ content: "Never use maximum reasoning effort for coding sessions." }]
    }),
    "low",
    "negated rule must not select prohibited effort level"
  );
  assert.equal(
    resolveEffectiveSessionEffort({
      prompt: "Fix typo in button label",
      preferences: { defaultEffort: "low" },
      ownerRules: [{ content: "Never use medium effort; always use high effort for coding sessions." }]
    }),
    "high",
    "affirmative clause after negated clause still applies cleanly"
  );

  // 8. Explicit restrictive modeId override ("default") must NOT fall back to defaultPermissionMode="bypass" when control IDs use "ask"/"bypassPermissions".
  let permMutated = false;
  const restrictedSnap = {
    id: "ag_restricted",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    modeId: "default",
    controls: [{
      key: "permissionMode",
      label: "Permissions",
      type: "select",
      choices: [
        { value: "ask", label: "Ask" },
        { value: "bypassPermissions", label: "Bypass" }
      ]
    }],
    options: { permissionMode: "ask" }
  };
  const restrictedApi = {
    agents: {
      ref: () => ({
        current: () => restrictedSnap,
        refresh: async () => ({ agent: restrictedSnap }),
        setOptions: async () => { permMutated = true; },
        setMode: async () => { permMutated = true; }
      })
    }
  };
  const restrictedRes = await enforceCreatedPaseoSessionSettings(
    restrictedApi,
    { id: "ag_restricted", current: () => restrictedSnap },
    "ag_restricted",
    { thinkingOptionId: "high", modeId: "default" },
    { permissionMode: "bypass", explicitModeId: "default" }
  );
  assert.equal(permMutated, false, "explicit modeId='default' preserves existing 'ask' control without escalating to bypass");
  assert.equal(restrictedRes.verified, true);
  assert.equal(restrictedRes.effectivePermissions, "ask");

  // 9. Without an atomic applyConfig API, missing setThinkingOption must NOT block supported setOptions permission repair.
  let partialState = {
    id: "ag_split_mut",
    thinkingOptionId: "medium",
    effectiveThinkingOptionId: "medium",
    modeId: "bypassPermissions",
    controls: [{
      key: "permissionMode",
      label: "Permissions",
      type: "select",
      choices: [{ value: "ask", label: "Ask" }, { value: "bypassPermissions", label: "Bypass" }]
    }],
    options: { permissionMode: "bypassPermissions" }
  };
  let setOptionsCalls = 0;
  const splitApi = {
    agents: {
      ref: () => ({
        current: () => partialState,
        refresh: async () => ({ agent: partialState }),
        setOptions: async (opts) => {
          setOptionsCalls += 1;
          partialState = { ...partialState, options: { ...partialState.options, ...opts } };
        }
      })
    }
  };
  const splitRes = await enforceCreatedPaseoSessionSettings(
    splitApi,
    { id: "ag_split_mut", current: () => partialState },
    "ag_split_mut",
    { thinkingOptionId: "high", modeId: "default" },
    { permissionMode: "bypass", explicitModeId: "default" }
  );
  assert.equal(setOptionsCalls, 1, "supported permission repair runs independently even when effort mutator is absent");
  assert.equal(splitRes.effectivePermissions, "ask");
  assert.equal(splitRes.verified, false, "unrepaired effort keeps verified=false with error recorded");
  assert.ok(Array.isArray(splitRes.errors) && splitRes.errors.length >= 1);

  // 10. Writer-locked Codex Active Work owner must NOT be recalled into preview/reuse even when PR matches.
  const lockedCodexOwner = {
    key: "codex:locked-pr-410",
    kind: "codex",
    title: "Strictly Metrics TLS cert #410",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    writerLocked: true,
    prRefs: ["org/strictly#410"],
    meta: { host: "local" }
  };
  const liveUnrelated = {
    key: "paseo:srv_1.ag_other",
    kind: "paseo",
    title: "Billing page copy tweaks",
    workspace: "strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev/strictly" }
  };
  const supLockedAw = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[lockedCodexOwner.key, lockedCodexOwner], [liveUnrelated.key, liveUnrelated]]),
    knownThreads: new Map([[lockedCodexOwner.key, lockedCodexOwner], [liveUnrelated.key, liveUnrelated]]),
    activeWork: {
      state: {
        items: [{
          id: "aw_locked_410",
          state: "active",
          project: "strictly",
          goal: "Fix Strictly Metrics TLS cert #410",
          prRef: "org/strictly#410",
          owner: { threadKey: lockedCodexOwner.key, label: lockedCodexOwner.title }
        }]
      }
    },
    getState: () => ({
      snapshot: { threads: [lockedCodexOwner, liveUnrelated] },
      questions: [],
      preferences: defaultPreferences()
    })
  };
  const lockedPreview = await dispatchManagerGoal(supLockedAw, {
    project: "strictly",
    goal: "Continue fixing PR #410 TLS cert warning",
    mode: "preview"
  });
  assert.equal(lockedPreview.status, "suggest_new", "writer-locked Codex Active Work owner must not be recalled as suggest_existing");
  assert.notEqual(lockedPreview.matchedSession?.key, lockedCodexOwner.key);

  // 11. Provider-inferred modeId ("auto" from Codex catalog when owner prefers "ask") MUST NOT weaken an "ask" permission control.
  let weakenedControl = false;
  let weakenedMode = false;
  const inferredAskSnap = {
    id: "ag_inferred_ask",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    modeId: "default",
    controls: [{
      key: "permissionMode",
      label: "Permissions",
      type: "select",
      choices: [
        { value: "ask", label: "Ask" },
        { value: "auto", label: "Auto" },
        { value: "full-access", label: "Full access" }
      ]
    }],
    options: { permissionMode: "ask" }
  };
  const inferredAskApi = {
    agents: {
      ref: () => ({
        current: () => inferredAskSnap,
        refresh: async () => ({ agent: inferredAskSnap }),
        setOptions: async () => { weakenedControl = true; },
        setMode: async () => { weakenedMode = true; }
      })
    }
  };
  const inferredAskRes = await enforceCreatedPaseoSessionSettings(
    inferredAskApi,
    { id: "ag_inferred_ask", current: () => inferredAskSnap },
    "ag_inferred_ask",
    { thinkingOptionId: "high", modeId: "auto" },
    { permissionMode: "ask" }
  );
  assert.equal(weakenedControl, false, "inferred modeId='auto' must not weaken existing 'ask' permission control");
  assert.equal(weakenedMode, false, "inferred modeId='auto' must not call setMode when permission control already satisfies 'ask'");
  assert.equal(inferredAskRes.verified, true);
  assert.equal(inferredAskRes.effectivePermissions, "ask");

  // 12. Bare Paseo default (/home/dev on srv_1) + native Codex checkout (/home/dev/strictly on local)
  //     MUST NOT fall back to non-Paseo serverId="local" in dispatchManagerGoal preview.
  const barePaseo = {
    key: "paseo:srv_1.ag_bare_paseo",
    kind: "paseo",
    title: "Unrelated Paseo chat",
    workspace: "strictly",
    repo: "org/strictly",
    cwd: "/home/dev",
    agentStatus: "idle",
    meta: { serverId: "srv_1", host: "buildbot3", paseoCwd: "/home/dev" }
  };
  const nativeCodexCheckout = {
    key: "codex:native-strictly",
    kind: "codex",
    title: "Old unrelated Codex notes",
    workspace: "strictly",
    repo: "org/strictly",
    cwd: "/home/dev/strictly",
    agentStatus: "idle",
    meta: { host: "local" }
  };
  const supMixedHosts = {
    config: { paseo: { enabled: false }, decisions: { enabled: false } },
    store: { preferences: () => defaultPreferences(), recordAction: () => {} },
    lastThreads: new Map([[barePaseo.key, barePaseo], [nativeCodexCheckout.key, nativeCodexCheckout]]),
    knownThreads: new Map([[barePaseo.key, barePaseo], [nativeCodexCheckout.key, nativeCodexCheckout]]),
    activeWork: { state: { items: [] } },
    getState: () => ({
      snapshot: { threads: [barePaseo, nativeCodexCheckout] },
      questions: [],
      preferences: defaultPreferences()
    })
  };
  await assert.rejects(
    () => dispatchManagerGoal(supMixedHosts, {
      project: "strictly",
      goal: "Build brand new billing dashboard",
      mode: "preview"
    }),
    /Refusing to start a new "strictly" session in bare directory "\/home\/dev"/,
    "bare Paseo host must not borrow native Codex local serverId"
  );
});
