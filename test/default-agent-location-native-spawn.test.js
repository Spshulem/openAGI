import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  AGENT_LOCATIONS,
  DEFAULT_PASEO_MODELS,
  applyPreferencePatch,
  defaultPreferences,
  normalizePreferences
} from "../src/fleet/preferences.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { startNativeCodingSession, startPaseoSession, startSession } from "../src/fleet/coordinator.js";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { DirectRunnerManager } from "../src/coding/direct-runner/index.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { createHostedInterface } from "../src/hosted-interface.js";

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

function makeMockPaseoFactory({
  serverId = "srv_mac",
  cwd = "/tmp/mock-repo",
  createdCalls = []
} = {}) {
  let seq = 0;
  return () => {
    const hostApi = {
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        create: async (opts) => {
          seq += 1;
          createdCalls.push({ serverId, ...opts });
          const id = `ag_paseo_${seq}`;
          const rec = {
            id,
            status: "running",
            cwd: opts.cwd ?? cwd,
            title: opts.title ?? "Paseo Session",
            provider: String(opts.config?.provider ?? "claude").split("/")[0],
            model: opts.config?.model ?? "claude-opus-5-5",
            updatedAt: new Date().toISOString()
          };
          return { id, current: () => rec };
        },
        ref: (id) => ({
          id,
          refresh: async () => ({ agent: { id, status: "running", cwd }, project: null }),
          current: () => ({ id, status: "running", cwd }),
          send: async () => ({ ok: true })
        })
      },
      providers: {
        waitForReady: async () => ({
          entries: [
            {
              provider: "claude",
              status: "ready",
              models: [{ id: "claude-opus-5-5", isDefault: true, thinkingOptions: [{ id: "high" }, { id: "medium" }] }],
              modes: [{ id: "bypassPermissions" }]
            },
            {
              provider: "codex",
              status: "ready",
              models: [{ id: "gpt-6.2-sol", isDefault: true, thinkingOptions: [{ id: "high" }, { id: "medium" }] }],
              modes: [{ id: "full-access" }]
            },
            {
              provider: "antigravity",
              status: "ready",
              models: [{ id: "gemini-4-carbon-high", isDefault: true, thinkingOptions: [{ id: "high" }, { id: "medium" }] }],
              modes: [{ id: "full-access" }]
            }
          ]
        })
      }
    };
    return {
      ...hostApi,
      connect: async () => {},
      disconnect: async () => {},
      close: async () => {},
      hosts: {
        list: async () => ({
          self: { serverId, label: "Mock Mac" },
          hosts: []
        }),
        client: async (sid) => {
          if (sid === serverId) return hostApi;
          throw new Error(`Unknown mock Paseo host: ${sid}`);
        }
      }
    };
  };
}

function makeNativeCodingHarness({
  paseoEnabled = false,
  paseoCwd = null,
  localNodeId = "node_local_1"
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pr580-"));
  const repoDir = path.join(dir, "repos", "openAGI");
  const nonGitDir = path.join(dir, "notes-workspace");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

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

  const paseoCreated = [];
  const paseoFactory = makeMockPaseoFactory({
    serverId: "srv_mac",
    cwd: paseoCwd ?? repoDir,
    createdCalls: paseoCreated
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
      paseo: {
        enabled: paseoEnabled,
        url: "ws://127.0.0.1:6767/ws"
      },
      paths: {
        defaultCwd: repoDir
      }
    },
    deps: {
      paseoFactory,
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
    nonGitDir,
    localNodeId,
    codingStore,
    directRunner,
    writeRouter,
    chatQueue,
    turnsLog,
    paseoCreated,
    supervisor,
    async cleanup() {
      await chatQueue.close();
      await directRunner.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return predicate();
}

test("preferences.js defaults to defaultAgentLocation='openagi', validates/patches defaultAgentLocation & defaultAgentHost, and POST /fleet/api/preferences + fleet_preferences update them", async (t) => {
  assert.deepEqual(AGENT_LOCATIONS, ["openagi", "paseo"]);
  assert.equal(Object.isFrozen(AGENT_LOCATIONS), true);

  const defs = defaultPreferences({});
  assert.equal(defs.defaultAgentLocation, "openagi");
  assert.equal(defs.defaultAgentHost, null);

  const envOverride = defaultPreferences({ OPENAGI_DEFAULT_AGENT_LOCATION: "paseo" });
  assert.equal(envOverride.defaultAgentLocation, "paseo");
  assert.equal(defaultPreferences({ OPENAGI_DEFAULT_AGENT_LOCATION: "bogus" }).defaultAgentLocation, "openagi");

  const norm1 = normalizePreferences({ defaultAgentLocation: "PASEO", defaultAgentHost: "  node_mac_studio  " });
  assert.equal(norm1.defaultAgentLocation, "paseo");
  assert.equal(norm1.defaultAgentHost, "node_mac_studio");

  const norm2 = normalizePreferences({ defaultAgentLocation: "invalid_runtime", defaultAgentHost: "   " });
  assert.equal(norm2.defaultAgentLocation, "openagi");
  assert.equal(norm2.defaultAgentHost, null);

  const patched1 = applyPreferencePatch(defs, { defaultAgentLocation: "paseo", defaultAgentHost: "mac-mini" });
  assert.equal(patched1.defaultAgentLocation, "paseo");
  assert.equal(patched1.defaultAgentHost, "mac-mini");

  const patched2 = applyPreferencePatch(patched1, { defaultAgentLocation: "openagi", defaultAgentHost: null });
  assert.equal(patched2.defaultAgentLocation, "openagi");
  assert.equal(patched2.defaultAgentHost, null);

  const patchedChoice = applyPreferencePatch(patched2, { choice: "agentLocation:paseo" });
  assert.equal(patchedChoice.defaultAgentLocation, "paseo");

  // Route POST /fleet/api/preferences + fleet_preferences tool
  const h = makeNativeCodingHarness();
  t.after(() => h.cleanup());

  const route = createFleetRoute({ supervisor: h.supervisor, dataDir: h.dir });
  const callRoute = async (method, urlPath, body) => route(
    method,
    urlPath,
    new URL(`http://127.0.0.1${urlPath}`),
    async () => body,
    { actor: "owner", actorVia: "mac-app" }
  );

  // Reject invalid defaultAgentLocation
  const badRes = await callRoute("POST", "/fleet/api/preferences", { defaultAgentLocation: "invalid" });
  assert.equal(badRes.status, 400);

  // Switch to paseo + host via HTTP route
  const toPaseo = await callRoute("POST", "/fleet/api/preferences", {
    defaultAgentLocation: "paseo",
    defaultAgentHost: "srv_mac"
  });
  assert.equal(toPaseo.status, 200);
  assert.equal(toPaseo.body.preferences.defaultAgentLocation, "paseo");
  assert.equal(toPaseo.body.preferences.defaultAgentHost, "srv_mac");

  // Switch back to openagi + clear host via fleet_preferences tool
  const registry = new ToolRegistry();
  registerFleetTools(registry, h.supervisor);
  const prefTool = registry.get("fleet_preferences");
  assert.ok(prefTool);
  assert.deepEqual(prefTool.parameters.properties.defaultAgentLocation.enum, ["openagi", "paseo"]);
  assert.ok(prefTool.parameters.properties.defaultAgentHost);

  const prepared = prefTool.prepareApprovalArgs({
    defaultAgentLocation: "openagi",
    defaultAgentHost: null
  });
  assert.equal(prepared.patch.defaultAgentLocation, "openagi");
  assert.equal(prepared.patch.defaultAgentHost, null);

  const toolRes = await prefTool.handler(prepared, { __confirmed: true, ownerPrincipal: { kind: "owner", via: "mac-app" } });
  assert.equal(toolRes.status, "updated");
  assert.equal(toolRes.preferences.defaultAgentLocation, "openagi");
  assert.equal(toolRes.preferences.defaultAgentHost, null);
});

test("startSession / fleet_start_session / fleet_dispatch_goal / POST /fleet/api/sessions/start spawn native coding:* chats across claude, codex, and antigravity", async (t) => {
  const h = makeNativeCodingHarness({ paseoEnabled: true });
  t.after(() => h.cleanup());

  // Pre-seed a BuildBetter project in CodingStore to test project alias matching ('bbapp' -> 'BuildBetter')
  const bbDir = path.join(h.dir, "repos", "buildbetter-app");
  fs.mkdirSync(bbDir, { recursive: true });
  const bbProj = h.codingStore.upsertProject({
    name: "BuildBetter",
    repoSlug: "BuildBetter/bbapp",
    rootPath: bbDir,
    hostNodeId: h.localNodeId,
    aliases: ["bbapp"]
  });
  const bbWs = h.codingStore.upsertWorkspace({
    projectId: bbProj.projectId,
    hostNodeId: h.localNodeId,
    cwd: bbDir,
    displayName: "BuildBetter"
  });

  // 1. Spawn default Claude native coding session via startSession using alias 'bbapp'
  h.supervisor.config.paseo.localServerId = "srv_mac";
  const claudeRes = await startSession(h.supervisor, {
    provider: "claude",
    serverId: "srv_mac",
    workspace: "bbapp",
    title: "Refactor auth tokens",
    prompt: "Audit token refresh flow in BuildBetter",
    forceNew: true
  });
  assert.equal(claudeRes.ok, true);
  assert.equal(claudeRes.created, true);
  assert.equal(claudeRes.sent, true);
  assert.equal(claudeRes.runtime, "openagi");
  assert.equal(claudeRes.location, "openagi");
  assert.ok(claudeRes.threadKey.startsWith("coding:"));
  assert.equal(claudeRes.key, claudeRes.threadKey);
  assert.equal(claudeRes.provider, "claude");
  assert.equal(claudeRes.model, DEFAULT_PASEO_MODELS.claude);
  assert.equal(claudeRes.cwd, bbDir);
  assert.equal(claudeRes.hostNodeId, h.localNodeId);
  assert.equal(h.paseoCreated.length, 0, "must NOT spawn on Paseo when defaultAgentLocation is openagi");
  assert.equal(h.directRunner.isNodeAllowed(h.localNodeId), true, "local node auto-enabled on DirectRunnerManager");

  // Reused existing project & workspace (no junk duplicates created)
  const storedClaudeChat = h.codingStore.getChat(claudeRes.chatId);
  assert.equal(storedClaudeChat.executionState, "direct_owned");
  assert.equal(storedClaudeChat.projectId, bbProj.projectId);
  assert.equal(storedClaudeChat.workspaceId, bbWs.workspaceId);
  assert.equal(storedClaudeChat.executionBinding.kind, "direct_runner");
  assert.equal(storedClaudeChat.executionBinding.runner, "direct");
  assert.equal(storedClaudeChat.executionBinding.provider, "claude");
  assert.equal(storedClaudeChat.executionBinding.model, DEFAULT_PASEO_MODELS.claude);
  assert.equal(storedClaudeChat.executionBinding.mode, "accept-edits");

  // Wait for CodingChatQueue drain -> Claude stub driver
  assert.equal(await waitFor(() => h.turnsLog.some((x) => x.chatId === claudeRes.chatId && x.provider === "claude")), true);

  // 2. Duplicate-session reuse check (without forceNew) reuses the existing native coding:* chat!
  const reusedRes = await startSession(h.supervisor, {
    workspace: "bbapp",
    title: "Refactor auth tokens",
    prompt: "Also verify refresh token expiry edge cases"
  });
  assert.equal(reusedRes.ok, true);
  assert.equal(reusedRes.created, false);
  assert.equal(reusedRes.reused, true);
  assert.equal(reusedRes.threadKey, claudeRes.threadKey);
  assert.equal(reusedRes.runtime, "openagi");

  // 3. Spawn Codex native session in a non-git directory via POST /fleet/api/sessions/start
  const route = createFleetRoute({ supervisor: h.supervisor, dataDir: h.dir });
  const startHttp = await route(
    "POST",
    "/fleet/api/sessions/start",
    new URL("http://127.0.0.1/fleet/api/sessions/start"),
    async () => ({
      cwd: h.nonGitDir,
      title: "Codex non-git scratchpad",
      provider: "codex",
      effort: "xhigh",
      prompt: "Write a quick benchmark script in this non-git folder",
      forceNew: true
    }),
    { actor: "owner", actorVia: "mac-app" }
  );
  assert.equal(startHttp.status, 200);
  const codexSession = startHttp.body.session;
  assert.equal(codexSession.runtime, "openagi");
  assert.equal(codexSession.location, "openagi");
  assert.equal(codexSession.provider, "codex");
  assert.equal(codexSession.model, DEFAULT_PASEO_MODELS.codex);
  assert.equal(codexSession.effort, "xhigh");
  assert.equal(codexSession.cwd, h.nonGitDir);
  assert.ok(codexSession.threadKey.startsWith("coding:"));
  assert.equal(await waitFor(() => h.turnsLog.some((x) => x.chatId === codexSession.chatId && x.provider === "codex")), true);

  // 4. Spawn Antigravity native session via fleet_start_session tool
  const registry = new ToolRegistry();
  registerFleetTools(registry, h.supervisor);
  const startTool = registry.get("fleet_start_session");
  assert.ok(startTool);
  assert.deepEqual(startTool.parameters.properties.location.enum, ["openagi", "paseo", "auto"]);
  assert.ok(startTool.parameters.properties.hostNodeId);

  const startPrepared = await startTool.prepareApprovalArgs({
    cwd: h.repoDir,
    provider: "antigravity",
    title: "Gemini visual audit",
    prompt: "Check layout spacing in openAGI dashboard",
    forceNew: true
  });
  const agySession = await startTool.handler(startPrepared, { __confirmed: true });
  assert.equal(agySession.runtime, "openagi");
  assert.equal(agySession.provider, "antigravity");
  assert.equal(agySession.model, DEFAULT_PASEO_MODELS.antigravity);
  assert.ok(agySession.threadKey.startsWith("coding:"));
  assert.equal(await waitFor(() => h.turnsLog.some((x) => x.chatId === agySession.chatId && x.provider === "antigravity")), true);

  // 5. Spawn native OpenAGI session via fleet_dispatch_goal tool
  const dispatchTool = registry.get("fleet_dispatch_goal");
  assert.ok(dispatchTool);
  assert.deepEqual(dispatchTool.parameters.properties.location.enum, ["openagi", "paseo", "auto"]);

  const dispatchPrepared = await dispatchTool.prepareApprovalArgs({
    project: "BuildBetter",
    goal: "Implement automated billing invoice PDF export pipeline",
    mode: "force_new",
    provider: "codex"
  });
  assert.equal(dispatchPrepared.pinnedAction, "start_new");
  assert.match(dispatchPrepared.summaryLabel, /OpenAGI session/);

  const dispatchRes = await dispatchTool.handler(dispatchPrepared, { __confirmed: true });
  assert.equal(dispatchRes.ok, true);
  assert.equal(dispatchRes.createdSession.runtime, "openagi");
  assert.equal(dispatchRes.createdSession.location, "openagi");
  assert.equal(dispatchRes.createdSession.provider, "codex");
  assert.ok(dispatchRes.createdSession.threadKey.startsWith("coding:"));
  assert.equal(h.paseoCreated.length, 0, "all native spawns stayed on OpenAGI native");
});

test("switching defaultAgentLocation to 'paseo' and explicit location overrides route accurately", async (t) => {
  const h = makeNativeCodingHarness({ paseoEnabled: true });
  t.after(() => h.cleanup());

  // Seed a known Paseo thread in repoDir so Paseo workspace lookup resolves srv_mac + repoDir
  h.supervisor.recordDiscoveredThread({
    key: "paseo:srv_mac.seed_1",
    kind: "paseo",
    id: "seed_1",
    title: "Seed Paseo Chat",
    workspace: "openAGI",
    cwd: h.repoDir,
    agentStatus: "idle",
    meta: { serverId: "srv_mac", paseoCwd: h.repoDir }
  });

  // 1. With defaultAgentLocation === "openagi", explicit location: "paseo" overrides to Paseo!
  const explicitPaseo = await startSession(h.supervisor, {
    cwd: h.repoDir,
    serverId: "srv_mac",
    location: "paseo",
    title: "Explicit Paseo Task",
    prompt: "Run checks on Paseo host",
    forceNew: true
  });
  assert.equal(explicitPaseo.runtime, "paseo");
  assert.equal(explicitPaseo.location, "paseo");
  assert.ok(explicitPaseo.key.startsWith("paseo:srv_mac."));
  assert.equal(h.paseoCreated.length, 1);

  // 2. Switch preference to defaultAgentLocation: "paseo" -> default spawns route to Paseo
  await h.supervisor.updatePreferences({ defaultAgentLocation: "paseo" }, { by: "owner" });
  const prefPaseo = await h.supervisor.startPaseoSession({
    cwd: h.repoDir,
    serverId: "srv_mac",
    title: "Default Paseo Task",
    prompt: "Handle PR triage via Paseo",
    forceNew: true
  });
  assert.equal(prefPaseo.runtime, "paseo");
  assert.equal(prefPaseo.location, "paseo");
  assert.ok(prefPaseo.key.startsWith("paseo:srv_mac."));
  assert.equal(h.paseoCreated.length, 2);

  // 3. While defaultAgentLocation === "paseo", explicit location: "openagi" overrides to OpenAGI native!
  const explicitOpenAgi = await startSession(h.supervisor, {
    cwd: h.repoDir,
    location: "openagi",
    provider: "claude",
    title: "Explicit Native Override",
    prompt: "Execute locally via OpenAGI native runner",
    forceNew: true
  });
  assert.equal(explicitOpenAgi.runtime, "openagi");
  assert.equal(explicitOpenAgi.location, "openagi");
  assert.ok(explicitOpenAgi.threadKey.startsWith("coding:"));
  assert.equal(h.paseoCreated.length, 2, "explicit location:'openagi' must not call Paseo");
  assert.equal(await waitFor(() => h.turnsLog.some((x) => x.chatId === explicitOpenAgi.chatId)), true);
});

test("standalone FleetSupervisor without codingStore falls back cleanly to Paseo, while explicit location:'openagi' errors clearly", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pr580-standalone-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const paseoCreated = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws" } },
    deps: {
      paseoFactory: makeMockPaseoFactory({
        serverId: "srv_only",
        cwd: "/Users/dev/Dev/openAGI",
        createdCalls: paseoCreated
      })
    }
  });
  // Default preference is "openagi", yet no codingStore/codingChatQueue exist on standalone supervisor
  assert.equal(sup.store.preferences().defaultAgentLocation, "openagi");

  const fallback = await startPaseoSession(sup, {
    cwd: "/Users/dev/Dev/openAGI",
    serverId: "srv_only",
    title: "Standalone fallback",
    prompt: "Confirm standalone tests stay green on Paseo",
    forceNew: true
  });
  assert.equal(fallback.runtime, "paseo");
  assert.ok(fallback.key.startsWith("paseo:srv_only."));
  assert.equal(paseoCreated.length, 1);

  // Explicit location: "openagi" fails with a clear error when native runner is unavailable
  await assert.rejects(
    () => startSession(sup, {
      cwd: "/Users/dev/Dev/openAGI",
      location: "openagi",
      prompt: "Force native without coding runner"
    }),
    /OpenAGI native coding runner is not available/i
  );

  // Direct startNativeCodingSession also fails clearly
  await assert.rejects(
    () => startNativeCodingSession(sup, {
      cwd: "/Users/dev/Dev/openAGI",
      prompt: "Force native directly"
    }),
    /OpenAGI native coding runner is not available/i
  );
});

test("hosted-interface wires getCodingStore({create:true}), getCodingDirectRunner({create:true}), getCodingChatQueue, and getLocalNodeId onto runtime & fleetSupervisor.deps", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pr580-hosted-"));
  const workCwd = path.join(dir, "fresh-project");
  fs.mkdirSync(workCwd, { recursive: true });

  const turnsLog = [];
  const events = new EventEmitter();
  const runtime = {
    events,
    fleetSupervisor: null
  };
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime,
    config: { paseo: { enabled: false }, paths: { defaultCwd: workCwd } }
  });
  runtime.fleetSupervisor = sup;

  const hosted = createHostedInterface(runtime, {
    dataDir: dir,
    port: 0,
    codingDirectOptions: {
      claudeDriver: makeStubDriver("claude", turnsLog),
      codexDriver: makeStubDriver("codex", turnsLog),
      antigravityDriver: makeStubDriver("antigravity", turnsLog)
    }
  });
  t.after(async () => {
    await hosted.close?.().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Before any spawn, passive getCodingStore() remains null on a brand-new dataDir
  assert.equal(runtime.getCodingStore(), null);
  assert.equal(typeof runtime.getLocalNodeId, "function");
  assert.equal(typeof sup.deps.getCodingStore, "function");
  assert.equal(typeof sup.deps.getCodingDirectRunner, "function");
  assert.equal(typeof sup.deps.getCodingChatQueue, "function");

  // Spawning a native session automatically initializes CodingStore, enables local node, and drains the prompt!
  const started = await sup.startSession({
    cwd: workCwd,
    provider: "claude",
    title: "Fresh hosted native chat",
    prompt: "Verify fresh hosted runtime native launch"
  });
  assert.equal(started.ok, true);
  assert.equal(started.runtime, "openagi");
  assert.equal(started.hostNodeId, runtime.getLocalNodeId());
  assert.ok(started.threadKey.startsWith("coding:"));
  assert.equal(await waitFor(() => turnsLog.some((x) => x.chatId === started.chatId && x.provider === "claude")), true);
});
