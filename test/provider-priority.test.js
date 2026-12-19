import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PASEO_MODELS,
  applyPreferencePatch,
  defaultPreferences,
  normalizePreferences
} from "../src/fleet/preferences.js";
import {
  DEFAULT_PROVIDER_PRIORITY,
  pickPriorityEntry,
  planSwitchBack,
  priorityModelFor,
  priorityOrder
} from "../src/fleet/provider-priority.js";
import { pickHealthyProviderAndModel } from "../src/fleet/proxy-health.js";
import { failoverPaseoSessionProvider } from "../src/fleet/paseo-delivery.js";
import { resolvePaseoAgentConfig } from "../src/fleet/coordinator.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";

const DEFAULT_ORDER = ["codex", "claude", "antigravity"];

test("defaults: codex gpt-6.3-astra, then claude opus, then antigravity neon", () => {
  const prefs = defaultPreferences({});
  assert.deepEqual(prefs.providerPriority, DEFAULT_PROVIDER_PRIORITY.map((e) => ({ ...e })));
  assert.deepEqual(priorityOrder(prefs), DEFAULT_ORDER);
  assert.equal(prefs.defaultModels.codex, "gpt-6.3-astra");
  assert.equal(DEFAULT_PASEO_MODELS.antigravity, "gemini-4-neon");
  assert.equal(prefs.paseoFailoverOwner, "auto-resume");
  assert.equal(prefs.providerSwitchBackDwellMinutes, 20);
  assert.deepEqual(normalizePreferences(null).providerPriority, prefs.providerPriority);
});

test("normalisation: drops unknown/duplicate providers, fills models, mirrors defaultModels", () => {
  const prefs = normalizePreferences({
    providerPriority: [
      { provider: "claude", model: "claude-sonnet-5-5" },
      "codex/gpt-6.3-astra",
      { provider: "claude", model: "dup" },
      { provider: "bogus", model: "x" },
      { provider: "antigravity" }
    ],
    paseoFailoverOwner: "nonsense",
    providerSwitchBackDwellMinutes: 99999
  });
  assert.deepEqual(prefs.providerPriority, [
    { provider: "claude", model: "claude-sonnet-5-5" },
    { provider: "codex", model: "gpt-6.3-astra" },
    { provider: "antigravity", model: "gemini-4-neon" }
  ]);
  assert.equal(prefs.defaultModels.claude, "claude-sonnet-5-5");
  assert.equal(prefs.paseoFailoverOwner, "auto-resume");
  assert.equal(prefs.providerSwitchBackDwellMinutes, 1440);
  // Invalid list falls back to the default order; legacy defaultModels still applies.
  const legacy = normalizePreferences({ providerPriority: "x", defaultModels: { codex: "gpt-6.2-sol" } });
  assert.deepEqual(priorityOrder(legacy), DEFAULT_ORDER);
  assert.equal(priorityModelFor(legacy, "codex"), "gpt-6.2-sol");
});

test("applyPreferencePatch: priority, owner, dwell, defaultProvider and defaultModel stay in step", () => {
  let prefs = applyPreferencePatch(null, {
    providerPriority: [{ provider: "claude", model: "claude-opus-5-5" }, { provider: "codex", model: "gpt-6.3-astra" }],
    paseoFailoverOwner: "openagi",
    providerSwitchBackDwellMinutes: 5
  });
  assert.deepEqual(priorityOrder(prefs), ["claude", "codex"]);
  assert.equal(prefs.paseoFailoverOwner, "openagi");
  assert.equal(prefs.providerSwitchBackDwellMinutes, 5);
  prefs = applyPreferencePatch(prefs, { defaultProvider: "codex" });
  assert.deepEqual(priorityOrder(prefs), ["codex", "claude"]);
  prefs = applyPreferencePatch(prefs, { defaultModels: { codex: "gpt-6.4-x" } });
  assert.equal(priorityModelFor(prefs, "codex"), "gpt-6.4-x");
  prefs = applyPreferencePatch(prefs, { providerPriority: null, paseoFailoverOwner: "bad" });
  assert.deepEqual(priorityOrder(prefs), DEFAULT_ORDER);
  assert.equal(prefs.paseoFailoverOwner, "openagi");
});

test("one order everywhere: proxy-health, paseo failover and new-chat resolution follow providerPriority", async () => {
  const prefs = applyPreferencePatch(null, {
    providerPriority: [{ provider: "antigravity" }, { provider: "claude" }, { provider: "codex" }]
  });
  const health = { checked: false, availableProviders: new Set(), providerModels: {} };
  // Proxy-health cross-provider pick follows the list (codex failed -> antigravity first).
  const picked = pickHealthyProviderAndModel({ failedProvider: "codex", failedModel: "gpt-6.3-astra", proxyHealth: health, preferences: prefs, forceCrossProvider: true });
  assert.equal(picked.provider, "antigravity");
  assert.equal(picked.model, "gemini-4-neon");
  // Default order, codex exhausted -> claude, then antigravity once claude is skipped too.
  const dflt = defaultPreferences({});
  assert.equal(pickHealthyProviderAndModel({ failedProvider: "codex", proxyHealth: health, preferences: dflt, forceCrossProvider: true }).provider, "claude");
  assert.equal(pickHealthyProviderAndModel({ failedProvider: "codex", proxyHealth: health, preferences: dflt, forceCrossProvider: true, exhaustedProviders: ["claude"] }).provider, "antigravity");

  // New chat: first non-exhausted entry, models from the list (discovery-less fallback).
  const api = { providers: {} };
  const flagship = applyPreferencePatch(null, { smartModelRouting: false });
  const cfg = await resolvePaseoAgentConfig(api, "/tmp", { preferences: flagship, prompt: "x", exhaustedProviders: ["codex"] });
  assert.equal(cfg.provider, "claude/claude-opus-5-5");
  const cfg2 = await resolvePaseoAgentConfig(api, "/tmp", { preferences: dflt, prompt: "x" });
  assert.equal(cfg2.provider, "codex/gpt-6.3-astra");
  assert.equal(pickPriorityEntry(dflt, { unavailable: ["codex", "claude", "antigravity"] }).provider, "codex");

  // A live Claude catalog may no longer advertise the configured Opus alias.
  // An explicit request for that alias must resolve to the provider's
  // supported model instead of sending a known-bad route.
  const claudeCatalogApi = {
    providers: {
      waitForReady: async () => ({ entries: [{ provider: "claude", status: "ready", models: [{ id: "claude-sonnet-5-5" }] }] })
    },
    agents: { list: async () => ({ entries: [] }) }
  };
  const supported = await resolvePaseoAgentConfig(claudeCatalogApi, "/tmp", {
    provider: "claude",
    model: "claude-opus-5-5",
    preferences: dflt,
    prompt: "x"
  });
  assert.equal(supported.provider, "claude/claude-sonnet-5-5");

  // Paseo failover from codex: alternates ordered by priority (claude before antigravity).
  const agent = { id: "ag1", status: "error", cwd: "/tmp/w", title: "t", provider: "codex", model: "gpt-6.3-astra", labels: {} };
  const created = [];
  const api2 = {
    agents: {
      ref: () => ({ current: () => agent, refresh: async () => ({ agent }), timeline: { refetch: async () => ({ entries: [] }) } }),
      list: async () => ({ entries: [{ agent }] }),
      create: async (req) => { created.push(req.config.provider); return { id: "ag2" }; }
    },
    providers: {
      waitForReady: async () => ({ entries: [
        { provider: "antigravity", status: "ready", models: [{ id: "gemini-4-neon" }] },
        { provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5" }] }
      ] })
    }
  };
  const factory = () => ({
    ...api2, info: { serverId: "s" }, connect: async () => {}, close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "s" }, hosts: [{ serverId: "s", enabled: true, status: "online" }] }), client: async () => api2 }
  });
  const res = await failoverPaseoSessionProvider({
    config: { paseo: { enabled: true } },
    thread: { key: "paseo:s.ag1", kind: "paseo", id: "ag1", title: "t", meta: { serverId: "s", provider: "codex" }, error: { text: "usage limit" } },
    reason: "usage limit reached", preferences: dflt, factory, ownerApproved: true
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.toProvider, "claude");
  assert.deepEqual(created, ["claude/claude-opus-5-5"]);
});

test("paseoFailoverOwner=auto-resume: automatic Paseo switches are skipped, manual ones are not", async () => {
  const mk = (owner) => ({
    store: { preferences: () => applyPreferencePatch(null, { paseoFailoverOwner: owner }) },
    lastThreads: new Map(), knownThreads: new Map(),
    ownerDirective: () => null
  });
  const key = "paseo:srv.ag1";
  const auto = await FleetSupervisor.prototype.switchPaseoProvider.call(mk("auto-resume"), key, { reason: "usage limit" });
  assert.equal(auto.ok, false);
  assert.equal(auto.status, "skipped");
  assert.equal(auto.skippedByOwner, true);
  // Manual, respawnSleeping, or owner=openagi proceeds past the gate (and then stops on the fake supervisor, not on ownership).
  for (const [owner, opts] of [["auto-resume", { manual: true }], ["auto-resume", { respawnSleeping: true }], ["openagi", {}]]) {
    let past = false;
    const self = mk(owner);
    Object.defineProperty(self.store, "openQuestions", { get() { past = true; return () => { throw new Error("past-gate"); }; } });
    await assert.rejects(FleetSupervisor.prototype.switchPaseoProvider.call(self, key, opts), /past-gate/);
    assert.equal(past, true);
  }
});

test("native chats switch back to the higher-priority provider after recovery and dwell", async () => {
  const dflt = defaultPreferences({});
  const now = 1_000_000_000_000;
  const held = planSwitchBack({ preferences: dflt, currentProvider: "claude", unavailable: [], switchedAtMs: now - 5 * 60_000, now });
  assert.deepEqual(held, { target: null, wait: true });
  const stillOut = planSwitchBack({ preferences: dflt, currentProvider: "claude", unavailable: ["codex"], switchedAtMs: now - 60 * 60_000, now });
  assert.equal(stillOut.target, null);
  const back = planSwitchBack({ preferences: dflt, currentProvider: "antigravity", unavailable: ["codex"], switchedAtMs: now - 60 * 60_000, now });
  assert.deepEqual(back.target, { provider: "claude", model: "claude-opus-5-5" });

  const chat = {
    chatId: "c1", provider: "claude", model: "claude-opus-5-5", executionState: "direct_owned",
    executionBinding: { runner: "direct", provider: "claude", model: "claude-opus-5-5" },
    metadata: { failoverFromProvider: "codex", providerSwitchedAt: new Date(Date.now() - 60 * 60_000).toISOString() }
  };
  const events = [];
  let exhausted = ["codex"];
  const store = {
    readEvents: () => ({ events: [{ type: "message", role: "user", text: "hello", seq: 1 }], hasMore: false }),
    appendEvent: async (_id, ev) => { events.push(ev); },
    updateChat: (_id, patch) => { Object.assign(chat, patch); return chat; }
  };
  const router = new CodingWriteRouter({
    store, leaseManager: {}, getPreferences: () => dflt, readExhaustedProviders: () => exhausted
  });
  assert.equal(await router._maybeSwitchBack(chat, "r1"), null, "codex still exhausted");
  exhausted = [];
  const moved = await router._maybeSwitchBack(chat, "r2");
  assert.equal(moved.toProvider, "codex");
  assert.equal(chat.provider, "codex");
  assert.equal(chat.model, "gpt-6.3-astra");
  assert.equal(chat.executionBinding.provider, "codex");
  assert.equal(events[0].type, "failover_handoff");
  // Just moved: dwell holds it, and a chat with no switch history is never moved.
  assert.equal(await router._maybeSwitchBack({ ...chat, provider: "claude" }, "r3"), null);
  const explicit = { ...chat, provider: "claude", metadata: {} };
  assert.equal(await router._maybeSwitchBack(explicit, "r4"), null);
});
