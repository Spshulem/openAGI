import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { FleetSupervisor } from "../src/fleet/supervisor.js";
import {
  findReusableSession,
  startNativeCodingSession,
  startPaseoSession,
  startSession
} from "../src/fleet/coordinator.js";
import { clearProxyHealthCache } from "../src/fleet/proxy-health.js";
import { dispatchManagerGoal } from "../src/fleet/themes.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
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

function makeHarness({
  paseoEnabled = false,
  paseoFactory = null,
  localNodeId = "node_local_dedupe",
  env = null,
  fetchImpl = null
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dedupe-reuse-"));
  const bbDir = path.join(dir, "buildbetter");
  const mobileDir = path.join(dir, "mobile-app");
  fs.mkdirSync(bbDir, { recursive: true });
  fs.mkdirSync(mobileDir, { recursive: true });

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
      paseo: {
        enabled: paseoEnabled,
        url: "ws://127.0.0.1:6767/ws",
        timeoutMs: 5000
      },
      decisions: { enabled: false },
      paths: { defaultCwd: bbDir }
    },
    deps: {
      ...(paseoFactory ? { paseoFactory } : {}),
      ...(env ? { env } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      getCodingStore: () => codingStore,
      getCodingDirectRunner: () => directRunner,
      getCodingWriteRouter: () => writeRouter,
      getCodingChatQueue: () => chatQueue,
      getLocalNodeId: () => localNodeId
    }
  });

  return {
    dir,
    bbDir,
    mobileDir,
    localNodeId,
    codingStore,
    directRunner,
    writeRouter,
    chatQueue,
    turnsLog,
    supervisor,
    async cleanup() {
      await chatQueue.close();
      await directRunner.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("1. Two concurrent startNativeCodingSession / startSession calls for the same Slack discovery request only create ONE session", async (t) => {
  clearProxyHealthCache();
  // Slow proxy probe slightly so both concurrent calls overlap cleanly in flight.
  const fetchImpl = async () => {
    await new Promise((r) => setTimeout(r, 30));
    return {
      ok: true,
      json: async () => ({ data: [{ id: "claude-opus-5-5" }, { id: "gpt-6.2-sol" }] })
    };
  };
  const h = makeHarness({
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318" },
    fetchImpl
  });
  t.after(async () => {
    clearProxyHealthCache();
    await h.cleanup();
  });

  const [first, second] = await Promise.all([
    startSession(h.supervisor, {
      workspace: "BuildBetter",
      cwd: h.bbDir,
      title: "Slack discovery: staging not scraping channels / no 📝 reaction",
      prompt: "Spin up slack discovery agent: why are our channels in staging not scraping slack channels anymore and no reaction appears?"
    }),
    startNativeCodingSession(h.supervisor, {
      workspace: "BuildBetter",
      cwd: h.bbDir,
      title: "SLACK DISCOVERY / DIAGNOSIS (BuildBetter, STAGING)",
      prompt: "Diagnose why BuildBetter staging is not scraping Slack channels anymore."
    })
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.key, second.key, "both concurrent calls must resolve to the exact same session key");
  assert.equal(first.created, true, "first launch creates the session");
  assert.equal(second.created, false, "second concurrent launch must NOT create a duplicate");
  assert.equal(second.reused, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.status, "reused_existing");
  assert.match(second.reusedReason ?? "", /in-flight/i);

  const allChats = h.codingStore.listChats({ includeArchived: true });
  assert.equal(allChats.length, 1, "only ONE native coding chat exists in codingStore");
});

test("2. Timed-out Paseo launch that created agent e77d9e5c is reconciled by follow-up startSession and dispatchGoal without creating a duplicate", async (t) => {
  const remoteAgents = [];
  let createAttempts = 0;

  const makeTimeoutPaseoFactory = (bbDir) => () => {
    const api = {
      providers: {
        waitForReady: async () => ({
          entries: [{
            provider: "codex",
            status: "ready",
            modes: [{ id: "full-access" }],
            models: [{ id: "gpt-6.2-sol", isDefault: true, thinkingOptions: [{ id: "high" }] }]
          }]
        })
      },
      agents: {
        list: async () => ({
          entries: remoteAgents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null }
        }),
        create: async (opts) => {
          createAttempts += 1;
          if (createAttempts === 1) {
            // Simulate Paseo server creating agent e77d9e5c right before the client RPC times out.
            remoteAgents.push({
              id: "e77d9e5c",
              status: "running",
              cwd: opts.cwd,
              title: opts.title,
              provider: "codex",
              model: "gpt-6.2-sol",
              labels: opts.labels,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            });
            throw new Error("Paseo RPC timed out after 30000ms");
          }
          const dupId = `dup_${createAttempts}`;
          remoteAgents.push({
            id: dupId,
            status: "running",
            cwd: opts.cwd,
            title: opts.title,
            provider: "codex",
            model: "gpt-6.2-sol",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
          return { id: dupId, current: () => remoteAgents[remoteAgents.length - 1] };
        },
        ref: (id) => {
          const found = remoteAgents.find((a) => a.id === id) ?? { id, status: "running", cwd: bbDir };
          return {
            id,
            current: () => found,
            refresh: async () => ({ agent: found }),
            timeline: { refetch: async () => ({ agent: found, entries: [] }) },
            send: async () => ({ ok: true })
          };
        }
      }
    };
    return {
      ...api,
      connect: async () => {},
      close: async () => {},
      hosts: {
        list: async () => ({
          self: { serverId: "srv_1", label: "buildbot" },
          hosts: []
        }),
        client: async () => api
      }
    };
  };

  // Part A: Timed-out startPaseoSession -> immediate follow-up startSession (native OR paseo) reconciles e77d9e5c
  const h1 = makeHarness({ paseoEnabled: true });
  t.after(() => h1.cleanup());
  const factory1 = makeTimeoutPaseoFactory(h1.bbDir);
  h1.supervisor.deps.paseoFactory = factory1;

  await assert.rejects(
    () => startPaseoSession(h1.supervisor, {
      location: "paseo",
      serverId: "srv_1",
      cwd: h1.bbDir,
      workspace: "BuildBetter",
      title: "Slack discovery: staging not scraping channels / no 📝 reaction",
      prompt: "Spin up slack discovery agent: why are our channels in staging not scraping slack channels anymore?",
      factory: factory1
    }),
    /timed out/i
  );
  assert.equal(createAttempts, 1);
  assert.equal(h1.supervisor.knownThreads.has("paseo:srv_1.e77d9e5c"), false, "timed-out launch did not register thread yet");

  // Follow-up startSession (even on default native openagi runtime!) reconciles the timed-out Paseo agent!
  const reconciled1 = await startSession(h1.supervisor, {
    workspace: "BuildBetter",
    cwd: h1.bbDir,
    title: "SLACK DISCOVERY / DIAGNOSIS (BuildBetter, STAGING)",
    prompt: "Investigate why BuildBetter staging is not scraping Slack channels anymore."
  });
  assert.equal(reconciled1.ok, true);
  assert.equal(reconciled1.created, false);
  assert.equal(reconciled1.reused, true);
  assert.equal(reconciled1.status, "reused_existing");
  assert.equal(reconciled1.key, "paseo:srv_1.e77d9e5c");
  assert.match(reconciled1.reusedReason ?? "", /reconciled.*timed-out/i);
  assert.equal(createAttempts, 1, "must NOT call Paseo api.agents.create a second time");
  assert.equal(h1.codingStore.listChats({ includeArchived: true }).length, 0, "must NOT spawn a duplicate native coding chat");
  assert.equal(h1.supervisor.knownThreads.has("paseo:srv_1.e77d9e5c"), true, "reconciled agent is merged into knownThreads");

  // Part B: Timed-out startPaseoSession -> immediate follow-up dispatchManagerGoal reconciles e77d9e5c!
  remoteAgents.length = 0;
  createAttempts = 0;
  const h2 = makeHarness({ paseoEnabled: true });
  t.after(() => h2.cleanup());
  const factory2 = makeTimeoutPaseoFactory(h2.bbDir);
  h2.supervisor.deps.paseoFactory = factory2;

  // Seed a cached unrelated BuildBetter thread so listWorkspaces uses cache (simulating real supervisor state).
  h2.supervisor.recordDiscoveredThread({
    key: "paseo:srv_1.unrelated_old",
    kind: "paseo",
    id: "unrelated_old",
    title: "Billing invoice PDF styling",
    workspace: "BuildBetter",
    project: "BuildBetter",
    cwd: h2.bbDir,
    agentStatus: "idle",
    lastActivityAt: "2026-12-01T10:00:00Z",
    meta: { serverId: "srv_1", paseoCwd: h2.bbDir }
  });
  const sentMessages = [];
  h2.supervisor.sendOwnerMessage = async (key, message) => {
    sentMessages.push({ key, message });
    return { ok: true, delivery: { status: "sent", route: "paseo-send" } };
  };

  await assert.rejects(
    () => startPaseoSession(h2.supervisor, {
      location: "paseo",
      serverId: "srv_1",
      cwd: h2.bbDir,
      workspace: "BuildBetter",
      title: "Slack discovery: staging not scraping channels / no 📝 reaction",
      prompt: "Spin up slack discovery agent: why are our channels in staging not scraping slack channels anymore?",
      factory: factory2
    }),
    /timed out/i
  );
  assert.equal(createAttempts, 1);

  const dispatched = await dispatchManagerGoal(h2.supervisor, {
    project: "BuildBetter",
    cwd: h2.bbDir,
    goal: "SLACK DISCOVERY / DIAGNOSIS (BuildBetter, STAGING): investigate why staging is not scraping Slack channels anymore",
    factory: factory2
  });
  assert.equal(dispatched.ok, true);
  assert.ok(
    ["reused_existing", "routed_existing", "queued_existing"].includes(dispatched.status),
    `expected reuse/route status, got ${dispatched.status}`
  );
  assert.equal(dispatched.matchedSession?.key, "paseo:srv_1.e77d9e5c");
  assert.equal(createAttempts, 1, "dispatchGoal must NOT spawn a duplicate Paseo session");
  assert.equal(h2.codingStore.listChats({ includeArchived: true }).length, 0, "dispatchGoal must NOT spawn a duplicate native session");
  assert.equal(sentMessages.some((m) => m.key === "paseo:srv_1.unrelated_old"), false, "must NEVER pollute unrelated old chat");

  // Part C: Even when listWorkspaces fails during buildProjectHierarchy (stale cache),
  // dispatchManagerGoal's reconcileRecentAmbiguousLaunch probes Paseo directly and returns reused_existing.
  remoteAgents.length = 0;
  createAttempts = 0;
  const h3 = makeHarness({ paseoEnabled: true });
  t.after(() => h3.cleanup());
  let postTimeoutListCalls = 0;
  const factory3 = () => {
    const base = makeTimeoutPaseoFactory(h3.bbDir)();
    const origList = base.agents.list;
    const wrappedList = async (...args) => {
      if (createAttempts >= 1) {
        postTimeoutListCalls += 1;
        // Fail the first post-timeout list call (listWorkspaces inside buildProjectHierarchy),
        // succeed on the reconcileRecentAmbiguousLaunch probe!
        if (postTimeoutListCalls === 1) throw new Error("inventory read temporarily unavailable");
      }
      return origList(...args);
    };
    base.agents.list = wrappedList;
    const origHostClient = base.hosts.client;
    base.hosts.client = async (...args) => {
      const api = await origHostClient(...args);
      api.agents.list = wrappedList;
      return api;
    };
    return base;
  };
  h3.supervisor.deps.paseoFactory = factory3;
  h3.supervisor.recordDiscoveredThread({
    key: "paseo:srv_1.unrelated_old",
    kind: "paseo",
    id: "unrelated_old",
    title: "Billing invoice PDF styling",
    workspace: "BuildBetter",
    project: "BuildBetter",
    cwd: h3.bbDir,
    agentStatus: "idle",
    lastActivityAt: "2026-12-01T10:00:00Z",
    meta: { serverId: "srv_1", paseoCwd: h3.bbDir }
  });
  await assert.rejects(
    () => startPaseoSession(h3.supervisor, {
      location: "paseo",
      serverId: "srv_1",
      cwd: h3.bbDir,
      workspace: "BuildBetter",
      title: "Slack discovery: staging not scraping channels / no 📝 reaction",
      prompt: "Spin up slack discovery agent: why are our channels in staging not scraping slack channels anymore?",
      factory: factory3
    }),
    /timed out/i
  );
  const reconciledDispatch = await dispatchManagerGoal(h3.supervisor, {
    project: "BuildBetter",
    cwd: h3.bbDir,
    goal: "SLACK DISCOVERY / DIAGNOSIS (BuildBetter, STAGING): investigate why staging is not scraping Slack channels anymore",
    factory: factory3
  });
  assert.equal(reconciledDispatch.ok, true);
  assert.equal(reconciledDispatch.status, "reused_existing");
  assert.equal(reconciledDispatch.reconciled, true);
  assert.equal(reconciledDispatch.matchedSession?.key, "paseo:srv_1.e77d9e5c");
  assert.equal(createAttempts, 1);
  assert.equal(h3.codingStore.listChats({ includeArchived: true }).length, 0);
});

test("3. Cross-runtime reuse: startPaseoSession(location: 'paseo') reuses existing native coding:* session on the same topic", async (t) => {
  let paseoCreateCalls = 0;
  const paseoFactory = () => {
    const api = {
      providers: {
        waitForReady: async () => ({
          entries: [{ provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5", isDefault: true }] }]
        })
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
        create: async () => {
          paseoCreateCalls += 1;
          return { id: "should_not_create" };
        }
      }
    };
    return {
      ...api,
      connect: async () => {},
      close: async () => {},
      hosts: {
        list: async () => ({ self: { serverId: "srv_linux", label: "linux" }, hosts: [] }),
        client: async () => api
      }
    };
  };

  const h = makeHarness({ paseoEnabled: true, paseoFactory });
  t.after(() => h.cleanup());

  const sentCalls = [];
  h.supervisor.sendOwnerMessage = async (key, message) => {
    sentCalls.push({ key, message });
    return { ok: true, delivery: { status: "sent", route: "openagi-native-queue" } };
  };

  // Start native OpenAGI coding:* session first.
  const nativeSession = await startSession(h.supervisor, {
    workspace: "BuildBetter",
    cwd: h.bbDir,
    title: "Slack discovery: staging not scraping channels / no 📝 reaction",
    prompt: "Investigate why BuildBetter staging is not scraping Slack channels anymore",
    forceNew: true
  });
  assert.equal(nativeSession.created, true);
  assert.equal(nativeSession.runtime, "openagi");
  assert.ok(nativeSession.key.startsWith("coding:"));

  // Now call startPaseoSession explicitly requesting location: "paseo" on the same topic!
  const paseoCall = await startPaseoSession(h.supervisor, {
    location: "paseo",
    serverId: "srv_linux",
    workspace: "BuildBetter",
    cwd: h.bbDir,
    title: "SLACK DISCOVERY / DIAGNOSIS (BuildBetter, STAGING)",
    prompt: "Check staging Slack channel discovery and reaction pipeline",
    factory: paseoFactory
  });

  assert.equal(paseoCall.ok, true);
  assert.equal(paseoCall.created, false);
  assert.equal(paseoCall.reused, true);
  assert.equal(paseoCall.runtime, "openagi");
  assert.equal(paseoCall.location, "openagi");
  assert.equal(paseoCall.key, nativeSession.key);
  assert.equal(paseoCall.chatId, nativeSession.chatId);
  assert.equal(paseoCreateCalls, 0, "must NOT spawn a duplicate Paseo session when a matching coding:* chat exists");
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].key, nativeSession.key);
});

test("4. startNativeCodingSession auto-switches default claude -> codex (gpt-6.2-sol) when local proxy has 0 Claude models, while honoring explicit provider override", async (t) => {
  clearProxyHealthCache();
  const proxyRequests = [];
  const fetchImpl = async (url) => {
    proxyRequests.push(url);
    return {
      ok: true,
      json: async () => ({
        data: [
          { id: "gpt-6.2-sol" },
          { id: "gpt-6.1-sol" }
        ]
      })
    };
  };

  const h = makeHarness({
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318" },
    fetchImpl
  });
  t.after(async () => {
    clearProxyHealthCache();
    await h.cleanup();
  });

  // 1. Claude-first priority: a default spawn falls back from claude -> codex / gpt-6.2-sol.
  h.supervisor.store.savePreferences({
    ...h.supervisor.store.preferences(),
    providerPriority: [{ provider: "claude", model: "claude-opus-5-5" }, { provider: "codex", model: "gpt-6.3-astra" }, { provider: "antigravity", model: "gemini-4-neon" }]
  });
  const autoRes = await startNativeCodingSession(h.supervisor, {
    workspace: "BuildBetter",
    cwd: h.bbDir,
    title: "Slack discovery staging",
    prompt: "Investigate Slack discovery in staging",
    forceNew: true
  });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.created, true);
  assert.equal(autoRes.provider, "codex");
  assert.equal(autoRes.model, "gpt-6.2-sol");
  assert.ok(proxyRequests.some((u) => u.endsWith("/v1/models")), "probed local proxy /v1/models");

  // 2. Explicit provider: "claude" override is honored and NOT overridden by proxy health fallback.
  const explicitRes = await startNativeCodingSession(h.supervisor, {
    workspace: "BuildBetter",
    cwd: h.bbDir,
    title: "Explicit Claude audit",
    prompt: "Run explicit Claude audit",
    provider: "claude",
    forceNew: true
  });
  assert.equal(explicitRes.ok, true);
  assert.equal(explicitRes.created, true);
  assert.equal(explicitRes.provider, "claude");
});

test("5. dispatchManagerGoal sees a just-created native coding:* session in codingStore before any fleet scan and routes to it", async (t) => {
  const h = makeHarness({ paseoEnabled: false });
  t.after(() => h.cleanup());

  const proj = h.codingStore.upsertProject({
    name: "BuildBetter",
    repoSlug: "BuildBetter/bbapp",
    rootPath: h.bbDir,
    hostNodeId: h.localNodeId
  });
  const ws = h.codingStore.upsertWorkspace({
    projectId: proj.projectId,
    hostNodeId: h.localNodeId,
    cwd: h.bbDir,
    displayName: "BuildBetter"
  });
  const chat = h.codingStore.createChat({
    chatId: "chat_slack_disc_1",
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: h.localNodeId,
    title: "Slack discovery: staging not scraping channels / no 📝 reaction",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      runner: "direct",
      provider: "codex",
      model: "gpt-6.2-sol",
      cwd: h.bbDir,
      hostNodeId: h.localNodeId
    },
    provider: "codex",
    model: "gpt-6.2-sol",
    status: "idle",
    metadata: { cwd: h.bbDir }
  });

  // Deliberately keep supervisor.knownThreads & lastThreads empty (no fleet scan has run yet!).
  assert.equal(h.supervisor.knownThreads.size, 0);
  assert.equal(h.supervisor.lastThreads.size, 0);

  const sentCalls = [];
  h.supervisor.sendOwnerMessage = async (key, message) => {
    sentCalls.push({ key, message });
    return { ok: true, delivery: { status: "sent", route: "openagi-native-queue" } };
  };

  const dispatched = await dispatchManagerGoal(h.supervisor, {
    project: "BuildBetter",
    cwd: h.bbDir,
    goal: "SLACK DISCOVERY / DIAGNOSIS (BuildBetter, STAGING): why are staging channels not scraping Slack channels anymore?"
  });

  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.status, "routed_existing");
  assert.equal(dispatched.matchedSession?.key, `coding:${chat.chatId}`);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].key, `coding:${chat.chatId}`);
  assert.equal(h.codingStore.listChats({ includeArchived: true }).length, 1, "must NOT create a duplicate chat in codingStore");
});

test("6. Distinct leaf features in the same workspace stay separate when forceNew: false, and tool descriptions include timeout non-retry guidance", async (t) => {
  const h = makeHarness({ paseoEnabled: false });
  t.after(() => h.cleanup());

  // 1. Start "Android production login" session
  const loginRes = await startSession(h.supervisor, {
    workspace: "mobile-app",
    cwd: h.mobileDir,
    title: "Fix Android production login",
    prompt: "Fix Android production login crash on launch"
  });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.created, true);

  // 2. Start distinct leaf feature "Android production checkout" with forceNew: false -> MUST create a separate session!
  const checkoutRes = await startSession(h.supervisor, {
    workspace: "mobile-app",
    cwd: h.mobileDir,
    title: "Fix Android production checkout",
    prompt: "Fix Android production checkout crash",
    forceNew: false
  });
  assert.equal(checkoutRes.ok, true);
  assert.equal(checkoutRes.created, true, "distinct leaf feature must create a new session");
  assert.notEqual(checkoutRes.key, loginRes.key);

  // Also verify findReusableSession directly for distinct leaf feature without extra prompt terms
  const distinctDirect = findReusableSession(h.supervisor, {
    serverId: h.localNodeId,
    cwd: h.mobileDir,
    workspaceLabel: "mobile-app",
    title: "Android production settings",
    prompt: "Android production settings screen",
    kinds: ["coding", "paseo"],
    codingStore: h.codingStore,
    localNodeId: h.localNodeId
  });
  assert.equal(distinctDirect, null);

  // 3. Verify fleet_start_session and fleet_dispatch_goal tool descriptions document timeout reconciliation & no blind retry
  const registry = new ToolRegistry();
  registerFleetTools(registry, h.supervisor);
  const startDesc = registry.get("fleet_start_session")?.description ?? "";
  const dispatchDesc = registry.get("fleet_dispatch_goal")?.description ?? "";
  assert.match(startDesc, /times out/i);
  assert.match(startDesc, /reconcil/i);
  assert.match(dispatchDesc, /timed out|times out/i);
  assert.match(dispatchDesc, /reconcil/i);
});
