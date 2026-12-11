import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { classifyErrorText, classifyCodexErrorCode } from "../src/fleet/errors.js";
import {
  clearProxyHealthCache,
  clearModelFailureTelemetry,
  getModelDegradationPenalty,
  isModelUnavailableError,
  pickHealthyProviderAndModel,
  recordModelTransientFailure
} from "../src/fleet/proxy-health.js";
import { classifyDeliveryFailure, decideThread } from "../src/fleet/policy.js";
import { classifyThread } from "../src/fleet/classify.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { defaultPreferences } from "../src/fleet/preferences.js";
import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor, countThreadNudgesInWindow, groupQuestions } from "../src/fleet/supervisor.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";
import { ClaudeCliProvider, CodexCliProvider } from "../src/cli-subscription-providers.js";
import { CodingStore } from "../src/coding/store.js";
import { DirectRunnerManager } from "../src/coding/direct-runner/index.js";
import { createCodingRoute } from "../src/coding/routes.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-10T08:00:00.000Z");

function tmpDir(t, prefix = "openagi-audit-unblock-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("1. 503/overload/auth_unavailable classification and proxy-health degradation demotion", () => {
  clearProxyHealthCache();
  clearModelFailureTelemetry();

  const nowDate = new Date(NOW);
  assert.equal(classifyErrorText("503 Service Unavailable: auth_unavailable: no auth available (providers=codex)", nowDate)?.kind, "provider-auth");
  assert.equal(classifyErrorText("503 Service Unavailable: server_is_overloaded: Our servers are currently overloaded", nowDate)?.kind, "overloaded");
  assert.equal(classifyErrorText("service_unavailable_error: please retry", nowDate)?.kind, "overloaded");
  assert.equal(classifyCodexErrorCode("server_is_overloaded", "Our servers are currently overloaded", nowDate)?.kind, "overloaded");

  assert.equal(isModelUnavailableError("server_is_overloaded"), true);
  assert.equal(isModelUnavailableError("service_unavailable_error"), true);
  assert.equal(isModelUnavailableError("auth_unavailable"), true);
  assert.equal(isModelUnavailableError("503 Service Unavailable"), true);
  assert.equal(isModelUnavailableError("Our servers are currently overloaded"), true);

  const proxyHealth = {
    checked: true,
    availableProviders: new Set(["codex", "claude"]),
    providerModels: {
      codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra"],
      claude: ["claude-opus-5-5", "claude-sonnet-5-5"]
    }
  };
  const prefs = { defaultModels: { codex: "gpt-6.2-sol", claude: "claude-opus-5-5" } };

  // Baseline: healthy gpt-6.2-sol is preferred on codex when failing over from claude.
  const baseline = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-5",
    proxyHealth,
    preferences: prefs,
    forceCrossProvider: true,
    now: NOW
  });
  assert.equal(baseline.provider, "codex");
  assert.equal(baseline.model, "gpt-6.2-sol");

  // After repeated 503/overload errors on gpt-6.2-sol, it is demoted below healthier codex models!
  recordModelTransientFailure("codex", "gpt-6.2-sol", "overloaded", NOW);
  recordModelTransientFailure("codex", "gpt-6.2-sol", "capacity", NOW + 10_000);
  assert.ok(getModelDegradationPenalty("codex", "gpt-6.2-sol", NOW + 20_000) > 0);

  const demoted = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-5",
    proxyHealth,
    preferences: prefs,
    forceCrossProvider: true,
    now: NOW + 20_000
  });
  assert.equal(demoted.provider, "codex");
  assert.notEqual(demoted.model, "gpt-6.2-sol", "overloaded gpt-6.2-sol must be demoted below healthier models");
  assert.ok(["gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra"].includes(demoted.model));

  // After 10-minute sliding window expires, penalty resets to 0.
  assert.equal(getModelDegradationPenalty("codex", "gpt-6.2-sol", NOW + 11 * MIN), 0);
  clearProxyHealthCache();
});

test("2. CLI providers default to 2 transient retries and DirectRunnerManager retries transient 503s respecting AbortSignal", async (t) => {
  clearModelFailureTelemetry();
  assert.equal(new ClaudeCliProvider().transientRetries, 2);
  assert.equal(new CodexCliProvider().transientRetries, 2);

  const dir = tmpDir(t, "openagi-direct-503-");
  const store = new CodingStore({ dataDir: dir });
  const proj = store.upsertProject({ name: "TestProj", rootPath: dir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: dir, branch: "main" });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "503 retry chat",
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", hostNodeId: "local", provider: "codex", model: "gpt-6.2-sol", cwd: dir },
    provider: "codex",
    model: "gpt-6.2-sol"
  });

  let attempts = 0;
  const fakeCodexDriver = {
    runTurn: async () => {
      attempts += 1;
      if (attempts <= 2) {
        const err = new Error("503 Service Unavailable: server_is_overloaded: Our servers are currently overloaded");
        err.status = 503;
        throw err;
      }
      return { text: "Recovered after 2 transient 503s!", nativeSessionId: "sess-1" };
    },
    interrupt: () => {}
  };
  const mgr = new DirectRunnerManager({
    store,
    dataDir: dir,
    codexDriver: fakeCodexDriver,
    getAllowedNodes: () => new Set(["local"]),
    transientRetries: 2,
    retryDelayMs: 5
  });
  const res = await mgr.sendTurn({ chat, text: "Run tests" });
  assert.equal(res.ok, true);
  assert.equal(attempts, 3, "retried twice on 503 and succeeded on 3rd attempt");
  assert.ok(getModelDegradationPenalty("codex", "gpt-6.2-sol") > 0, "recorded 503 failures into proxy-health telemetry");

  // AbortSignal cancels during retry backoff immediately.
  const ac = new AbortController();
  let abortAttempts = 0;
  const abortMgr = new DirectRunnerManager({
    store,
    dataDir: dir,
    codexDriver: {
      runTurn: async () => {
        abortAttempts += 1;
        setTimeout(() => ac.abort(), 10);
        throw new Error("503 Service Unavailable: Selected model is at capacity");
      },
      interrupt: () => {}
    },
    getAllowedNodes: () => new Set(["local"]),
    transientRetries: 2,
    retryDelayMs: 5000
  });
  await assert.rejects(() => abortMgr.sendTurn({ chat, text: "Abort test", signal: ac.signal }), /abort/i);
  assert.equal(abortAttempts, 1, "must abort during backoff instead of waiting for full retry delay");
  clearModelFailureTelemetry();
});

test("3. Auto-failover works for BOTH coding: and paseo: after 2 overloaded attempts, sweeps stale failoverIntents, and handles Ultrafast provider-auth downgrade", async (t) => {
  clearProxyHealthCache();
  const dir = tmpDir(t, "openagi-dual-failover-");
  const codingDir = path.join(dir, "coding");
  const fleetDir = path.join(dir, "fleet");
  const codingStore = new CodingStore({ dataDir: codingDir });
  const proj = codingStore.upsertProject({ name: "OpenAGI", rootPath: dir, hostNodeId: "local" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: dir, branch: "main" });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Stuck coding chat",
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", hostNodeId: "local", provider: "codex", model: "gpt-6.2-sol", cwd: dir },
    provider: "codex",
    model: "gpt-6.2-sol"
  });

  const delivered = [];
  const optionPatches = [];
  const ultraAgent = {
    id: "ultra1",
    provider: "codex",
    cwd: "/work/repo",
    status: "error",
    model: "gpt-6.2-astra",
    lastError: "503 Service Unavailable: auth_unavailable: no auth available (providers=codex, model=gpt-6.2-astra)",
    updatedAt: new Date(NOW - 2 * MIN).toISOString(),
    lastUserMessageAt: new Date(NOW - 20 * MIN).toISOString(),
    pendingPermissions: [],
    options: { service_tier: "ultrafast" },
    controls: [{ type: "select", key: "service_tier", choices: [{ value: "default" }, { value: "priority" }, { value: "ultrafast" }] }]
  };
  const paseoFactory = () => ({
    hosts: { list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [] }) },
    agents: {
      ref: () => ({
        current: () => ultraAgent,
        refresh: async () => ({ agent: ultraAgent }),
        setOptions: async (patch) => {
          optionPatches.push(patch);
          Object.assign(ultraAgent.options, patch);
        }
      })
    },
    connect: async () => {},
    close: async () => {}
  });

  const sup = new FleetSupervisor({
    dataDir: fleetDir,
    runtime: { codingStore, events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false }, decisions: { enabled: false } },
    deps: {
      now: () => NOW,
      env: { OPENAI_BASE_URL: "http://127.0.0.1:8318/v1" },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-sol" }, { id: "claude-opus-5-5" }]
        })
      }),
      paseoFactory,
      listPaseoThreads: async () => [
        paseoThread(ultraAgent, "srv_local", [{ timestamp: new Date(NOW - 2 * MIN).toISOString(), item: { type: "error", message: ultraAgent.lastError } }])
      ],
      executor: {
        deliver: async (args) => {
          delivered.push(args);
          return { status: "sent", route: args.route, detail: "ok" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });

  // Seed a stale 4-day-old pending failoverIntent and verify _tick sweeps it.
  sup.store.state.failoverIntents = {
    "paseo:srv_local.ancient": { status: "pending", at: new Date(NOW - 4 * 24 * HOUR).toISOString() },
    "paseo:srv_local.fresh": { status: "pending", at: new Date(NOW - 3 * MIN).toISOString() }
  };

  // Seed 2 consecutive overloaded attempts on the coding chat so it triggers auto-failover
  // even while policy would otherwise still be backing off.
  const codingKey = `coding:${chat.chatId}`;
  sup.store.recordNudge(codingKey, { status: "sent", playbook: "resume", at: new Date(NOW - 25 * MIN).toISOString() });
  sup.store.recordNudge(codingKey, { status: "sent", playbook: "resume", at: new Date(NOW - 10 * MIN).toISOString() });
  const codingThread = {
    key: codingKey,
    kind: "coding",
    id: chat.chatId,
    title: chat.title,
    repo: "Spshulem/openAGI",
    agentStatus: "error",
    lastActivityAt: new Date(NOW - 2 * MIN).toISOString(),
    lastAgentAt: new Date(NOW - 2 * MIN).toISOString(),
    error: { kind: "overloaded", text: "503 Service Unavailable: server_is_overloaded: Our servers are currently overloaded", at: new Date(NOW - 2 * MIN).toISOString() },
    meta: { provider: "codex", model: "gpt-6.2-sol" }
  };
  const ultraThread = paseoThread(ultraAgent, "srv_local", [{ timestamp: new Date(NOW - 2 * MIN).toISOString(), item: { type: "error", message: ultraAgent.lastError } }]);

  // Sweep stale pending failoverIntents (> 15m)
  const swept = sup.store.sweepStaleFailoverIntents(NOW, 15 * MIN);
  assert.deepEqual(swept, ["paseo:srv_local.ancient"]);
  assert.equal(sup.store.failoverIntent("paseo:srv_local.ancient"), null);
  assert.equal(sup.store.failoverIntent("paseo:srv_local.fresh")?.status, "pending");

  const items = [
    { thread: codingThread, classified: classifyThread(codingThread, { now: NOW }), pr: null, prUnreadable: false },
    { thread: ultraThread, classified: classifyThread(ultraThread, { now: NOW }), pr: null, prUnreadable: false }
  ];
  const byKey = new Map(items.map((i) => [i.thread.key, i.thread]));
  const decisions = items.map(({ thread, classified }) => decideThread(classified, thread, { ledger: sup.store.ledgerFor(thread.key), now: NOW, mode: "auto" }));
  await sup.act(decisions, { mode: "auto", byKey, manager: null, started: NOW, config: sup.config, items, skipReview: true });

  // Verify coding:* auto-switched off overloaded gpt-6.2-sol -> gpt-6.1-sol and resumed!
  const updatedChat = codingStore.getChat(chat.chatId);
  assert.equal(updatedChat.model, "gpt-6.1-sol", "coding:* chat must auto-switch model after 2 overloaded attempts");
  assert.ok(delivered.some((d) => d.thread.key === codingKey && d.route === "coding-send"), "coding:* chat resumed after model switch");

  // Verify Codex Ultrafast provider-auth auto-downgraded service_tier -> priority and resumed!
  assert.deepEqual(optionPatches, [{ service_tier: "priority" }]);
  assert.ok(delivered.some((d) => d.thread.key === ultraThread.key && d.route === "paseo-send"));
  clearProxyHealthCache();
});

test("4. Actionable recovery cards offer Switch model / Try another provider / Retry / View Chat / Dismiss and answerQuestion handles all kinds", async (t) => {
  clearProxyHealthCache();
  const dir = tmpDir(t, "openagi-recovery-cards-");
  const codingDir = path.join(dir, "coding");
  const codingStore = new CodingStore({ dataDir: codingDir });
  const proj = codingStore.upsertProject({ name: "App", rootPath: dir, hostNodeId: "local" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: dir, branch: "main" });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Recovery card test",
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", hostNodeId: "local", provider: "codex", model: "gpt-6.2-sol", cwd: dir },
    provider: "codex",
    model: "gpt-6.2-sol"
  });

  // 4a. Cards expose concrete recovery actions for session-error, provider-auth, model-limit, exhausted overloaded
  const errCard = buildSupervisorCard({
    id: "q_err",
    kind: "session-error",
    status: "open",
    threadKey: `coding:${chat.chatId}`,
    title: "Recovery card test: session hit an error",
    body: "503 Service Unavailable",
    options: ["Switch model", "Try another provider", "Retry", "Got it"]
  }, { now: NOW });
  assert.equal(errCard.primaryAction.label, "Switch model");
  assert.equal(errCard.secondaryAction.label, "Try another provider");
  assert.ok(errCard.extraActions.some((a) => a.label === "Retry"));
  assert.ok(errCard.extraActions.some((a) => a.label === "View Chat"));
  assert.ok(errCard.extraActions.some((a) => a.label === "Dismiss"));

  // 4b. answerQuestion handles "Try another provider" on session-error/stuck/infra for coding:* threads!
  const delivered = [];
  const sup = new FleetSupervisor({
    dataDir: path.join(dir, "fleet"),
    runtime: { codingStore, events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: false }, review: { enabled: false } },
    deps: {
      now: () => NOW,
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318" },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-sol" }, { id: "claude-opus-5-5" }]
        })
      }),
      executor: {
        deliver: async (args) => {
          delivered.push(args);
          return { status: "sent", route: args.route, detail: "ok" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  const q = sup.store.upsertQuestion({
    dedupeKey: `stuck:coding:${chat.chatId}:resume:none`,
    kind: "stuck",
    threadKey: `coding:${chat.chatId}`,
    title: "Recovery card test stuck on 503",
    body: "3 retries without progress",
    options: ["Switch model", "Try another provider", "Retry", "stop"],
    meta: { errorKind: "overloaded", failedModel: "gpt-6.2-sol", failedProvider: "codex" }
  });
  const ans = await sup.answerQuestion(q.id, "Try another provider");
  assert.equal(ans.delivery.status, "sent");
  assert.equal(codingStore.getChat(chat.chatId).provider, "claude", "Try another provider crossed from codex -> claude");
  assert.equal(codingStore.getChat(chat.chatId).model, "claude-opus-5-5");
  assert.equal(delivered.length, 1);
  clearProxyHealthCache();
});

test("5. classifyDeliveryFailure, root-cause deliver:group summary (no 'Nudges can't get through'), unconfirmed hold expiry, and failed/stale excluded from nudge cap", (t) => {
  assert.equal(classifyDeliveryFailure("503 Service Unavailable: server_is_overloaded"), "model_capacity_or_503");
  assert.equal(classifyDeliveryFailure("acp agent disconnected (exit code 1)"), "dead_or_disconnected_session");
  assert.equal(classifyDeliveryFailure("Paseo chat closed", { meta: { paseoClosed: true } }), "dead_or_disconnected_session");
  assert.equal(classifyDeliveryFailure("Paseo host unavailable: ECONNREFUSED"), "host_offline");
  assert.equal(classifyDeliveryFailure("Previous delivery and its one status check are both unconfirmed; held, no automatic resend"), "unconfirmed_receipt_hold");
  assert.equal(classifyDeliveryFailure("could not verify thread"), "stuck_no_progress");

  const byKey = new Map([
    ["paseo:s1.a", { key: "paseo:s1.a", title: "Alpha" }],
    ["paseo:s1.b", { key: "paseo:s1.b", title: "Beta", meta: { paseoClosed: true } }],
    ["paseo:s1.c", { key: "paseo:s1.c", title: "Gamma" }]
  ]);
  const grouped = groupQuestions([
    { threadKey: "paseo:s1.a", reason: "can't deliver: 503 Service Unavailable: server_is_overloaded", question: { kind: "deliver", options: ["Switch model & retry", "Retry", "Skip"] } },
    { threadKey: "paseo:s1.b", reason: "can't deliver: acp agent disconnected", question: { kind: "deliver", options: ["Switch model & retry", "Retry", "Skip"] } },
    { threadKey: "paseo:s1.c", reason: "can't deliver: Paseo host unavailable", question: { kind: "deliver", options: ["Switch model & retry", "Retry", "Skip"] } }
  ], byKey);
  assert.equal(grouped.length, 1);
  assert.doesNotMatch(grouped[0].title, /Nudges can't get through/i);
  assert.match(grouped[0].title, /503\/overload/);
  assert.match(grouped[0].title, /disconnected session/);
  assert.match(grouped[0].title, /host offline/);
  assert.deepEqual(grouped[0].options, ["Switch model & retry", "Retry", "Skip"]);

  // Failed and stale nudges do NOT count against maxNudgesPerThreadPerDay; unconfirmed hold expires when live idle.
  const dir = tmpDir(t, "openagi-store-hold-");
  const store = new FleetStore({ dir, now: () => NOW });
  store.recordAction({ kind: "nudge", threadKey: "paseo:s1.a", status: "failed", at: new Date(NOW - 5 * MIN).toISOString() });
  store.recordAction({ kind: "nudge", threadKey: "paseo:s1.a", status: "stale", at: new Date(NOW - 4 * MIN).toISOString() });
  store.recordAction({ kind: "nudge", threadKey: "paseo:s1.a", status: "sent", at: new Date(NOW - 3 * MIN).toISOString() });
  assert.equal(countThreadNudgesInWindow(store, "paseo:s1.a", { now: NOW }), 1, "only sent/queued count toward daily nudge cap");

  store.recordNudge("paseo:s1.hold", {
    status: "blocked",
    detail: "Previous delivery and its one status check are both unconfirmed; held, no automatic resend",
    at: new Date(NOW - 3 * HOUR).toISOString()
  });
  const runningMap = new Map([["paseo:s1.hold", { key: "paseo:s1.hold", agentStatus: "running", state: "running" }]]);
  assert.deepEqual(store.retryUndelivered(NOW, { threadsByKey: runningMap }), [], "running session keeps unconfirmed hold");
  const idleMap = new Map([["paseo:s1.hold", { key: "paseo:s1.hold", agentStatus: "idle", state: "stopped", meta: {} }]]);
  assert.deepEqual(store.retryUndelivered(NOW, { threadsByKey: idleMap }), ["paseo:s1.hold"], "idle session with no active turn expires stale unconfirmed hold");
});

test("6. Honest 4-stage portfolio (idle stage, muted & pr-not-ready excluded from blocked), defaults, and coding routes graceful remote-offline fallback", async (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  assert.match(pkg.version, /^0\.0\.\d+$/);
  assert.ok(Number(pkg.version.split(".")[2]) >= 145);
  assert.equal(DEFAULTS.maxSendsPerTick, 12);
  const prefs = defaultPreferences({});
  assert.equal(prefs.defaultPermittedNudges, "resume_owner");
  assert.deepEqual(prefs.autoSlices, { in_scope_test_fix: "auto", pr_review_followup: "auto", lockfile_rebase: "auto" });
  assert.equal(prefs.mergePolicy, "manual_confirm");
  assert.equal(resolveFleetConfig({ OPENAGI_PASEO_MANAGE_REMOTE: "false" }).paseo.manageRemoteHosts, false);

  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    muted: { "paseo:s1.muted_infra": new Date(NOW + HOUR).toISOString() },
    organization: {
      projects: [
        { name: "Amplemarket", pinned: true, approvedDone: false },
        { name: "BuildBetter", pinned: true, repo: "buildbetter-app/buildbetter" }
      ]
    },
    snapshot: {
      at: new Date(NOW).toISOString(),
      threads: [
        { key: "paseo:s1.muted_infra", title: "Muted infra", repo: "buildbetter-app/buildbetter", state: "infra-blocked", reason: "old 503" },
        { key: "paseo:s1.pr_wip", title: "Routine PR", repo: "buildbetter-app/buildbetter", state: "pr-not-ready", reason: "draft" },
        { key: "paseo:s1.auto_retry", title: "Retrying 503", repo: "buildbetter-app/buildbetter", state: "infra-blocked", reason: "503", error: { kind: "overloaded" }, decision: { action: "wait", reason: "backing off" } }
      ]
    }
  });

  const amplemarket = portfolio.projects.find((p) => p.id === "amplemarket");
  assert.equal(amplemarket.stage, "idle", "quiet pinned project with 0 active agents/questions must be idle, NEVER waiting_on_you");
  assert.equal(amplemarket.stageReason, "Quiet — no active work or pending decisions");

  const bb = portfolio.projects.find((p) => p.id === "buildbetter");
  assert.equal(bb.counts.blocked, 1, "muted infra-blocked and routine pr-not-ready excluded from blocked");
  assert.equal(bb.counts.prNotReady, 1);
  assert.equal(bb.counts.agentWork, 1);
  assert.equal(bb.blockedItems[0].remediationStatus, "switching_model");
  assert.equal(bb.stage, "moving_forward", "auto-recovering blocker is moving_forward, not waiting_on_you");

  // Remote coding chat routes degrade gracefully instead of raw 503
  const dir = tmpDir(t, "openagi-remote-routes-");
  const store = new CodingStore({ dataDir: dir });
  const proj = store.upsertProject({ name: "RemoteProj", rootPath: "/remote/repo", hostNodeId: "mac-offline" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "mac-offline", cwd: "/remote/repo", branch: "main" });
  const remoteChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "mac-offline",
    title: "Remote chat",
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", hostNodeId: "mac-offline", provider: "codex", cwd: "/remote/repo" },
    provider: "codex"
  });
  const handle = createCodingRoute({ store, localHostNodeId: "linux-hub", nodeDispatch: null });

  const verRes = await handle(
    "POST",
    `/coding/api/chats/${remoteChat.chatId}/verify-resumable`,
    new URL(`http://localhost/coding/api/chats/${remoteChat.chatId}/verify-resumable`)
  );
  assert.equal(verRes.status, 200, "verify-resumable must degrade gracefully instead of breaking chat opening with 503");
  assert.equal(verRes.body.resumable, false);
  assert.equal(verRes.body.remoteOffline, true);
  assert.equal(verRes.body.code, "remote_node_offline");

  const diffRes = await handle(
    "GET",
    `/coding/api/chats/${remoteChat.chatId}/diff`,
    new URL(`http://localhost/coding/api/chats/${remoteChat.chatId}/diff`)
  );
  assert.equal(diffRes.status, 503);
  assert.equal(diffRes.body.code, "remote_node_offline");
  assert.equal(diffRes.body.remoteOffline, true);
  assert.match(diffRes.body.error, /offline/i);
});
