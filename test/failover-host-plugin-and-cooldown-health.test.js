import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  POOL_COOLDOWN_ERROR_RE,
  clearProviderCooldown,
  clearProxyHealthCache,
  getCoolingProviders,
  getProviderCooldown,
  isRateLimitOrCooldownError,
  parseRetryAfterMs,
  pickHealthyProviderAndModel,
  recordModelTransientFailure,
  recordProviderCooldown
} from "../src/fleet/proxy-health.js";
import {
  clearLoadBalancerStatusCache,
  collectLoadBalancerStatus,
  readExhaustedLoadBalancerProviders
} from "../src/fleet/lb-status.js";
import { checkPaseoAutoResumeActive, clearPaseoAutoResumeCache } from "../src/fleet/paseo-delivery.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { applyPreferencePatch } from "../src/fleet/preferences.js";

function makeTempDir(t, prefix = "openagi-failover-health-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("parseRetryAfterMs extracts durations and Retry-After seconds with cap", () => {
  assert.equal(parseRetryAfterMs("All credentials cooling down (retry after 2h44m41s)"), (2 * 3600 + 44 * 60 + 41) * 1000);
  assert.equal(parseRetryAfterMs("Please try again in 45m"), 45 * 60 * 1000);
  assert.equal(parseRetryAfterMs("cooldown for 30s"), 30 * 1000);
  assert.equal(parseRetryAfterMs("HTTP 429 Retry-After: 120"), 120 * 1000);
  assert.equal(parseRetryAfterMs("All credentials cooling down (retry after 12h)"), 6 * 3600 * 1000);
  assert.equal(parseRetryAfterMs("Please wait a moment, retry after 2h"), 2 * 3600 * 1000);
  assert.equal(parseRetryAfterMs("No duration here, waited 99 problems", 12345), 12345);
});

test("provider cooldowns skip cooling providers in pickHealthyProviderAndModel even when listed in /v1/models", (t) => {
  clearProxyHealthCache();
  t.after(() => clearProxyHealthCache());

  const now = 1_750_000_000_000;
  // Ordinary overload telemetry does not mark the whole provider as cooling down.
  recordModelTransientFailure("claude", "claude-opus-5-6", "overloaded", now);
  assert.deepEqual(getCoolingProviders(now), []);

  // Rate-limit / cooldown telemetry records a provider-level cooldown.
  recordModelTransientFailure("claude", "claude-opus-5-6", "rate_limit", now, {
    message: "All credentials for model claude-opus-5-6 are cooling down (retry after 30m)"
  });
  assert.deepEqual(getCoolingProviders(now), ["claude"]);
  assert.equal(getProviderCooldown("claude", now)?.until, now + 30 * 60_000);

  const proxyHealth = {
    checked: true,
    providerModels: {
      claude: ["claude-opus-5-6", "claude-sonnet-5-6"],
      codex: ["gpt-6.3-astra"]
    }
  };
  const prefs = applyPreferencePatch(null, { providerPriority: ["claude", "codex", "antigravity"] });

  // While Claude is cooling down, failover must cross straight to Codex even though
  // /v1/models still advertises both Claude models.
  const picked = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-6",
    proxyHealth,
    preferences: prefs,
    now: now + 60_000
  });
  assert.deepEqual(picked, { provider: "codex", model: "gpt-6.3-astra", sameProvider: false });

  // Once the cooldown expires, Claude is eligible again.
  assert.deepEqual(getCoolingProviders(now + 31 * 60_000), []);
  const recovered = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-6",
    proxyHealth,
    preferences: prefs,
    now: now + 31 * 60_000
  });
  assert.equal(recovered?.provider, "claude");
  assert.equal(recovered?.sameProvider, true);

  // Explicit clear works immediately.
  recordProviderCooldown("codex", { retryAfterMs: 60_000, now });
  assert.deepEqual(getCoolingProviders(now), ["codex"]);
  clearProviderCooldown("codex");
  assert.deepEqual(getCoolingProviders(now), []);
});

test("lb-status merges active provider cooldowns into exhausted list and downgrades cached status", async (t) => {
  clearLoadBalancerStatusCache();
  t.after(() => clearLoadBalancerStatusCache());

  const homeDir = makeTempDir(t);
  const now = 1_750_000_000_000;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "claude-opus-5-6" }, { id: "gpt-6.3-astra" }] })
  });
  const env = { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318", PATH: "" };

  // Warm both caches cleanly before recording cooldown.
  const initialExhausted = await readExhaustedLoadBalancerProviders({ homeDir, now, forceRefresh: true });
  assert.deepEqual(initialExhausted, []);
  const initialStatus = await collectLoadBalancerStatus({
    homeDir,
    env,
    now,
    forceRefresh: true,
    fetchImpl,
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 })
  });
  const initialClaude = initialStatus.providers.find((p) => p.id === "claude");
  assert.equal(initialClaude.status, "healthy");
  assert.equal(initialClaude.coolingDown, undefined);

  // Recording a cooldown must surface immediately even on cache hits.
  recordProviderCooldown("claude", { retryAfterMs: 10_000, reason: "rate_limit", now: now + 1_000 });
  const exhaustedDuringCooldown = await readExhaustedLoadBalancerProviders({ homeDir, now: now + 2_000 });
  assert.deepEqual(exhaustedDuringCooldown, ["claude"]);

  const cooledStatus = await collectLoadBalancerStatus({
    homeDir,
    env,
    now: now + 2_000,
    fetchImpl,
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 })
  });
  const cooledClaude = cooledStatus.providers.find((p) => p.id === "claude");
  assert.equal(cooledClaude.status, "degraded");
  assert.equal(cooledClaude.coolingDown, true);
  assert.equal(cooledClaude.cooldownUntil, new Date(now + 11_000).toISOString());
  assert.equal(cooledClaude.nextResetAt, new Date(now + 11_000).toISOString());

  // After expiry (still within the 15s status cache TTL), overlay clears automatically.
  const afterExpiry = await collectLoadBalancerStatus({
    homeDir,
    env,
    now: now + 12_000,
    fetchImpl,
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 })
  });
  const recoveredClaude = afterExpiry.providers.find((p) => p.id === "claude");
  assert.equal(recoveredClaude.status, "healthy");
  assert.equal(recoveredClaude.coolingDown, undefined);
});

test("checkPaseoAutoResumeActive inspects plugin state per host and fails closed when unavailable", async () => {
  clearPaseoAutoResumeCache();
  const config = { paseo: { enabled: true, url: "ws://127.0.0.1:1" } };

  const makeFactory = ({ selfId = "srv_local", remoteClients = {}, localPlugins, listError = null, hasHostsList = true } = {}) => () => ({
    connect: async () => {},
    close: async () => {},
    getLastServerInfoMessage: () => ({ serverId: selfId }),
    ...(localPlugins !== undefined ? {
      listPlugins: async () => {
        if (listError) throw listError;
        return localPlugins;
      }
    } : {}),
    ...(hasHostsList ? {
      hosts: {
        list: async () => ({
          self: { serverId: selfId },
          hosts: Object.keys(remoteClients).map((id) => ({ serverId: id, enabled: true, status: "online" }))
        }),
        client: async (id) => remoteClients[id]
      }
    } : {})
  });

  // Local running -> active: true
  const running = await checkPaseoAutoResumeActive({
    config,
    serverId: "srv_local",
    factory: makeFactory({ localPlugins: [{ id: "auto-resume", enabled: true, status: "running" }] })
  });
  assert.equal(running.active, true);

  // Local missing / disabled / failed -> active: false
  for (const localPlugins of [
    [],
    [{ id: "auto-resume", enabled: false, status: "running" }],
    [{ id: "auto-resume", enabled: true, status: "failed" }]
  ]) {
    const res = await checkPaseoAutoResumeActive({ config, serverId: "srv_local", factory: makeFactory({ localPlugins }) });
    assert.equal(res.active, false);
  }

  // Remote host missing listPlugins -> active: null (fail closed)
  const remoteNoApi = await checkPaseoAutoResumeActive({
    config,
    serverId: "srv_remote",
    factory: makeFactory({ localPlugins: [], remoteClients: { srv_remote: {} } })
  });
  assert.equal(remoteNoApi.active, null);

  // Remote host with auto-resume disabled -> active: false
  const remoteDisabled = await checkPaseoAutoResumeActive({
    config,
    serverId: "srv_remote",
    factory: makeFactory({
      localPlugins: [{ id: "auto-resume", enabled: true, status: "running" }],
      remoteClients: { srv_remote: { listPlugins: async () => [{ id: "auto-resume", enabled: false, status: "disabled" }] } }
    })
  });
  assert.equal(remoteDisabled.active, false);

  // Mismatched host without hosts.list -> active: null (never misreport local plugin state as remote)
  const mismatch = await checkPaseoAutoResumeActive({
    config,
    serverId: "srv_remote",
    factory: makeFactory({ hasHostsList: false, localPlugins: [] })
  });
  assert.equal(mismatch.active, null);

  // Error thrown -> active: null
  const errored = await checkPaseoAutoResumeActive({
    config,
    serverId: "srv_local",
    factory: makeFactory({ localPlugins: [], listError: new Error("socket closed") })
  });
  assert.equal(errored.active, null);
});

test("switchPaseoProvider only yields to auto-resume when host does not confirm it inactive", async () => {
  const key = "paseo:srv_remote.ag1";
  const mk = (active) => ({
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1" } },
    deps: { checkPaseoAutoResumeActive: async () => ({ active, detail: `state=${active}` }) },
    store: { preferences: () => applyPreferencePatch(null, { paseoFailoverOwner: "auto-resume" }) },
    lastThreads: new Map(),
    knownThreads: new Map(),
    ownerDirective: () => null
  });

  for (const active of [true, null]) {
    const res = await FleetSupervisor.prototype.switchPaseoProvider.call(mk(active), key, { reason: "usage limit" });
    assert.equal(res.ok, false);
    assert.equal(res.status, "skipped");
    assert.equal(res.skippedByOwner, true);
  }

  let past = false;
  const self = mk(false);
  Object.defineProperty(self.store, "openQuestions", {
    get() {
      past = true;
      return () => { throw new Error("past-gate"); };
    }
  });
  await assert.rejects(FleetSupervisor.prototype.switchPaseoProvider.call(self, key, { reason: "usage limit" }), /past-gate/);
  assert.equal(past, true);
});

test("supervisor.act records local dotted-model pooled cooldowns and ignores remote host cooldowns", async (t) => {
  clearProxyHealthCache();
  t.after(() => clearProxyHealthCache());

  const localMsg = "Request rejected (429) · All credentials for model gpt-6.3-astra are cooling down (retry after 2h)";
  const remoteMsg = "Request rejected (429) · All credentials for model claude-opus-5.6 are cooling down (retry after 2h)";
  assert.equal(isRateLimitOrCooldownError(localMsg), true);
  assert.equal(POOL_COOLDOWN_ERROR_RE.test(localMsg), true);
  assert.equal(isRateLimitOrCooldownError(remoteMsg), true);
  assert.equal(POOL_COOLDOWN_ERROR_RE.test(remoteMsg), true);

  const now = 1_750_000_000_000;
  const nowIso = new Date(now).toISOString();
  const dataDir = makeTempDir(t, "openagi-sup-cooldown-");
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1" } },
    deps: {
      checkPaseoAutoResumeActive: async () => ({ active: true, detail: "running" })
    }
  });
  t.after(() => sup.stop?.());

  const localThread = {
    key: "paseo:srv_local.ag_codex",
    kind: "paseo",
    id: "ag_codex",
    title: "Local Codex job",
    agentStatus: "error",
    lastActivityAt: nowIso,
    lastAgentAt: nowIso,
    error: { kind: "usage-limit", text: localMsg, at: nowIso },
    meta: { serverId: "srv_local", isLocalHost: true, provider: "codex", model: "gpt-6.3-astra" }
  };
  const remoteThread = {
    key: "paseo:srv_remote.ag_claude",
    kind: "paseo",
    id: "ag_claude",
    title: "Remote Claude job",
    agentStatus: "error",
    lastActivityAt: nowIso,
    lastAgentAt: nowIso,
    error: { kind: "usage-limit", text: remoteMsg, at: nowIso },
    meta: { serverId: "srv_remote", isLocalHost: false, provider: "claude", model: "claude-opus-5.6" }
  };

  await sup.act([], {
    mode: "auto",
    config: sup.config,
    manager: null,
    items: [
      { thread: localThread, classified: { state: "infra-blocked", infraKind: "usage-limit", reason: localMsg }, pr: null },
      { thread: remoteThread, classified: { state: "infra-blocked", infraKind: "usage-limit", reason: remoteMsg }, pr: null }
    ],
    prs: new Map(),
    byKey: new Map([
      [localThread.key, localThread],
      [remoteThread.key, remoteThread]
    ]),
    started: now,
    skipReview: true
  });

  assert.deepEqual(getCoolingProviders(now), ["codex"]);
  assert.equal(getProviderCooldown("codex", now)?.until, now + 2 * 3600_000);
  assert.equal(getProviderCooldown("claude", now), null);
});
