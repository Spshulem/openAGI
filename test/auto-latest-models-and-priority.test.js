import test from "node:test";
import assert from "node:assert/strict";
import { selectBestPaseoModel, parseModelVersionScore } from "../src/fleet/paseo-delivery.js";
import {
  migrateClaudeDefault,
  migrateCodexDefault,
  resolvePriorityWithLiveCatalog
} from "../src/fleet/provider-priority.js";
import {
  clearModelFailureTelemetry,
  latestProxyModelsByProvider,
  pickHealthyProviderAndModel,
  recordModelTransientFailure
} from "../src/fleet/proxy-health.js";

test("selectBestPaseoModel always prefers newest flagship over heavily used older models and filters Opus 5.0 / 4.x", () => {
  const claudeEntry = {
    provider: "claude",
    models: [
      { id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true },
      { id: "claude-opus-5", label: "Opus 5" },
      { id: "claude-opus-4-7[1m]", label: "Opus 4.7 1M" },
      { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
      { id: "claude-opus-5-6", label: "Opus 5.6" }
    ]
  };
  const heavyOldUsage = new Map([
    ["claude/claude-opus-5-5", 500],
    ["claude-opus-5-5", 500],
    ["claude/claude-opus-5", 200],
    ["claude-opus-5", 200]
  ]);
  assert.equal(selectBestPaseoModel(claudeEntry, { usageCounts: heavyOldUsage }).id, "claude-opus-5-6");
  // Even if preferredModelId is pinned to stale 5.5, live 5.6 upgrades automatically unless allowOlderPreferred is true.
  assert.equal(selectBestPaseoModel(claudeEntry, { usageCounts: heavyOldUsage, preferredModelId: "claude-opus-5-5" }).id, "claude-opus-5-6");
  assert.equal(selectBestPaseoModel(claudeEntry, { usageCounts: heavyOldUsage, preferredModelId: "claude-opus-5-5", allowOlderPreferred: true }).id, "claude-opus-5-5");

  // Hard filter removes Opus 5.0 and 4.x when 5.5+ exists
  const only55And50 = {
    provider: "claude",
    models: [
      { id: "claude-opus-5", label: "Opus 5", isDefault: true },
      { id: "claude-opus-4-8", label: "Opus 4.8" },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5" }
    ]
  };
  assert.equal(selectBestPaseoModel(only55And50).id, "claude-sonnet-5-5");

  // Future release auto-wins with zero code changes
  const futureClaude = {
    provider: "claude",
    models: [
      { id: "claude-opus-5-6", label: "Opus 5.6", isDefault: true },
      { id: "claude-opus-5-7", label: "Opus 5.7" }
    ]
  };
  assert.equal(selectBestPaseoModel(futureClaude, { preferredModelId: "claude-opus-5-6" }).id, "claude-opus-5-7");
});

test("Codex ranking puts astra above sol and newest version above heavy historical usage", () => {
  assert.ok(parseModelVersionScore("gpt-6.3-astra", "codex") > parseModelVersionScore("gpt-6.3-sol", "codex"));
  assert.ok(parseModelVersionScore("gpt-6.3-astra", "codex") > parseModelVersionScore("gpt-6.2-sol", "codex"));
  const codexEntry = {
    provider: "codex",
    models: [
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
      { id: "gpt-6.4-astra", label: "GPT-6.4 Astra" }
    ]
  };
  const heavyOld = new Map([["codex/gpt-6.1-sol", 900], ["codex/gpt-6.2-sol", 500]]);
  assert.equal(selectBestPaseoModel(codexEntry, { usageCounts: heavyOld, preferredModelId: "gpt-6.3-astra" }).id, "gpt-6.4-astra");
});

test("migrateClaudeDefault, migrateCodexDefault, and resolvePriorityWithLiveCatalog auto-upgrade buckets", () => {
  assert.equal(migrateClaudeDefault("claude-opus-5"), "claude-opus-5-6");
  assert.equal(migrateClaudeDefault("claude-opus-5-0"), "claude-opus-5-6");
  assert.equal(migrateClaudeDefault("claude-opus-5-5"), "claude-opus-5-6");
  assert.equal(migrateClaudeDefault("claude-opus-4-7[1m]"), "claude-opus-5-6");
  assert.equal(migrateClaudeDefault("claude-sonnet-5-5"), "claude-sonnet-5-5");

  assert.equal(migrateCodexDefault("gpt-6.1-sol"), "gpt-6.3-astra");
  assert.equal(migrateCodexDefault("gpt-6-astra"), "gpt-6.3-astra");
  assert.equal(migrateCodexDefault("gpt-5.6-sol"), "gpt-6.3-astra");
  assert.equal(migrateCodexDefault("gpt-6.2-sol"), "gpt-6.2-sol");

  const resolved = resolvePriorityWithLiveCatalog(
    { providerPriority: [{ provider: "codex", model: "gpt-6.3-astra" }, { provider: "claude", model: "claude-opus-5-6" }] },
    { codex: "gpt-6.4-astra", claude: "claude-opus-5-7" }
  );
  assert.deepEqual(resolved, [
    { provider: "codex", model: "gpt-6.4-astra" },
    { provider: "claude", model: "claude-opus-5-7" }
  ]);
});

test("latestProxyModelsByProvider and degradation penalties pick newest healthy models", () => {
  clearModelFailureTelemetry();
  const proxyHealth = {
    checked: true,
    providerModels: {
      claude: ["claude-opus-5", "claude-opus-5-5", "claude-opus-5-6", "claude-opus-5-7", "claude-sonnet-5-6"],
      codex: ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.4-astra", "gpt-image-2"]
    }
  };
  assert.deepEqual(latestProxyModelsByProvider(proxyHealth), {
    codex: "gpt-6.4-astra",
    claude: "claude-opus-5-7"
  });

  // 2 transient failures on gpt-6.4-astra demote it below healthy gpt-6.3-astra
  const now = Date.now();
  recordModelTransientFailure("codex", "gpt-6.4-astra", "overloaded", now);
  recordModelTransientFailure("codex", "gpt-6.4-astra", "overloaded", now);
  const picked = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-7",
    proxyHealth,
    allowedProviders: ["codex"],
    forceCrossProvider: true,
    now
  });
  assert.equal(picked.provider, "codex");
  assert.equal(picked.model, "gpt-6.3-astra");
  clearModelFailureTelemetry();
});
