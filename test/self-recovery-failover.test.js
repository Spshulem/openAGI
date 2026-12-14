import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { classifyAgentFailure, isTransientProviderError } from "../src/agent-failure.js";
import { FailoverModelProvider } from "../src/model-provider.js";
import {
  clearProxyHealthCache,
  pickHealthyProviderAndModel,
  probeProxyAvailableProviders
} from "../src/fleet/proxy-health.js";
import { classifyThread } from "../src/fleet/classify.js";
import { DEFAULTS } from "../src/fleet/contracts.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks } from "../src/fleet/playbooks.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";

function makeTempDir(t, prefix = "openagi-self-recovery-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeProxyFetch(modelIds) {
  return async (url) => {
    assert.match(String(url), /\/v1\/models$/);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: modelIds.map((id) => ({ id }))
      })
    };
  };
}

test("classifyAgentFailure classifies HTTP 400 unknown provider for model as provider-unavailable (non-transient)", () => {
  const err = new Error("HTTP 400: unknown provider for model claude-sonnet-5-5");
  err.status = 400;

  assert.equal(isTransientProviderError(err), false, "400 unknown provider is permanent/non-transient for primary");
  const failure = classifyAgentFailure(err);
  assert.equal(failure.code, "provider-unavailable");
});

test("FailoverModelProvider fails over on 400 unknown provider for model and strips primary model override", async () => {
  let primarySeenArgs = null;
  let fallbackSeenArgs = null;

  const primary = {
    name: "anthropic",
    model: "claude-sonnet-5-5",
    isConfigured: () => true,
    generate: async (args) => {
      primarySeenArgs = args;
      const err = new Error("API Error: 400 unknown provider for model claude-sonnet-5-5");
      err.status = 400;
      throw err;
    }
  };

  const fallback = {
    name: "codex-cli",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    generate: async (args) => {
      fallbackSeenArgs = args;
      return {
        provider: "codex-cli",
        model: args.model ?? "gpt-6.2-sol",
        text: "Recovered via Codex fallback",
        toolCalls: []
      };
    }
  };

  const failover = new FailoverModelProvider(primary, [fallback]);
  const res = await failover.generate({
    input: "Continue fixing the build",
    model: "claude-sonnet-5-5"
  });

  assert.equal(primarySeenArgs?.model, "claude-sonnet-5-5");
  assert.equal(fallbackSeenArgs?.model, undefined, "primary model override must be stripped when failing over to fallback provider");
  assert.equal(res.provider, "codex-cli");
  assert.equal(res.model, "gpt-6.2-sol");
  assert.equal(res.text, "Recovered via Codex fallback");
});

test("probeProxyAvailableProviders & pickHealthyProviderAndModel select codex when Claude is down, or same-provider sonnet when live", async () => {
  clearProxyHealthCache();
  const env = {
    ANTHROPIC_BASE_URL: "http://100.99.3.113:8318",
    ANTHROPIC_API_KEY: "test-proxy-key"
  };

  // Case 1: 0 Claude models, Codex healthy -> fail over to codex/gpt-6.2-sol.
  const codexOnlyHealth = await probeProxyAvailableProviders({
    env,
    fetchImpl: makeProxyFetch(["gpt-6.2-sol", "gpt-6.1-sol"]),
    forceRefresh: true
  });
  assert.equal(codexOnlyHealth.checked, true);
  assert.equal(codexOnlyHealth.availableProviders.has("claude"), false);
  assert.equal(codexOnlyHealth.availableProviders.has("codex"), true);

  const crossPick = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-5",
    proxyHealth: codexOnlyHealth
  });
  assert.deepEqual(crossPick, {
    provider: "codex",
    model: "gpt-6.2-sol",
    sameProvider: false
  });

  // Case 2: Claude Sonnet is live on proxy while Opus is gone -> stay on claude/claude-sonnet-5-5.
  const sonnetLiveHealth = await probeProxyAvailableProviders({
    env,
    fetchImpl: makeProxyFetch(["claude-sonnet-5-5", "gpt-6.2-sol"]),
    forceRefresh: true
  });
  const samePick = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-5",
    proxyHealth: sonnetLiveHealth
  });
  assert.deepEqual(samePick, {
    provider: "claude",
    model: "claude-sonnet-5-5",
    sameProvider: true
  });

  // Case 3: Unset or public URL -> fails open with checked: false.
  const unconfigured = await probeProxyAvailableProviders({
    env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
    fetchImpl: async () => { throw new Error("should not fetch public URL"); },
    forceRefresh: true
  });
  assert.equal(unconfigured.checked, false);
  clearProxyHealthCache();
});

test("private proxy health prefers pool credentials over ambient public API keys", async () => {
  clearProxyHealthCache();
  let authorization = null;
  const health = await probeProxyAvailableProviders({
    env: {
      ANTHROPIC_BASE_URL: "http://100.99.3.113:8318",
      ANTHROPIC_API_KEY: "invalid-public-key",
      ANTHROPIC_AUTH_TOKEN: "private-pool-token",
      CODEX_LB_API_KEY: "private-pool-token"
    },
    fetchImpl: async (_url, options) => {
      authorization = options.headers.Authorization;
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "gpt-6.3-astra" }] }) };
    },
    forceRefresh: true
  });
  assert.equal(authorization, "Bearer private-pool-token");
  assert.equal(health.checked, true);
  assert.deepEqual(health.providerModels.codex, ["gpt-6.3-astra"]);
  clearProxyHealthCache();
});

test("policy.js enables Switch model with modelUnavailable metadata for BOTH coding:* and paseo:* threads", () => {
  const now = Date.parse("2026-12-09T01:00:00.000Z");
  const playbooks = loadPlaybooks();
  const config = { mode: "auto", selfSessionIds: [], limits: { ...DEFAULTS } };

  for (const kind of ["coding", "paseo"]) {
    const key = kind === "coding" ? "coding:chat_dead_claude" : "paseo:srv_local.ag_dead_claude";
    const thread = {
      key,
      kind,
      id: kind === "coding" ? "chat_dead_claude" : "ag_dead_claude",
      title: "Fix proxy quota failover",
      workspace: "openagi",
      repo: "Spshulem/openAGI",
      agentStatus: "error",
      lastActivityAt: "2026-12-09T00:55:00.000Z",
      lastAgentAt: "2026-12-09T00:55:00.000Z",
      error: {
        kind: "model-limit",
        model: "claude-opus-5-5",
        text: "API Error: 400 unknown provider for model claude-opus-5-5",
        resetAt: null
      },
      meta: {
        provider: "claude",
        model: "claude-opus-5-5",
        isLocalHost: true
      }
    };

    const classified = classifyThread(thread, { now });
    assert.equal(classified.state, "infra-blocked");
    assert.equal(classified.infraKind, "model-limit");

    const decision = decideThread(classified, thread, {
      mode: "auto",
      config,
      playbooks,
      now,
      delivery: { mode: "cli", ready: true }
    });
    assert.equal(decision.action, "ask-user", `${kind} thread emits ask-user decision`);
    assert.deepEqual(decision.question.options, ["Switch model", "Try another provider", "Retry", "wait"], `${kind} thread gets Switch model option`);
    assert.equal(decision.question.meta?.modelUnavailable, "true", `${kind} thread sets modelUnavailable`);
    assert.equal(decision.question.meta?.failedModel, "claude-opus-5-5", `${kind} thread records failedModel`);
    assert.equal(decision.question.meta?.failedProvider, "claude", `${kind} thread records failedProvider`);
  }
});

test("supervisor.js auto-recovers a coding:* chat in-place on the same chatId when proxy has 0 Claude models", async (t) => {
  clearProxyHealthCache();
  const root = makeTempDir(t, "openagi-sup-coding-recover-");
  const codingDataDir = path.join(root, "coding");
  const fleetDataDir = path.join(root, "fleet");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const codingStore = new CodingStore({ dataDir: codingDataDir });
  t.after(() => codingStore.close());
  const proj = codingStore.upsertProject({ name: "OpenAGI", repoSlug: "Spshulem/openAGI" });
  const wks = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });

  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Track 1 failover",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "direct_owned",
      runner: "direct",
      provider: "claude",
      model: "claude-opus-5-5",
      hostNodeId: "local",
      externalRef: "chat_orig_ref",
      nativeSessionId: "claude-native-sid-1"
    },
    provider: "claude",
    model: "claude-opus-5-5",
    status: "error",
    metadata: {
      provider: "claude",
      model: "claude-opus-5-5",
      nativeSessionId: "claude-native-sid-1"
    }
  });
  await codingStore.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "Please finish migrating the failover handler and keep token sk-ant-secret123456789012 safe."
  });
  await codingStore.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "I updated policy.js and am about to wire supervisor.js."
  });

  const delivered = [];
  const sup = new FleetSupervisor({
    dataDir: fleetDataDir,
    forceMode: "auto",
    config: { enabled: true },
    deps: {
      codingStore,
      env: { ANTHROPIC_BASE_URL: "http://100.99.3.113:8318", ANTHROPIC_API_KEY: "proxy-key" },
      fetchImpl: makeProxyFetch(["gpt-6.2-sol", "gpt-6.1-sol"]),
      executor: {
        deliver: async (req) => {
          delivered.push(req);
          return { status: "sent", route: "coding-send" };
        }
      }
    }
  });
  t.after(() => {
    sup.stop?.();
    clearProxyHealthCache();
  });

  const nowIso = "2026-12-09T01:10:00.000Z";
  const nowMs = Date.parse(nowIso);
  const threadKey = `coding:${chat.chatId}`;
  const thread = {
    key: threadKey,
    kind: "coding",
    id: chat.chatId,
    title: chat.title,
    workspace: "OpenAGI",
    repo: "Spshulem/openAGI",
    agentStatus: "error",
    lastActivityAt: nowIso,
    lastAgentAt: nowIso,
    error: {
      kind: "model-limit",
      model: "claude-opus-5-5",
      text: "API Error: 400 unknown provider for model claude-opus-5-5",
      resetAt: null
    },
    meta: { provider: "claude", model: "claude-opus-5-5" }
  };
  sup.lastThreads.set(threadKey, thread);

  const classified = classifyThread(thread, { now: nowMs });
  const decision = decideThread(classified, thread, {
    mode: "auto",
    config: sup.config,
    playbooks: loadPlaybooks(),
    now: nowMs,
    delivery: { mode: "cli", ready: true }
  });

  await sup.act([decision], {
    mode: "auto",
    byKey: new Map([[threadKey, thread]]),
    manager: null,
    started: nowMs,
    config: sup.config,
    items: [{ thread, classified, pr: null }],
    skipReview: true
  });

  const updated = codingStore.getChat(chat.chatId);
  assert.equal(updated.chatId, chat.chatId, "preserves canonical chatId in-place");
  assert.equal(updated.provider, "codex");
  assert.equal(updated.model, "gpt-6.2-sol");
  assert.equal(updated.status, "idle");
  assert.equal(updated.executionBinding?.runner, "direct");
  assert.equal(updated.executionBinding?.provider, "codex");
  assert.equal(updated.executionBinding?.model, "gpt-6.2-sol");
  assert.equal(updated.executionBinding?.nativeSessionId, null, "clears old Claude nativeSessionId");
  assert.equal(updated.metadata?.failoverFromProvider, "claude");
  assert.equal(updated.metadata?.failoverFromModel, "claude-opus-5-5");

  const { events } = codingStore.readEvents(chat.chatId, { limit: 20 });
  assert.ok(events.some((e) => e.type === "failover_handoff"), "appends failover_handoff system event");

  assert.equal(delivered.length, 1, "resumes the switched coding chat once");
  assert.match(delivered[0].message, /codex\/gpt-6\.2-sol/);
  assert.match(delivered[0].message, /Recent conversation context before failover/);
  assert.doesNotMatch(delivered[0].message, /sk-ant-secret123456789012/, "redacts secrets in handoff brief");

  assert.equal(sup.store.openQuestions().length, 0, "resolves model-limit question after autonomous recovery");
});

test("supervisor.js never switches a paseo:* chat to another dead Claude model and hands off to Codex instead", async (t) => {
  clearProxyHealthCache();
  const dataDir = makeTempDir(t, "openagi-sup-paseo-proxy-");
  let updateSettingsCalls = 0;
  let startSessionArgs = null;
  let deliverCalls = 0;

  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    config: { enabled: true },
    deps: {
      env: { ANTHROPIC_BASE_URL: "http://100.99.3.113:8318", ANTHROPIC_API_KEY: "proxy-key" },
      fetchImpl: makeProxyFetch(["gpt-6.2-sol"]),
      executor: {
        deliver: async () => {
          deliverCalls += 1;
          return { status: "sent", route: "paseo-send" };
        }
      }
    }
  });
  t.after(() => {
    sup.stop?.();
    clearProxyHealthCache();
  });

  const threadKey = "paseo:srv_local.ag_dead_opus";
  const thread = {
    key: threadKey,
    kind: "paseo",
    id: "ag_dead_opus",
    title: "Refactor checkout pipeline",
    agentStatus: "error",
    lastUserText: "Finish refactoring checkout retries",
    lastAgentText: "Halfway through checkout.js",
    error: {
      kind: "model-limit",
      model: "claude-opus-5-5",
      text: "HTTP 400 unknown provider for model claude-opus-5-5"
    },
    meta: { serverId: "srv_local", provider: "claude", model: "claude-opus-5-5", isLocalHost: true }
  };
  sup.lastThreads.set(threadKey, thread);

  sup.paseoSessionSettings = async () => ({
    ok: true,
    settings: {
      targetFingerprint: "fp-claude-dead",
      current: { provider: "claude", model: "claude-opus-5-5" },
      supported: {
        model: [
          { id: "claude-opus-5-5", label: "Claude Opus 5.5", selectable: true },
          { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", selectable: true }
        ]
      }
    }
  });
  sup.updatePaseoSessionSettings = async () => {
    updateSettingsCalls += 1;
    return { ok: true };
  };
  sup.startSession = async (opts) => {
    startSessionArgs = opts;
    return { ok: true, key: "coding:chat_codex_handoff", title: opts.title };
  };

  // Manual "Switch model" answer on open question should hand off cross-provider without
  // updating Paseo settings to dead claude-sonnet-5-5 and without double-sending to the dead thread.
  const q = sup.store.upsertQuestion({
    kind: "limit",
    dedupeKey: `limit:${threadKey}:model`,
    threadKey,
    title: "Refactor checkout pipeline: claude-opus-5-5 unavailable. Switch model?",
    body: "claude-opus-5-5 is unavailable on this provider.",
    options: ["Switch model", "wait"],
    meta: { modelUnavailable: "true", failedModel: "claude-opus-5-5", failedProvider: "claude" }
  });

  const ans = await sup.answerQuestion(q.id, "Switch model");
  assert.equal(updateSettingsCalls, 0, "must NOT waste a switch onto dead claude-sonnet-5-5");
  assert.equal(deliverCalls, 0, "must NOT double-send to dead Paseo thread when alreadyResumed is true");
  assert.equal(startSessionArgs?.fromThreadKey, threadKey);
  assert.equal(startSessionArgs?.provider, "codex");
  assert.equal(startSessionArgs?.model, "gpt-6.2-sol");
  assert.match(startSessionArgs?.prompt ?? "", /Finish refactoring checkout retries/);
  assert.equal(ans.delivery?.status, "sent");
  assert.equal(sup.store.question(q.id)?.status, "answered");
  assert.equal(sup.store.providerFailoverFor(threadKey)?.newKey, "coding:chat_codex_handoff");
  assert.ok(sup.store.mutedUntil(threadKey), "dead Paseo thread is muted after cross-provider handoff");
});

test("CodingWriteRouter.sendTurn auto-fails over in-place on 400 unknown provider before any delta and succeeds on retry", async (t) => {
  clearProxyHealthCache();
  const root = makeTempDir(t, "openagi-write-router-failover-");
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    clearProxyHealthCache();
  });
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "Demo", repoSlug: "acme/demo" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });

  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Stuck Claude chat",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "direct_owned",
      runner: "direct",
      provider: "claude",
      model: "claude-opus-5-5",
      hostNodeId: "local",
      externalRef: "direct:claude:orig",
      nativeSessionId: "claude-sid-99"
    },
    provider: "claude",
    model: "claude-opus-5-5",
    metadata: { provider: "claude", model: "claude-opus-5-5", nativeSessionId: "claude-sid-99" }
  });
  await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Completed step 1 of migration; ready for step 2."
  });

  const emittedEvents = [];
  const runnerCalls = [];
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    env: { ANTHROPIC_BASE_URL: "http://100.99.3.113:8318", ANTHROPIC_API_KEY: "proxy-key" },
    fetchImpl: makeProxyFetch(["gpt-6.2-sol"]),
    onEvent: (kind, payload) => emittedEvents.push({ kind, payload }),
    runners: {
      direct: {
        sendTurn: async ({ chat: turnChat, text, onDelta }) => {
          runnerCalls.push({ provider: turnChat.provider, model: turnChat.model, text });
          if (runnerCalls.length === 1) {
            throw new Error("API Error: 400 unknown provider for model claude-opus-5-5");
          }
          onDelta("Step 2 completed via Codex.");
          return { replyText: "Step 2 completed via Codex.", promptSubmitted: true };
        }
      }
    }
  });

  const out = await router.sendTurn({
    chatId: chat.chatId,
    requestId: "req_recover_1",
    text: "continue"
  });

  assert.equal(out.ok, true);
  assert.equal(out.chatId, chat.chatId);
  assert.equal(out.result.replyText, "Step 2 completed via Codex.");
  assert.equal(runnerCalls.length, 2, "retried once after auto-failover");
  assert.equal(runnerCalls[0].provider, "claude");
  assert.equal(runnerCalls[0].model, "claude-opus-5-5");
  assert.equal(runnerCalls[1].provider, "codex");
  assert.equal(runnerCalls[1].model, "gpt-6.2-sol");
  assert.match(runnerCalls[1].text, /Completed step 1 of migration/, "retry prompt includes handoff brief");
  assert.match(runnerCalls[1].text, /continue$/);

  const updated = store.getChat(chat.chatId);
  assert.equal(updated.provider, "codex");
  assert.equal(updated.model, "gpt-6.2-sol");
  assert.equal(updated.executionBinding?.nativeSessionId, null);
  assert.equal(updated.executionBinding?.externalRef, chat.chatId);

  const failoverEvent = emittedEvents.find((e) => e.kind === "coding-event" && e.payload?.op === "failover");
  assert.ok(failoverEvent, "emits coding-event op=failover");
  assert.equal(failoverEvent.payload.fromProvider, "claude");
  assert.equal(failoverEvent.payload.fromModel, "claude-opus-5-5");
  assert.equal(failoverEvent.payload.toProvider, "codex");
  assert.equal(failoverEvent.payload.toModel, "gpt-6.2-sol");

  const { events } = store.readEvents(chat.chatId, { limit: 20 });
  assert.ok(events.some((e) => e.type === "failover_handoff"), "persists failover_handoff system event");
});

test("CodingWriteRouter.sendTurn does NOT auto-failover or retry if a delta was already emitted", async (t) => {
  clearProxyHealthCache();
  const root = makeTempDir(t, "openagi-write-router-no-retry-");
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    clearProxyHealthCache();
  });
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "Demo", repoSlug: "acme/demo" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });

  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Mid-stream failure",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "direct_owned",
      runner: "direct",
      provider: "claude",
      model: "claude-opus-5-5",
      hostNodeId: "local",
      externalRef: "chat_midstream"
    },
    provider: "claude",
    model: "claude-opus-5-5"
  });

  let attempts = 0;
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    env: { ANTHROPIC_BASE_URL: "http://100.99.3.113:8318", ANTHROPIC_API_KEY: "proxy-key" },
    fetchImpl: makeProxyFetch(["gpt-6.2-sol"]),
    runners: {
      direct: {
        sendTurn: async ({ onDelta }) => {
          attempts += 1;
          onDelta("Partial answer already streamed");
          throw new Error("API Error: 400 unknown provider for model claude-opus-5-5");
        }
      }
    }
  });

  await assert.rejects(
    () => router.sendTurn({ chatId: chat.chatId, requestId: "req_midstream_1", text: "finish" }),
    /unknown provider for model/
  );
  assert.equal(attempts, 1, "must NOT retry once any delta was emitted");
  const unchanged = store.getChat(chat.chatId);
  assert.equal(unchanged.provider, "claude", "must NOT mutate chat provider when delta was already emitted");
  assert.equal(unchanged.model, "claude-opus-5-5");
});

test("CodingWriteRouter.sendTurn still auto-fails over when Claude CLI emits only the 400 error banner delta before rejecting", async (t) => {
  clearProxyHealthCache();
  const root = makeTempDir(t, "openagi-write-router-err-delta-");
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    clearProxyHealthCache();
  });
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "Demo", repoSlug: "acme/demo" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });

  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Claude CLI error delta",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "direct_owned",
      runner: "direct",
      provider: "claude",
      model: "claude-opus-5-5",
      hostNodeId: "local",
      externalRef: "direct:claude:errdelta"
    },
    provider: "claude",
    model: "claude-opus-5-5"
  });

  const runnerCalls = [];
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    env: { ANTHROPIC_BASE_URL: "http://100.99.3.113:8318", ANTHROPIC_API_KEY: "proxy-key" },
    fetchImpl: makeProxyFetch(["gpt-6.2-sol"]),
    runners: {
      direct: {
        sendTurn: async ({ chat: turnChat, onDelta }) => {
          runnerCalls.push({ provider: turnChat.provider, model: turnChat.model });
          if (runnerCalls.length === 1) {
            onDelta({ delta: "API Error: 400 unknown provider for model claude-opus-5-5", text: "API Error: 400 unknown provider for model claude-opus-5-5" });
            throw new Error("API Error: 400 unknown provider for model claude-opus-5-5");
          }
          onDelta("Recovered cleanly on Codex.");
          return { replyText: "Recovered cleanly on Codex.", promptSubmitted: true };
        }
      }
    }
  });

  const out = await router.sendTurn({ chatId: chat.chatId, requestId: "req_err_delta_1", text: "finish" });
  assert.equal(out.ok, true);
  assert.equal(out.result.replyText, "Recovered cleanly on Codex.");
  assert.equal(runnerCalls.length, 2);
  assert.equal(runnerCalls[1].provider, "codex");
  assert.equal(runnerCalls[1].model, "gpt-6.2-sol");
});
