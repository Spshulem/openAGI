import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BudgetGuard } from "../src/budget-guard.js";
import { CreditLedger } from "../src/credit-ledger.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { isMainDataRoute } from "../src/main-data-router.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry } from "../src/node-registry.js";
import { createPaseoSource } from "../src/fleet/sources/paseo.js";
import { failoverPaseoSessionProvider } from "../src/fleet/paseo-delivery.js";
import { deriveProjectInfo } from "../src/fleet/coordinator.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";

test("BudgetGuard prices gpt-6.2-sol accurately and supports live daily limit + same-day top-up", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "budget-topup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = new CreditLedger({ storePath: path.join(dir, "ledger.jsonl") });
  const guard = new BudgetGuard({ storePath: path.join(dir, "usage.json"), dailyUsdLimit: 10, ledger });

  assert.deepEqual(guard.priceFor("gpt-6.2-sol"), { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 });
  assert.deepEqual(guard.priceFor("gpt-6.2-sol-2026-11"), { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 });

  guard.recordUsd(10.05, "gpt-6.2-sol", { channel: "supervisor" });
  assert.equal(guard.status().exceeded, true);
  assert.throws(() => guard.check(), { code: "BUDGET_EXCEEDED" });

  // One-tap +$10 for today unblocks check() immediately without changing base dailyUsdLimit
  const afterBonus = guard.addBonusToday(10);
  assert.equal(afterBonus.dailyUsdLimit, 10);
  assert.equal(afterBonus.bonusUsdToday, 10);
  assert.equal(afterBonus.effectiveLimitUsd, 20);
  assert.equal(afterBonus.exceeded, false);
  assert.equal(Number(afterBonus.remainingUsd.toFixed(2)), 9.95);
  assert.doesNotThrow(() => guard.check());

  // Reloading from disk preserves today's bonus
  const reloaded = new BudgetGuard({ storePath: path.join(dir, "usage.json"), dailyUsdLimit: 10, ledger });
  assert.equal(reloaded.status().bonusUsdToday, 10);
  assert.doesNotThrow(() => reloaded.check());

  // Permanent daily limit change updates effectiveLimitUsd immediately
  const afterLimit = reloaded.setDailyLimit(25);
  assert.equal(afterLimit.dailyUsdLimit, 25);
  assert.equal(afterLimit.effectiveLimitUsd, 35);

  const afterClear = reloaded.clearBonusToday();
  assert.equal(afterClear.bonusUsdToday, 0);
  assert.equal(afterClear.effectiveLimitUsd, 25);
});

test("GET /budget and POST /budget are mobile-scoped, main-routed, update live runtime, and persist .env", async (t) => {
  assert.equal(isMobileRouteAllowed("GET", "/budget"), true);
  assert.equal(isMobileRouteAllowed("POST", "/budget"), true);
  assert.equal(isMainDataRoute("GET", "/budget"), true);
  assert.equal(isMainDataRoute("POST", "/budget"), true);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "budget-http-"));
  const prevDataDir = process.env.OPENAGI_DATA_DIR;
  const prevLimit = process.env.OPENAGI_DAILY_USD_LIMIT;
  const prevTz = process.env.OPENAGI_TIMEZONE;
  process.env.OPENAGI_DATA_DIR = dataDir;
  process.env.OPENAGI_DAILY_USD_LIMIT = "10";
  delete process.env.OPENAGI_TIMEZONE;

  let app;
  let runtime;
  t.after(async () => {
    if (app?.close) await app.close();
    for (const store of [runtime?.observations, runtime?.vectorStore, runtime?.sessionIndex]) store?.db?.close();
    if (prevDataDir === undefined) delete process.env.OPENAGI_DATA_DIR;
    else process.env.OPENAGI_DATA_DIR = prevDataDir;
    if (prevLimit === undefined) delete process.env.OPENAGI_DAILY_USD_LIMIT;
    else process.env.OPENAGI_DAILY_USD_LIMIT = prevLimit;
    if (prevTz === undefined) delete process.env.OPENAGI_TIMEZONE;
    else process.env.OPENAGI_TIMEZONE = prevTz;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  runtime = createDurableRuntime({
    dataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  runtime.budget.recordUsd(10.2, "gpt-6.2-sol");
  const registry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  const nodeId = "mobile:budget-phone-test";
  const mobileToken = "m".repeat(43);
  registry.enroll(nodeId, mobileToken, { platform: "mobile", name: "Peri" });

  app = createHostedInterface(runtime, {
    dataDir,
    nodeRegistry: registry,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: "test-owner-token-budget-12345",
    nodeControlEnabled: false
  });
  const { url: baseUrl } = await app.listen();
  const headers = {
    authorization: `Bearer ${mobileToken}`,
    "x-openagi-node-id": nodeId,
    "content-type": "application/json"
  };

  const initial = await fetch(`${baseUrl}/budget`, { headers }).then((r) => r.json());
  assert.equal(initial.exceeded, true);
  assert.equal(initial.dailyUsdLimit, 10);

  const original = runtime.agentHost.modelProvider;
  runtime.agentHost.modelProvider = { primary: { name: "codex-cli" } };
  const subscription = await fetch(`${baseUrl}/budget`, { headers }).then(response => response.json());
  assert.equal(subscription.exceeded, false);
  assert.equal(subscription.appliesToChat, false);
  assert.equal(subscription.apiBudgetExceeded, true);
  assert.equal(subscription.spentUsd, initial.spentUsd);
  const owner = { authorization: "Bearer test-owner-token-budget-12345" };
  const forwarded = await fetch(`${baseUrl}/budget`, {
    headers: { ...owner, "x-openagi-main-hop": "1" }
  }).then(response => response.json());
  assert.equal(forwarded.exceeded, false);
  assert.equal(forwarded.apiBudgetExceeded, true);
  const ledger = await fetch(`${baseUrl}/budget`, { headers: owner }).then(response => response.json());
  assert.equal(ledger.exceeded, true);
  assert.throws(() => runtime.budget.check(), { code: "BUDGET_EXCEEDED" });
  runtime.agentHost.modelProvider = original;

  const badRes = await fetch(`${baseUrl}/budget`, {
    method: "POST",
    headers,
    body: JSON.stringify({ dailyUsdLimit: -5 })
  });
  assert.equal(badRes.status, 400);

  const topupRes = await fetch(`${baseUrl}/budget`, {
    method: "POST",
    headers,
    body: JSON.stringify({ addUsdToday: 10 })
  });
  assert.equal(topupRes.status, 200);
  const topped = await topupRes.json();
  assert.equal(topped.exceeded, false);
  assert.equal(topped.bonusUsdToday, 10);
  assert.doesNotThrow(() => runtime.budget.check());

  const saveLimitRes = await fetch(`${baseUrl}/budget`, {
    method: "POST",
    headers,
    body: JSON.stringify({ dailyUsdLimit: 50, resetTodayBonus: true })
  });
  assert.equal(saveLimitRes.status, 200);
  const saved = await saveLimitRes.json();
  assert.equal(saved.dailyUsdLimit, 50);
  assert.equal(saved.bonusUsdToday, 0);
  const envRaw = fs.readFileSync(path.join(dataDir, ".env"), "utf8");
  assert.match(envRaw, /OPENAGI_DAILY_USD_LIMIT=50/);

  // Client X-OpenAGI-Timezone header syncs BudgetGuard timezone on GET /budget
  runtime.budget._explicitTimeZone = null;
  runtime.budget.timeZone = "UTC";
  const tzSyncRes = await fetch(`${baseUrl}/budget`, {
    headers: { ...headers, "x-openagi-timezone": "America/Los_Angeles" }
  }).then((r) => r.json());
  assert.equal(tzSyncRes.timeZone, "America/Los_Angeles");
  assert.equal(runtime.budget.timeZone, "America/Los_Angeles");

  // Explicit timeZone in POST /budget persists OPENAGI_TIMEZONE
  const explicitTzRes = await fetch(`${baseUrl}/budget`, {
    method: "POST",
    headers,
    body: JSON.stringify({ timeZone: "America/New_York" })
  }).then((r) => r.json());
  assert.equal(explicitTzRes.timeZone, "America/New_York");
  assert.match(fs.readFileSync(path.join(dataDir, ".env"), "utf8"), /OPENAGI_TIMEZONE=America\/New_York/);
});

test("BudgetGuard: a time zone chosen via setTimeZone() is explicit and survives restart against client header adoption", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "budget-tz-explicit-"));
  const prevTz = process.env.OPENAGI_TIMEZONE;
  const prevTz2 = process.env.OPENAGI_TIME_ZONE;
  delete process.env.OPENAGI_TIMEZONE;
  delete process.env.OPENAGI_TIME_ZONE;
  t.after(() => {
    if (prevTz === undefined) delete process.env.OPENAGI_TIMEZONE; else process.env.OPENAGI_TIMEZONE = prevTz;
    if (prevTz2 === undefined) delete process.env.OPENAGI_TIME_ZONE; else process.env.OPENAGI_TIME_ZONE = prevTz2;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const make = () => new BudgetGuard({
    storePath: path.join(dir, "usage.json"),
    dailyUsdLimit: 10,
    ledger: new CreditLedger({ storePath: path.join(dir, "ledger.jsonl") })
  });
  const guard = make();
  // Without an owner choice, a client header is still adopted.
  assert.equal(guard.adoptClientTimeZone("Europe/Berlin"), true);
  assert.equal(guard.timeZone, "Europe/Berlin");

  guard.setTimeZone("America/New_York");
  assert.equal(guard.adoptClientTimeZone("America/Los_Angeles"), false);
  assert.equal(guard.timeZone, "America/New_York");

  // Restart with no OPENAGI_TIMEZONE in the environment (e.g. .env unwritable).
  const reloaded = make();
  assert.equal(reloaded.timeZone, "America/New_York");
  assert.equal(reloaded.adoptClientTimeZone("America/Los_Angeles"), false);
  assert.equal(reloaded.timeZone, "America/New_York");
});

test("POST /budget keeps an explicit time zone against X-OpenAGI-Timezone and reports when .env cannot be saved", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "budget-persist-"));
  const prev = {};
  for (const key of ["OPENAGI_DATA_DIR", "OPENAGI_DAILY_USD_LIMIT", "OPENAGI_TIMEZONE", "OPENAGI_TIME_ZONE"]) prev[key] = process.env[key];
  process.env.OPENAGI_DATA_DIR = dataDir;
  process.env.OPENAGI_DAILY_USD_LIMIT = "10";
  delete process.env.OPENAGI_TIMEZONE;
  delete process.env.OPENAGI_TIME_ZONE;

  let app;
  let runtime;
  t.after(async () => {
    if (app?.close) await app.close();
    for (const store of [runtime?.observations, runtime?.vectorStore, runtime?.sessionIndex]) store?.db?.close();
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  runtime = createDurableRuntime({ dataDir, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  const authToken = "test-owner-token-budget-persist-1";
  app = createHostedInterface(runtime, { dataDir, host: "127.0.0.1", port: 0, tickerMs: 0, authToken, nodeControlEnabled: false });
  const { url: baseUrl } = await app.listen();
  const headers = { authorization: `Bearer ${authToken}`, "content-type": "application/json" };

  // Explicit selection, then a client in another zone polls /budget.
  const tzRes = await fetch(`${baseUrl}/budget`, { method: "POST", headers, body: JSON.stringify({ timeZone: "America/New_York" }) });
  assert.equal(tzRes.status, 200);
  assert.equal((await tzRes.json()).persisted, true);
  const polled = await fetch(`${baseUrl}/budget`, { headers: { ...headers, "x-openagi-timezone": "America/Los_Angeles" } }).then((r) => r.json());
  assert.equal(polled.timeZone, "America/New_York");
  assert.equal(runtime.budget.timeZone, "America/New_York");

  // Make .env unwritable (a directory in its place): the lowered cap applies
  // live, but the response must say it was not saved.
  fs.rmSync(path.join(dataDir, ".env"), { force: true });
  fs.mkdirSync(path.join(dataDir, ".env"));
  const lowerRes = await fetch(`${baseUrl}/budget`, { method: "POST", headers, body: JSON.stringify({ dailyUsdLimit: 2 }) });
  assert.equal(lowerRes.status, 200);
  const lowered = await lowerRes.json();
  assert.equal(lowered.dailyUsdLimit, 2);
  assert.equal(runtime.budget.dailyUsdLimit, 2);
  assert.equal(lowered.persisted, false);
  assert.deepEqual(lowered.notPersisted, ["OPENAGI_DAILY_USD_LIMIT"]);
  assert.equal(typeof lowered.persistenceError, "string");
  assert.match(lowered.warning, /not saved/);
});

test("Recent unarchived sleeping Paseo chats (status=closed) stay visible, retain open questions, and skip auto-nudges", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-sleeping-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const recentIso = new Date(Date.now() - 20 * 60_000).toISOString();
  const oldIso = new Date(Date.now() - 10 * 24 * 3600_000).toISOString();
  let chatStatus = "idle";
  const agents = [
    {
      id: "recent-sleeping",
      title: "Intruder Production Sync Follow-Through",
      get status() { return chatStatus; },
      updatedAt: recentIso,
      archivedAt: null,
      cwd: "/home/dev/paseo/worktrees/bbapp/intruder-sync",
      workspaceId: "wks_abc123",
      provider: "codex"
    },
    {
      id: "sleeping-wip",
      title: "WIP Bob Thread",
      status: "closed",
      updatedAt: recentIso,
      archivedAt: null,
      cwd: "/home/dev/paseo/worktrees/bob/wip",
      workspaceId: "wks_wip123",
      provider: "codex"
    },
    {
      id: "old-sleeping",
      title: "Ancient unloaded thread",
      status: "closed",
      updatedAt: oldIso,
      archivedAt: null,
      cwd: "/home/dev/paseo/worktrees/bbapp/ancient",
      workspaceId: "wks_def456",
      provider: "codex"
    },
    {
      id: "archived-recent",
      title: "Explicitly archived thread",
      status: "closed",
      updatedAt: recentIso,
      archivedAt: recentIso,
      cwd: "/home/dev/paseo/worktrees/bbapp/done",
      workspaceId: "wks_999999",
      provider: "codex"
    }
  ];

  const client = {
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }),
      client: async () => client
    },
    agents: {
      list: async () => ({
        entries: agents.filter((a) => !a.archivedAt).map((agent) => ({ agent: { ...agent, status: agent.status } })),
        pageInfo: { hasMore: false }
      }),
      ref: (id) => ({
        timeline: {
          refetch: async () => ({
            agent: { ...agents.find((a) => a.id === id), status: agents.find((a) => a.id === id).status },
            entries: id === "sleeping-wip"
              ? [
                  { timestamp: recentIso, item: { type: "user_message", text: "Keep going until all tests pass." } },
                  { timestamp: recentIso, item: { type: "assistant_message", text: "Next step: run the remaining integration tests." } }
                ]
              : [
                  { timestamp: recentIso, item: { type: "user_message", text: "Check Intruder sync." } },
                  { timestamp: recentIso, item: { type: "assistant_message", text: "Should I run the production migration?" } }
                ]
          })
        }
      })
    }
  };

  const source = createPaseoSource({ factory: () => client });
  // Simulate Paseo unloading the worker immediately (`status = "closed"`, `archivedAt = null`)
  chatStatus = "closed";
  const rows = await source({ paseo: { enabled: true, historyPerScan: 10 }, lookbackHours: 48 });
  const recentRow = rows.find((r) => r.id === "recent-sleeping");
  const oldRow = rows.find((r) => r.id === "old-sleeping");
  assert.equal(recentRow.excluded, null, "recent unarchived closed Paseo chat is scanned, not dropped");
  assert.equal(recentRow.agentStatus, "idle");
  assert.equal(recentRow.meta.paseoClosed, true);
  assert.match(recentRow.lastAgentText, /Should I run the production migration\?/);
  assert.equal(oldRow.excluded, "closed", "old closed Paseo chat outside lookback stays excluded");

  let deliverCalls = 0;
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: resolveFleetConfig({}, {
      enabled: true,
      mode: "auto",
      lookbackHours: 48,
      paseo: { enabled: true, only: true, historyPerScan: 10 },
      review: { enabled: false },
      storage: { enabled: false }
    }),
    deps: {
      listPaseoThreads: (cfg) => source(cfg),
      deliver: async () => { deliverCalls += 1; return { status: "sent", route: "paseo-send" }; },
      run: async () => ({ code: 1, stdout: "", stderr: "" })
    }
  });

  await sup.tick("scan-sleeping-1");
  const openQuestions = sup.store.openQuestions().filter((q) => q.threadKey === "paseo:srv_local.recent-sleeping");
  assert.equal(openQuestions.length, 1, "agent question in sleeping unarchived Paseo chat surfaces to Needs You");
  assert.equal(deliverCalls, 0, "automated background nudges never wake unloaded Paseo sessions");
});

test("deriveProjectInfo rejects opaque hex imported-history and codex-worktrees hashes", () => {
  const imported = deriveProjectInfo({
    cwd: "/home/dev/.paseo/imported-history/bff097fc034e75e02608",
    workspace: "wks_019a2233",
    projectName: "Imported history"
  });
  assert.equal(imported.name, "unknown");

  const codexRoot = deriveProjectInfo({
    cwd: "/Users/shooby/.paseo/codex-worktrees/6baf",
    workspace: "6baf"
  });
  assert.equal(codexRoot.name, "unknown");

  const realWord = deriveProjectInfo({
    cwd: "/Users/shooby/Dev/cafe",
    workspace: "cafe"
  });
  assert.equal(realWord.name, "cafe");
});

test("failoverPaseoSessionProvider with respawnSleeping keeps healthy same provider/model and reuses continuation", async () => {
  const created = [];
  const existingAgents = [
    {
      id: "sleeping-1",
      title: "Fix bb-recorder#472 CI",
      cwd: "/home/dev/Dev/bb-recorder",
      provider: "claude",
      model: "claude-opus-5-5",
      status: "closed",
      updatedAt: "2026-12-19T04:00:00.000Z"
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
        send: async () => { throw new Error("should not call ref.send on closed healthy respawn"); },
        applyConfig: async () => { throw new Error("should not mutate closed agent config"); },
        timeline: {
          refetch: async () => ({
            entries: [
              { item: { type: "user_message", text: "Fix the failing macOS check on PR #472." } },
              { item: { type: "assistant_message", text: "Running verification now." } }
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
          createdAt: "2026-12-19T05:00:00.000Z",
          updatedAt: "2026-12-19T05:00:00.000Z"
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
    key: "paseo:srv_local.sleeping-1",
    id: "sleeping-1",
    kind: "paseo",
    title: "Fix bb-recorder#472 CI",
    prRefs: ["buildbetter-app/bb-recorder#472"],
    lastAgentAt: "2026-12-19T04:00:00.000Z",
    error: null,
    meta: { serverId: "srv_local", paseoCwd: "/home/dev/Dev/bb-recorder", provider: "claude", model: "claude-opus-5-5", paseoClosed: true }
  };
  const cfg = { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws" } };

  const first = await failoverPaseoSessionProvider({
    config: cfg,
    thread,
    reason: "CI red on bb-recorder#472",
    factory: () => client,
    respawnSleeping: true
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.reused, undefined);
  assert.equal(first.toProvider, "claude");
  assert.equal(first.toModel, "claude-opus-5-5");
  assert.equal(created.length, 1);
  assert.match(created[0].prompt, /Continuing sleeping session/);
  assert.match(created[0].prompt, /before session slept:/);
  assert.doesNotMatch(created[0].prompt, /quota block/i);

  const second = await failoverPaseoSessionProvider({
    config: cfg,
    thread,
    reason: "CI red on bb-recorder#472",
    factory: () => client,
    respawnSleeping: true
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.reused, true);
  assert.equal(second.newKey, first.newKey);
  assert.equal(created.length, 1, "reuses existing same-provider continuation instead of duplicating");
});
