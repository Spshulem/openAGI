import test from "node:test";
import assert from "node:assert/strict";
import { resolveNativeAgentSettings, resolvePaseoAgentConfig } from "../src/fleet/coordinator.js";
import { defaultPreferences, normalizePreferences } from "../src/fleet/preferences.js";
import { pickHealthyProviderAndModel } from "../src/fleet/proxy-health.js";
import { DEFAULT_ANTHROPIC_MODEL } from "../src/model-router.js";
import { cliModelCatalog } from "../src/cli-model-catalog.js";

const opus = "claude-opus-5-6";
const old = "claude-opus-5-5";
const astra = "gpt-6.3-astra";
const models = { claude: [old, opus], codex: ["gpt-6.2-sol", astra] };
const entries = Object.entries(models).map(([provider, ids]) => ({
  provider, status: "ready", models: ids.map((id) => ({ id }))
}));
const api = { providers: { snapshot: async () => ({ entries }) } };
const preferences = defaultPreferences({});

test("installation and load balancer prefer Opus 5.6 and preserve 5.5", () => {
  assert.equal(DEFAULT_ANTHROPIC_MODEL, opus);
  assert.equal(normalizePreferences({ defaultModels: { claude: "Opus 5.5" } }).defaultModels.claude, opus);
  assert.equal(normalizePreferences({ providerPriority: ["claude/" + old] }).defaultModels.claude, opus);
  const catalog = cliModelCatalog("claude-cli", { env: {} });
  assert.equal(catalog.defaultModel, opus);
  assert.ok(catalog.models.some(m => m.id === old));
  const stale = resolveNativeAgentSettings({
    prompt: "Review a landing page", preferences, availableModels: [old]
  });
  assert.equal(stale.model, old);
  for (const ids of [[old, opus], [old]]) {
    const pick = pickHealthyProviderAndModel({
      failedProvider: "codex", failedModel: astra, preferences,
      proxyHealth: { checked: true, availableProviders: new Set(["claude"]), providerModels: { claude: ids } }
    });
    assert.equal(pick.model, ids.at(-1));
  }
});

test("the retired unversioned Opus 5 alias is never selected", () => {
  const ids = ["claude-opus-5", "claude-opus-5-5", "claude-opus-5-6"];
  const pick = pickHealthyProviderAndModel({
    failedProvider: "codex",
    failedModel: "gpt-6.3-astra",
    preferences,
    proxyHealth: { checked: true, availableProviders: new Set(["claude"]), providerModels: { claude: ids } }
  });
  assert.equal(pick.model, opus);
  const staleOnly = resolveNativeAgentSettings({ prompt: "review", preferences, availableModels: ["claude-opus-5"] });
  assert.notEqual(staleOnly.model, "claude-opus-5");
});

test("a retired Opus session request cannot exact-match a stale catalog entry", async () => {
  const retired = "claude-opus-5";
  for (const [ids, expected] of [
    [[retired, old, opus], opus],
    [[retired, "claude-sonnet-5-6", old], old],
    [[retired], opus],
    [[], opus]
  ]) {
    const entry = { provider: "claude", status: "ready", models: ids.map((id) => ({ id })) };
    const source = ids.length ? { providers: { snapshot: async () => ({ entries: [entry] }) } } : null;
    for (const request of [{ model: retired }, { provider: "claude/" + retired }]) {
      assert.equal(resolveNativeAgentSettings({ ...request, availableModels: ids }).model, expected);
      const route = await resolvePaseoAgentConfig(source, "/tmp", request);
      assert.equal(route.provider, "claude/" + expected);
      assert.equal(route.model, expected);
    }
  }
  const codexOnly = { providers: { snapshot: async () => ({ entries: entries.filter(e => e.provider === "codex") }) } };
  await assert.rejects(resolvePaseoAgentConfig(codexOnly, "/tmp", { model: retired }), /claude is unavailable/);
});

test("native and Paseo route by deliverable, retain overrides, and skip exhausted accounts", async () => {
  for (const [request, expected] of [
    [{ prompt: "iOS visual QA for the new screenshots" }, opus],
    [{ prompt: "Launch video creative" }, opus],
    [{ prompt: "Build a web landing page", provider: "auto" }, opus],
    [{ title: "Design the Android UI" }, opus],
    [{ prompt: "iOS sync logic" }, astra],
    [{ prompt: "mobile backend API" }, astra],
    [{ prompt: "Fix the web API" }, astra],
    [{ prompt: "SwiftUI layout" }, opus],
    [{ prompt: "infrastructure" }, astra],
    [{ prompt: "Design UI", model: astra }, astra],
    [{ prompt: "backend", provider: "claude/" + old }, old],
    [{ prompt: "Design UI", exhaustedProviders: ["claude"] }, astra],
    [{ provider: "claude", prompt: "short question" }, opus]
  ]) {
    const args = { preferences, ...request };
    const native = resolveNativeAgentSettings(args);
    assert.equal(native.model, expected, JSON.stringify(request));
    for (const source of [api, null]) {
      const cfg = await resolvePaseoAgentConfig(source, "/tmp", args);
      assert.equal(cfg.provider, native.provider + "/" + expected, JSON.stringify(request));
    }
  }
});
