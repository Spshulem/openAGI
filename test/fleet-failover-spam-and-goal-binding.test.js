import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetStore } from "../src/fleet/store.js";
import { failoverPaseoSessionProvider } from "../src/fleet/paseo-delivery.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { GoalContractStore } from "../src/fleet/goal-contract.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks } from "../src/fleet/playbooks.js";
import { DEFAULTS } from "../src/fleet/contracts.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";

function makeTempDir(t, prefix = "openagi-v101-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePaseoFactory(fakeApi, serverId = "srv1") {
  return () => ({
    info: { serverId },
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId }, hosts: [{ serverId, enabled: true, status: "online" }] }),
      client: async () => fakeApi
    },
    agents: fakeApi.agents,
    providers: fakeApi.providers
  });
}

test("store failoverChainInfo and unavailableModelsByProvider track ancestors and host broken routes", (t) => {
  const dir = makeTempDir(t);
  let nowMs = Date.parse("2026-12-06T03:00:00Z");
  const store = new FleetStore({ dir, now: () => nowMs });

  store.recordProviderFailover("paseo:srv1.a1", {
    newKey: "paseo:srv1.a2",
    failureSig: "sig1",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    toProvider: "claude",
    toModel: "claude-sonnet-5-5",
    errorKind: "model-limit"
  });
  nowMs += 60_000;
  store.recordProviderFailover("paseo:srv1.a2", {
    newKey: "paseo:srv1.a3",
    failureSig: "sig2",
    fromProvider: "claude",
    fromModel: "claude-sonnet-5-5",
    toProvider: "codex",
    toModel: "gpt-6.2-sol",
    errorKind: "model-limit"
  });

  const info2 = store.failoverChainInfo("paseo:srv1.a2");
  assert.equal(info2.recentHops, 1);
  assert.equal(info2.sameProviderHops, 1);
  assert.equal(info2.triedProviders.has("claude"), true);
  assert.deepEqual(info2.triedModelsByProvider.claude.sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);

  const info3 = store.failoverChainInfo("paseo:srv1.a3");
  assert.equal(info3.recentHops, 2);
  assert.equal(info3.sameProviderHops, 1);
  assert.equal(info3.triedProviders.has("codex"), true);

  store.recordUnavailableModelRoute("srv1", "claude", "claude-opus-5-5", { ttlMs: 30 * 60_000, reason: "unknown provider for model claude-opus-5-5" });
  store.recordUnavailableModelRoute("srv1", "claude", "claude-sonnet-5-5", { ttlMs: 30 * 60_000, reason: "unknown provider for model claude-sonnet-5-5" });
  assert.deepEqual(store.unavailableModelsByProvider("srv1").claude.sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(store.unavailableModelsByProvider("srv2"), {});

  nowMs += 31 * 60_000;
  assert.deepEqual(store.unavailableModelsByProvider("srv1"), {});
});

test("failoverPaseoSessionProvider skips excluded/unavailable models and crosses to healthy alternate provider instead of ping-ponging", async () => {
  const createdCalls = [];
  const fakeAgents = [
    {
      id: "a2",
      cwd: "/repo/buildbetter",
      title: "ZeroShot desktop and CLI",
      provider: "claude",
      model: "claude-sonnet-5-5",
      status: "error",
      createdAt: "2026-12-06T02:58:00Z",
      updatedAt: "2026-12-06T02:59:00Z"
    }
  ];
  const fakeApi = {
    agents: {
      ref(id) {
        const agent = fakeAgents.find((a) => a.id === id);
        return {
          refresh: async () => ({ agent }),
          current: () => agent,
          timeline: { refetch: async () => ({ entries: [] }) }
        };
      },
      list: async () => ({ entries: fakeAgents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      create: async (payload) => {
        createdCalls.push(payload);
        return { id: "a3", current: () => ({ id: "a3", status: "running", provider: "codex", model: "gpt-6.2-sol" }) };
      },
      update: async () => ({})
    },
    providers: {
      waitForReady: async () => ({
        entries: [
          {
            provider: "claude",
            status: "ready",
            models: [
              { id: "claude-opus-5-5", isDefault: true },
              { id: "claude-sonnet-5-5" }
            ],
            modes: [{ id: "bypassPermissions" }]
          },
          {
            provider: "codex",
            status: "ready",
            models: [{ id: "gpt-6.2-sol", isDefault: true }],
            modes: [{ id: "full-access" }]
          }
        ]
      })
    }
  };

  const res = await failoverPaseoSessionProvider({
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    thread: {
      key: "paseo:srv1.a2",
      kind: "paseo",
      id: "a2",
      title: "ZeroShot desktop and CLI",
      meta: { serverId: "srv1", provider: "claude", model: "claude-sonnet-5-5", paseoCwd: "/repo/buildbetter" },
      error: { kind: "model-limit", text: "API Error: 400 unknown provider for model claude-sonnet-5-5", at: "2026-12-06T02:59:00Z" }
    },
    reason: "blocked: model-limit (400 unknown provider for model claude-sonnet-5-5)",
    excludeModelIds: ["claude-opus-5-5", "claude-sonnet-5-5"],
    unavailableModelsByProvider: { claude: ["claude-opus-5-5", "claude-sonnet-5-5"] },
    allowSameProvider: false,
    factory: makePaseoFactory(fakeApi, "srv1")
  });

  assert.equal(res.ok, true);
  assert.equal(res.toProvider, "codex");
  assert.equal(res.toModel, "gpt-6.2-sol");
  assert.equal(createdCalls.length, 1);
  assert.equal(createdCalls[0].config.provider, "codex/gpt-6.2-sol");
});

test("failoverPaseoSessionProvider also skips host-unavailable models when failing over to an alternate provider", async () => {
  const createdCalls = [];
  const fakeAgents = [
    {
      id: "c1",
      cwd: "/repo/buildbetter",
      title: "Codex task hitting quota",
      provider: "codex",
      model: "gpt-6.2-sol",
      status: "error",
      createdAt: "2026-12-06T02:50:00Z",
      updatedAt: "2026-12-06T02:59:00Z"
    }
  ];
  const fakeApi = {
    agents: {
      ref(id) {
        const agent = fakeAgents.find((a) => a.id === id);
        return {
          refresh: async () => ({ agent }),
          current: () => agent,
          timeline: { refetch: async () => ({ entries: [] }) }
        };
      },
      list: async () => ({ entries: fakeAgents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      create: async (payload) => {
        createdCalls.push(payload);
        return { id: "c2", current: () => ({ id: "c2", status: "running", provider: "antigravity", model: "gemini-4-neon" }) };
      },
      update: async () => ({})
    },
    providers: {
      waitForReady: async () => ({
        entries: [
          {
            provider: "claude",
            status: "ready",
            models: [
              { id: "claude-opus-5-5", isDefault: true },
              { id: "claude-sonnet-5-5" }
            ],
            modes: [{ id: "bypassPermissions" }]
          },
          {
            provider: "antigravity",
            status: "ready",
            models: [{ id: "gemini-4-neon", isDefault: true }],
            modes: [{ id: "full-access" }]
          }
        ]
      })
    }
  };

  const res = await failoverPaseoSessionProvider({
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    thread: {
      key: "paseo:srv1.c1",
      kind: "paseo",
      id: "c1",
      title: "Codex task hitting quota",
      meta: { serverId: "srv1", provider: "codex", model: "gpt-6.2-sol", paseoCwd: "/repo/buildbetter" },
      error: { kind: "usage-limit", text: "You've reached your weekly usage limit", at: "2026-12-06T02:59:00Z" }
    },
    reason: "usage limit",
    preferredProviders: ["claude", "antigravity", "codex"],
    unavailableModelsByProvider: { claude: ["claude-opus-5-5", "claude-sonnet-5-5"] },
    factory: makePaseoFactory(fakeApi, "srv1")
  });

  assert.equal(res.ok, true);
  assert.equal(res.toProvider, "antigravity");
  assert.equal(res.toModel, "gemini-4-neon");
  assert.equal(createdCalls[0].config.provider, "antigravity/gemini-4-neon");
});

test("ActiveWorkManager.findActiveGoalForThread never hijacks another session via shared PR ref and autoBindUnassignedGoals skips read-only/diagnostic chats", (t) => {
  const dir = makeTempDir(t);
  const aw = new ActiveWorkManager({ dir, now: () => Date.parse("2026-12-06T03:00:00Z") });

  aw.trackWork({
    goal: "For BuildBetter Ask BoB model selection: implement user-selectable models",
    prRef: "buildbetter-app/buildbetter#7913",
    repo: "buildbetter-app/buildbetter",
    threadKey: "paseo:srv1.owner-a"
  });
  aw.trackWork({
    goal: "Spencer requests new versions of all current BuildBetter marketing website videos",
    repo: "buildbetter-app/bb-website",
    project: "buildbetter"
  });

  assert.ok(aw.findActiveGoalForThread("paseo:srv1.owner-a", "buildbetter-app/buildbetter#7913"));
  assert.equal(aw.findActiveGoalForThread("paseo:srv1.unrelated-b", "buildbetter-app/buildbetter#7913"), null);

  aw.trackWork({
    goal: "Unowned PR goal",
    prRef: "buildbetter-app/buildbetter#9999",
    repo: "buildbetter-app/buildbetter"
  });
  assert.equal(aw.findActiveGoalForThread("paseo:srv1.unrelated-b", "buildbetter-app/buildbetter#9999")?.goal, "Unowned PR goal");

  const bound = aw.autoBindUnassignedGoals([
    {
      key: "paseo:srv1.readonly-inv",
      title: "Inventory the native Paseo review queue (read-only)",
      repo: "buildbetter-app/bb-website",
      workspace: "buildbetter",
      lastActivityAt: "2026-12-06T02:55:00Z"
    }
  ]);
  assert.equal(bound.length, 0);
});

test("GoalContractStore prevents read-only and committee diagnosis chats from escalating to ship_and_qa / deploy approval", (t) => {
  const dir = makeTempDir(t);
  const store = new GoalContractStore({ dir, now: () => Date.parse("2026-12-06T03:00:00Z") });

  const thread = {
    key: "paseo:srv1.inv1",
    title: "Inventory the native Paseo review queue (read-only)",
    repo: "buildbetter-app/docs",
    meta: {
      conversation: [
        { role: "user", text: "Inventory the native Paseo review queue without making changes.", at: "2026-12-06T02:00:00Z" },
        { role: "assistant", text: "Done — here is the read-only inventory.", at: "2026-12-06T02:05:00Z" }
      ]
    }
  };
  const contract = store.syncThread(thread, {
    activeGoal: {
      goal: "Ship and deploy new BuildBetter marketing website videos and run QA"
    }
  });
  assert.equal(contract.workflowKind, "research_report");
  assert.equal(contract.reportOnly, true);
  assert.equal(contract.requiresShipping, false);

  const committeeThread = {
    key: "paseo:srv1.comm1",
    title: "[Committee] Catalyst composer input diagnosis",
    repo: "buildbetter-app/buildbetter",
    meta: {
      conversation: [
        { role: "user", text: "Diagnose why Catalyst composer input drops keystrokes.", at: "2026-12-06T02:00:00Z" }
      ]
    }
  };
  const commContract = store.syncThread(committeeThread, {
    activeGoal: {
      goal: "Verify, merge, and deploy the exact BoB Canvas fix"
    }
  });
  assert.equal(commContract.workflowKind, "research_report");
  assert.equal(commContract.reportOnly, true);
  assert.equal(commContract.requiresShipping, false);
});

test("FleetSupervisor auto-failover stops after 2 hops in 6h instead of spawning infinite chats", async (t) => {
  const dataDir = makeTempDir(t);
  const nowMs = Date.now() - 60_000;
  const nowIso = new Date(nowMs).toISOString();
  const prevIso = new Date(nowMs - 120_000).toISOString();
  let createCount = 0;

  const thread = paseoThread(
    {
      id: "hop3",
      status: "error",
      cwd: "/repo/bb",
      title: "ZeroShot",
      provider: "claude",
      model: "claude-opus-5-5",
      lastError: "API Error: 400 unknown provider for model claude-opus-5-5",
      updatedAt: nowIso,
      requiresAttention: true,
      attentionReason: "error"
    },
    "srv1",
    [
      { item: { type: "user_message", text: "Continue ZeroShot work" }, timestamp: prevIso },
      { item: { type: "assistant_message", text: "[System Error] API Error: 400 unknown provider for model claude-opus-5-5" }, timestamp: nowIso }
    ],
    true
  );

  const classified = classifyThread(thread, { pr: null, infra: null, now: nowMs });
  const decision = decideThread(classified, thread, {
    mode: "auto",
    config: { mode: "auto", selfSessionIds: [], limits: { ...DEFAULTS } },
    playbooks: loadPlaybooks(),
    now: nowMs + 60_000,
    delivery: { mode: "cli", ready: true }
  });

  const fakeApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { id: "hop3", cwd: "/repo/bb", provider: "claude", model: "claude-opus-5-5", title: "ZeroShot" } }),
        current: () => ({ id: "hop3", cwd: "/repo/bb", provider: "claude", model: "claude-opus-5-5", title: "ZeroShot" }),
        timeline: { refetch: async () => ({ entries: [] }) }
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      create: async () => { createCount += 1; return { id: "hop4" }; },
      update: async () => ({})
    },
    providers: {
      waitForReady: async () => ({
        entries: [
          { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", isDefault: true }], modes: [{ id: "full-access" }] }
        ]
      })
    }
  };

  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    now: () => nowMs + 60_000,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    deps: { paseoFactory: makePaseoFactory(fakeApi, "srv1") }
  });
  // These tests cover OpenAGI-owned Paseo failover (the default owner is the auto-resume plugin).
  sup.store.savePreferences({ ...sup.store.preferences(), paseoFailoverOwner: "openagi" });
  t.after(() => sup.stop?.());
  sup.lastThreads.set(thread.key, thread);

  sup.store.recordProviderFailover("paseo:srv1.hop1", {
    newKey: "paseo:srv1.hop2",
    failureSig: "sig1",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    toProvider: "claude",
    toModel: "claude-sonnet-5-5"
  });
  sup.store.recordProviderFailover("paseo:srv1.hop2", {
    newKey: "paseo:srv1.hop3",
    failureSig: "sig2",
    fromProvider: "claude",
    fromModel: "claude-sonnet-5-5",
    toProvider: "claude",
    toModel: "claude-opus-5-5"
  });

  await sup.act([decision], {
    mode: "auto",
    byKey: new Map([[thread.key, thread]]),
    manager: null,
    started: nowMs + 60_000,
    config: sup.config,
    items: [{ thread, classified, pr: null }],
    prs: new Map()
  });

  assert.equal(createCount, 0, "must not create a 3rd failover continuation within 6h");
  assert.ok(sup.store.unavailableModelsByProvider("srv1").claude.includes("claude-opus-5-5"));

  // Codex P2 #2: once the owner explicitly approves continuing ("keep going"),
  // the hop cap must honor the owner-approved intent instead of re-holding.
  sup.store.setFailoverIntent(thread.key, { status: "owner-approved", detail: "owner clicked keep going" });
  await sup.act([decision], {
    mode: "auto",
    byKey: new Map([[thread.key, thread]]),
    manager: null,
    started: nowMs + 120_000,
    config: sup.config,
    items: [{ thread, classified, pr: null }],
    prs: new Map()
  });
  assert.equal(createCount, 1, "owner-approved failover must bypass the automatic 2-hop cap");
});

test("historical model errors do not refresh or re-blacklist unavailable model routes after TTL expiry", async (t) => {
  const dataDir = makeTempDir(t);
  const fiveDaysAgoIso = "2026-12-01T03:00:00.000Z";
  const nowMs = Date.parse("2026-12-06T03:00:00.000Z");

  const staleThread = paseoThread(
    {
      id: "stale_err",
      status: "error",
      cwd: "/repo/bb",
      title: "Old error session",
      provider: "claude",
      model: "claude-opus-5-5",
      lastError: "API Error: 400 unknown provider for model claude-opus-5-5",
      updatedAt: fiveDaysAgoIso,
      requiresAttention: true,
      attentionReason: "error"
    },
    "srv1",
    [
      { item: { type: "user_message", text: "Do old work" }, timestamp: fiveDaysAgoIso },
      { item: { type: "assistant_message", text: "[System Error] API Error: 400 unknown provider for model claude-opus-5-5" }, timestamp: fiveDaysAgoIso }
    ],
    true
  );

  const classified = classifyThread(staleThread, { pr: null, infra: null, now: nowMs });
  const decision = decideThread(classified, staleThread, {
    mode: "auto",
    config: { mode: "auto", selfSessionIds: [], limits: { ...DEFAULTS } },
    playbooks: loadPlaybooks(),
    now: nowMs,
    delivery: { mode: "cli", ready: true }
  });

  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    now: () => nowMs,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } }
  });
  t.after(() => sup.stop?.());
  sup.lastThreads.set(staleThread.key, staleThread);

  await sup.act([decision], {
    mode: "auto",
    byKey: new Map([[staleThread.key, staleThread]]),
    manager: null,
    started: nowMs,
    config: sup.config,
    items: [{ thread: staleThread, classified, pr: null }],
    prs: new Map()
  });

  assert.deepEqual(sup.store.unavailableModelsByProvider("srv1"), {});
});

test("GoalContractStore preserves explicit owner shipping promotion on a diagnostic-titled thread after the approval scrolls out of history", (t) => {
  const dir = makeTempDir(t);
  const store = new GoalContractStore({ dir, now: () => Date.parse("2026-12-06T03:00:00Z") });

  const initialThread = {
    key: "paseo:srv1.comm_promoted",
    title: "[Committee] Catalyst composer input diagnosis",
    repo: "buildbetter-app/buildbetter",
    meta: {
      conversation: [
        { role: "user", text: "Diagnose the composer input issue, then ship and deploy the fix to staging and run QA.", at: "2026-12-06T02:00:00Z" },
        { role: "assistant", text: "On it.", at: "2026-12-06T02:05:00Z" }
      ]
    }
  };
  const first = store.syncThread(initialThread, {});
  assert.equal(first.workflowKind, "ship_and_qa");
  assert.equal(first.ownerExplicitlyRequestedShipping, true);
  assert.equal(first.requiresShipping, true);

  // Later conversation tail no longer contains the original shipping prompt
  const laterThread = {
    key: "paseo:srv1.comm_promoted",
    title: "[Committee] Catalyst composer input diagnosis",
    repo: "buildbetter-app/buildbetter",
    meta: {
      conversation: [
        { role: "user", text: "Looks good, keep going.", at: "2026-12-06T02:45:00Z" },
        { role: "assistant", text: "Tests passed, PR updated.", at: "2026-12-06T02:50:00Z" }
      ]
    }
  };
  const second = store.syncThread(laterThread, {});
  assert.equal(second.workflowKind, "ship_and_qa");
  assert.equal(second.reportOnly, false);
  assert.equal(second.requiresShipping, true);
  assert.equal(second.ownerExplicitlyRequestedShipping, true);
});

test("GoalContractStore clears title-imposed reportOnly when owner later promotes a diagnostic-titled thread to shipping, while preserving explicit owner report-only scope", (t) => {
  const dir = makeTempDir(t);
  const store = new GoalContractStore({ dir, now: () => Date.parse("2026-12-06T03:00:00Z") });

  // Sync #1: diagnostic title without shipping -> title-locked reportOnly
  const t1 = {
    key: "paseo:srv1.comm_promote_later",
    title: "[Committee] Catalyst composer input diagnosis",
    repo: "buildbetter-app/buildbetter",
    meta: {
      conversation: [
        { role: "user", text: "Diagnose why Catalyst composer input drops keystrokes.", at: "2026-12-06T02:00:00Z" }
      ]
    }
  };
  const c1 = store.syncThread(t1, {});
  assert.equal(c1.workflowKind, "research_report");
  assert.equal(c1.reportOnly, true);
  assert.equal(c1.titleLockedReadOnly, true);
  assert.equal(c1.ownerReportOnly, false);

  // Sync #2: owner promotes thread to shipping -> clears title-imposed reportOnly cleanly
  const t2 = {
    ...t1,
    lastUserAt: "2026-12-06T02:20:00Z",
    meta: {
      conversation: [
        { role: "user", text: "Diagnose why Catalyst composer input drops keystrokes.", at: "2026-12-06T02:00:00Z" },
        { role: "user", text: "Deploy it to staging and run QA.", at: "2026-12-06T02:20:00Z" }
      ]
    }
  };
  const c2 = store.syncThread(t2, {});
  assert.equal(c2.workflowKind, "ship_and_qa");
  assert.equal(c2.requiresShipping, true);
  assert.equal(c2.reportOnly, false);
  assert.equal(c2.deployRevoked, false);
  assert.equal(c2.titleLockedReadOnly, false);

  // Explicit owner-imposed report-only restriction must STILL survive even if shipping is mentioned
  const t3 = {
    key: "paseo:srv1.comm_owner_ro",
    title: "[Committee] Catalyst composer input diagnosis",
    repo: "buildbetter-app/buildbetter",
    meta: {
      conversation: [
        { role: "user", text: "Report only — do not edit any files, just diagnose.", at: "2026-12-06T02:00:00Z" }
      ]
    }
  };
  const c3 = store.syncThread(t3, {});
  assert.equal(c3.ownerReportOnly, true);
  assert.equal(c3.reportOnly, true);
});

test("same-PR open question dedupe resolves duplicate ready/completed, completed+actionable, and agent-ask+agent-card", async (t) => {
  const dir = makeTempDir(t);
  let nowMs = Date.parse("2026-12-20T06:00:00Z");
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: { mode: "observe", github: { enabled: false }, paseo: { enabled: false }, review: { enabled: false }, judge: { enabled: false } },
    now: () => nowMs
  });
  const s = supervisor.store;

  // 1. Two ready cards on same PR -> keep newer
  const rOld = s.upsertQuestion({ dedupeKey: "ready:skills26:old", kind: "ready", threadKey: "paseo:s.1", prRef: "buildbetter-app/skills#26", title: "skills #26 old" });
  nowMs += 60_000;
  const rNew = s.upsertQuestion({ dedupeKey: "ready:skills26:new", kind: "ready", threadKey: "paseo:s.2", prRef: "buildbetter-app/skills#26", title: "skills #26 new" });

  // 2. Two completed cards on same PR -> keep newer
  const cOld = s.upsertQuestion({ dedupeKey: "done:td41:old", kind: "completed", threadKey: "paseo:s.3", prRef: "Spshulem/titan-defense#41", title: "td #41 old" });
  nowMs += 60_000;
  const cNew = s.upsertQuestion({ dedupeKey: "done:td41:new", kind: "completed", threadKey: "paseo:s.4", prRef: "Spshulem/titan-defense#41", title: "td #41 new" });

  // 3. completed + agent-ask on same PR -> drop completed
  const compWithAsk = s.upsertQuestion({ dedupeKey: "done:bb12453", kind: "completed", threadKey: "paseo:s.5", prRef: "buildbetter-app/buildbetter#12453", title: "finished" });
  const askWithComp = s.upsertQuestion({ dedupeKey: "ask:bb12453", kind: "agent-ask", threadKey: "paseo:s.6", prRef: "buildbetter-app/buildbetter#12453", title: "deploy and QA?" });

  // 4. agent-ask + agent-card on same PR -> keep agent-card
  const askWithCard = s.upsertQuestion({ dedupeKey: "ask:bb11889", kind: "agent-ask", threadKey: "paseo:s.7", prRef: "buildbetter-app/buildbetter#11889", title: "merge now?" });
  const cardWithAsk = s.upsertQuestion({ dedupeKey: "card:bb11889", kind: "agent-card", threadKey: "paseo:s.8", prRef: "buildbetter-app/buildbetter#11889", title: "UI evidence (2 open)" });

  await supervisor.act([], {
    mode: "observe",
    byKey: new Map(),
    manager: null,
    started: nowMs,
    config: supervisor.config,
    prs: new Map(),
    items: [],
    unknownPrefixes: ["paseo:"]
  });

  const openIds = new Set(s.openQuestions().map((q) => q.id));
  assert.equal(openIds.has(rOld.id), false);
  assert.match(s.question(rOld.id).resolveReason, /newer merge-ready card/);
  assert.equal(openIds.has(rNew.id), true);
  assert.equal(openIds.has(cOld.id), false);
  assert.match(s.question(cOld.id).resolveReason, /newer completion notice/);
  assert.equal(openIds.has(cNew.id), true);
  assert.equal(openIds.has(compWithAsk.id), false);
  assert.match(s.question(compWithAsk.id).resolveReason, /open actionable card/);
  assert.equal(openIds.has(askWithComp.id), true);
  assert.equal(openIds.has(askWithCard.id), false);
  assert.match(s.question(askWithCard.id).resolveReason, /structured agent-card/);
  assert.equal(openIds.has(cardWithAsk.id), true);
});
