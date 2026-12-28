import test from "node:test";
import assert from "node:assert/strict";
import { latestProxyModelsByProvider, pickHealthyProviderAndModel } from "../src/fleet/proxy-health.js";
import { parseModelVersionScore, selectBestPaseoModel } from "../src/fleet/paseo-delivery.js";
import { resolvePriorityWithLiveCatalog } from "../src/fleet/provider-priority.js";

const LIVE_CLAUDE_MODELS = [
  "claude-opus-4-1-20250805",
  "claude-3-7-sonnet-20250219",
  "claude-opus-4-5-20251101",
  "claude-opus-4-20250514",
  "claude-opus-4-7",
  "claude-haiku-4-5-20251001",
  "claude-3-5-haiku-20241022",
  "claude-fable-5-2",
  "claude-opus-5-6",
  "claude-sonnet-5-5-low",
  "claude-sonnet-5-6"
];

const LIVE_PROXY_HEALTH = {
  checked: true,
  availableModels: ["gpt-6.3-astra", ...LIVE_CLAUDE_MODELS],
  availableProviders: new Set(["codex", "claude"]),
  providerModels: {
    codex: ["gpt-6.3-astra", "gpt-6.2-astra"],
    claude: LIVE_CLAUDE_MODELS
  }
};

const PREFS = {
  defaultModels: { codex: "gpt-6.3-astra", claude: "claude-opus-5-6", antigravity: "gemini-4-neon" },
  providerPriority: [
    { provider: "codex", model: "gpt-6.3-astra" },
    { provider: "claude", model: "claude-opus-5-6" },
    { provider: "antigravity", model: "gemini-4-neon" }
  ]
};

test("latestProxyModelsByProvider ignores date stamps and picks claude-opus-5-6", () => {
  const latest = latestProxyModelsByProvider(LIVE_PROXY_HEALTH);
  assert.equal(latest.claude, "claude-opus-5-6");
  assert.equal(latest.codex, "gpt-6.3-astra");
});

test("pickHealthyProviderAndModel never fails over to deprecated Claude 3.x or 4.x snapshots", () => {
  const cross = pickHealthyProviderAndModel({
    failedProvider: "codex",
    failedModel: "gpt-6.3-astra",
    proxyHealth: LIVE_PROXY_HEALTH,
    preferences: PREFS,
    forceCrossProvider: true
  });
  assert.deepEqual(cross, { provider: "claude", model: "claude-opus-5-6", sameProvider: false });

  const sameProv = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-6",
    proxyHealth: LIVE_PROXY_HEALTH,
    preferences: PREFS
  });
  assert.deepEqual(sameProv, { provider: "claude", model: "claude-sonnet-5-6", sameProvider: true });
});

test("parseModelVersionScore and selectBestPaseoModel rank 5.6 above date-stamped 3.x/4.x", () => {
  assert.ok(parseModelVersionScore("claude-opus-5-6", "claude") > parseModelVersionScore("claude-sonnet-5-6", "claude"));
  assert.ok(parseModelVersionScore("claude-sonnet-5-6", "claude") > parseModelVersionScore("claude-opus-4-20250514", "claude"));
  assert.ok(parseModelVersionScore("claude-opus-4-20250514", "claude") > parseModelVersionScore("claude-3-7-sonnet-20250219", "claude"));
  assert.ok(parseModelVersionScore("claude-3-7-sonnet-20250219", "claude") > parseModelVersionScore("claude-3-5-haiku-20241022", "claude"));

  const picked = selectBestPaseoModel({
    provider: "claude",
    models: LIVE_CLAUDE_MODELS.map((id) => ({ id, label: id, isSelectable: true }))
  });
  assert.equal(picked?.id, "claude-opus-5-6");
});

test("resolvePriorityWithLiveCatalog never downgrades claude-opus-5-6 to date-stamped 3.x/4.x", () => {
  const latest = latestProxyModelsByProvider(LIVE_PROXY_HEALTH);
  const resolved = resolvePriorityWithLiveCatalog(PREFS, latest);
  const claudeEntry = resolved.find((e) => e.provider === "claude");
  assert.equal(claudeEntry?.model, "claude-opus-5-6");

  // Even if someone passes a bogus legacy candidate directly, 3-7-sonnet must NOT beat 5-6
  const direct = resolvePriorityWithLiveCatalog(PREFS, { claude: "claude-3-7-sonnet-20250219", codex: "gpt-6.3-astra" });
  assert.equal(direct.find((e) => e.provider === "claude")?.model, "claude-opus-5-6");

  const direct4 = resolvePriorityWithLiveCatalog(PREFS, { claude: "claude-opus-4-20250514", codex: "gpt-6.3-astra" });
  assert.equal(direct4.find((e) => e.provider === "claude")?.model, "claude-opus-5-6");

  const newer = resolvePriorityWithLiveCatalog(PREFS, { claude: "claude-opus-5-7", codex: "gpt-6.3-astra" });
  assert.equal(newer.find((e) => e.provider === "claude")?.model, "claude-opus-5-7");
});
