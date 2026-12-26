import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  clearLoadBalancerStatusCache,
  collectLoadBalancerStatus,
  readExhaustedLoadBalancerProviders
} from "../src/fleet/lb-status.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { REMOTE_LOAD_BALANCER_TIMEOUT_MS, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { isMainDataRoute } from "../src/main-data-router.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-lb-status-"));
  t.after(() => {
    clearLoadBalancerStatusCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("collectLoadBalancerStatus aggregates providers, quota-guard, proxy models, processes, and sessions with zero secrets leaked", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const now = Date.parse("2026-12-09T02:00:00.000Z");
  const futureSoonSec = Math.floor(Date.parse("2026-12-10T10:00:00.000Z") / 1000);
  const futureLaterSec = Math.floor(Date.parse("2026-12-12T10:00:00.000Z") / 1000);
  const pastSec = Math.floor(Date.parse("2026-12-01T10:00:00.000Z") / 1000);
  const codexResetSec = Math.floor(Date.parse("2026-12-11T05:00:00.000Z") / 1000);

  const FAKE_SECRETS = [
    "sk-ant-oat01-SUPER_SECRET_CLAUDE_ACCESS_TOKEN_1234567890",
    "sk-ant-ort01-SUPER_SECRET_CLAUDE_REFRESH_TOKEN_1234567890",
    "eyJhbGciOiJSUzI1NiJ9.FAKE_CODEX_ACCESS_TOKEN_PAYLOAD.SIG",
    "rt_SUPER_SECRET_CODEX_REFRESH_TOKEN_XYZ",
    "cpa-SECRET_PROXY_MGMT_KEY_999999",
    "sk-ant-api03-SETTINGS_SECRET_TOKEN_ABCDEF1234567890",
    "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD"
  ];

  // Config file that must be ignored as an auth account and never leaked
  writeJson(path.join(homeDir, ".config", "cliproxy-native", "client.json"), {
    base_url: "http://100.99.3.113:8318",
    api_key: FAKE_SECRETS[4],
    management_key: FAKE_SECRETS[4]
  });

  // Auth files in both cliproxy-native/auth/ and cliproxy-native/
  writeJson(path.join(homeDir, ".config", "cliproxy-native", "auth", "claude-support.json"), {
    type: "claude",
    email: "support@buildbetter.app",
    organization_name: "BuildBetter Inc",
    disabled: true,
    expired: "2026-12-09T09:00:00Z",
    last_refresh: "2026-12-09T01:00:00Z",
    access_token: FAKE_SECRETS[0],
    refresh_token: FAKE_SECRETS[1]
  });
  writeJson(path.join(homeDir, ".config", "cliproxy-native", "claude-admin.json"), {
    provider: "claude",
    email: "admin@buildbetter.app",
    organization_name: "BuildBetter Inc",
    disabled: true,
    access_token: FAKE_SECRETS[0],
    refresh_token: FAKE_SECRETS[1]
  });
  writeJson(path.join(homeDir, ".config", "cliproxy-native", "auth", "codex-pro.json"), {
    type: "codex",
    email: "spencer@buildbetter.ai",
    disabled: false,
    access_token: FAKE_SECRETS[2],
    refresh_token: FAKE_SECRETS[3]
  });
  writeJson(path.join(homeDir, ".config", "cliproxy-native", "auth", "codex-promax.json"), {
    type: "codex",
    email: "spencer@buildbetter.app",
    disabled: true,
    access_token: FAKE_SECRETS[2],
    refresh_token: FAKE_SECRETS[3]
  });

  // quota-guard.json with holds & rate-limit signals
  writeJson(path.join(homeDir, ".local", "state", "cliproxy-native", "quota-guard.json"), {
    checked_at: "2026-12-09T01:59:00Z",
    owned_holds: {
      "claude-support.json": {
        until: futureSoonSec,
        windows: [{ window: "7d", utilization: 1.0, limit: 1.0, until: futureSoonSec }]
      },
      "claude-stale-removed.json": {
        until: pastSec,
        windows: [{ window: "7d", utilization: 1.0, limit: 1.0, until: pastSec }]
      }
    },
    accounts: {
      "claude-support.json": {
        provider: "claude",
        disabled: true,
        guard_hold: {
          until: futureSoonSec,
          windows: [{ window: "7d", utilization: 1.0, limit: 1.0, until: futureSoonSec }]
        },
        signals: {
          "Anthropic-Ratelimit-Unified-7d-Utilization": "1.0",
          "Anthropic-Ratelimit-Unified-Overage-Disabled-Reason": "org_level_disabled",
          "Anthropic-Ratelimit-Unified-7d-Reset": String(futureSoonSec)
        }
      },
      "claude-admin.json": {
        provider: "claude",
        disabled: true,
        guard_hold: {
          until: futureLaterSec,
          windows: [{ window: "7d", utilization: 1.01, limit: 1.0, until: futureLaterSec }]
        },
        signals: {
          "Anthropic-Ratelimit-Unified-7d-Utilization": "1.01",
          "Anthropic-Ratelimit-Unified-Overage-Disabled-Reason": "out_of_credits"
        }
      },
      "codex-promax.json": {
        provider: "codex",
        disabled: true,
        guard_hold: {
          until: codexResetSec,
          windows: [{ window: "codex_primary", utilization: 0.99, limit: 0.99, until: codexResetSec }]
        },
        signals: {
          "X-Codex-Primary-Used-Percent": 99,
          "X-Codex-Primary-Reset-At": codexResetSec,
          "X-Codex-Primary-Window-Minutes": 10080
        }
      }
    }
  });

  // ~/.claude/settings.json with CLAUDE_CODE_SUBAGENT_MODEL + secret token that must NOT leak
  writeJson(path.join(homeDir, ".claude", "settings.json"), {
    env: {
      ANTHROPIC_AUTH_TOKEN: FAKE_SECRETS[5],
      CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-5"
    }
  });

  // Antigravity auth marker
  writeJson(path.join(homeDir, ".gemini", "oauth_creds.json"), {
    access_token: "SHOULD_NEVER_BE_READ"
  });

  // Fixture Claude session JSONL (includes system prompt to skip + secret to redact + usage)
  const claudeDir = path.join(homeDir, ".claude", "projects", "-home-dev-buildbetter");
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeFile = path.join(claudeDir, "sess-claude-heavy.jsonl");
  const claudeLines = [
    JSON.stringify({ type: "user", promptSource: "system", message: { role: "user", content: "<system-reminder>ignore me</system-reminder>" } }),
    JSON.stringify({
      type: "user",
      cwd: "/Users/shooby/Dev/buildbetter",
      message: {
        role: "user",
        content: `Fix auth token leak ${FAKE_SECRETS[6]} and speed up the load balancer status endpoint right away please`
      }
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        usage: {
          input_tokens: 1200,
          output_tokens: 50000,
          cache_creation_input_tokens: 1500000,
          cache_read_input_tokens: 40000000
        }
      }
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        usage: {
          input_tokens: 800,
          output_tokens: 25000,
          cache_creation_input_tokens: 500000,
          cache_read_input_tokens: 10000000
        }
      }
    })
  ];
  fs.writeFileSync(claudeFile, `${claudeLines.join("\n")}\n`, "utf8");
  const claudeMtime = new Date(now - 2 * 60 * 60 * 1000);
  fs.utimesSync(claudeFile, claudeMtime, claudeMtime);

  // Fixture large Codex session JSONL (~250KB padded middle to prove bounded 32KB head/tail slices!)
  const codexDir = path.join(homeDir, ".codex", "sessions", "2026", "12", "08");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexFile = path.join(codexDir, "rollout-2026-12-08-large.jsonl");
  const codexHead = [
    JSON.stringify({ type: "session_meta", payload: { id: "codex-big-1", cwd: "/Users/shooby/Dev/openagi" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "<environment_context>ctx</environment_context> ## My request for Codex: Optimize token burn reporting" }]
      }
    })
  ].join("\n") + "\n";

  // Put a bogus middle token_count line well past 32KB and well before last 32KB:
  // if the scanner ever read the whole file, it would see huge bogus middle noise.
  const fillerChunk = `${JSON.stringify({ type: "event_msg", payload: { type: "middle_noise", blob: "x".repeat(4000) } })}\n`;
  const middleFiller = fillerChunk.repeat(60); // ~240KB
  const codexTail = [
    JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 20000000,
            cached_input_tokens: 18000000,
            cache_write_input_tokens: 250000,
            output_tokens: 120000,
            total_tokens: 20120000
          }
        }
      }
    })
  ].join("\n") + "\n";

  fs.writeFileSync(codexFile, codexHead + middleFiller + codexTail, "utf8");
  const codexMtime = new Date(now - 60 * 60 * 1000);
  fs.utimesSync(codexFile, codexMtime, codexMtime);

  // Spy on fsp.open to assert bounded reads (<= 64KB total read on the ~250KB Codex file)
  let codexBytesRead = 0;
  const origOpen = fsp.open;
  t.mock.method(fsp, "open", async (filePath, ...rest) => {
    const fh = await origOpen(filePath, ...rest);
    if (String(filePath) === codexFile) {
      const origRead = fh.read.bind(fh);
      fh.read = async (...args) => {
        const res = await origRead(...args);
        codexBytesRead += res.bytesRead;
        return res;
      };
    }
    return fh;
  });

  // Mock proxy /v1/models
  let fetchCalls = 0;
  const fetchImpl = async (url) => {
    fetchCalls += 1;
    assert.equal(url, "http://100.99.3.113:8318/v1/models");
    return {
      ok: true,
      async json() {
        return {
          data: [
            { id: "gpt-6.2-sol" },
            { id: "gpt-6.1-sol" }
          ]
        };
      }
    };
  };

  const listProcesses = async () => [
    "ARGS",
    "/home/dev/.nvm/versions/node/v22/bin/claude --model=claude-opus-5-5",
    "/home/dev/.nvm/versions/node/v22/bin/claude --resume=abc",
    "/home/dev/.paseo/bin/codex app-server",
    "/home/dev/.paseo/bin/codex app-server",
    "/home/dev/.paseo/bin/codex app-server",
    "/home/dev/.ccodex/vendor/bin/codex-code-mode-host",
    "/home/dev/.local/bin/agy acp",
    "rg claude codex agy"
  ];

  const env = {
    ANTHROPIC_BASE_URL: "http://100.99.3.113:8318",
    ANTHROPIC_API_KEY: FAKE_SECRETS[4],
    PATH: ""
  };

  const result = await collectLoadBalancerStatus({
    env,
    homeDir,
    fetchImpl,
    preferences: { smartModelRouting: true },
    now,
    listProcesses
  });

  // Zero secrets anywhere in serialized output
  const serialized = JSON.stringify(result);
  for (const secret of FAKE_SECRETS) {
    assert.equal(serialized.includes(secret), false, `secret must never leak: ${secret.slice(0, 12)}`);
  }
  assert.equal(serialized.includes("SHOULD_NEVER_BE_READ"), false);

  // Top-level fields
  assert.equal(result.ok, true);
  assert.equal(result.checkedAt, "2026-12-09T02:00:00.000Z");
  assert.equal(result.proxyBaseUrl, "http://100.99.3.113:8318");
  assert.equal(result.smartModelRouting, true);
  assert.equal(result.subagentModel, "claude-sonnet-5-5");
  assert.deepEqual(result.activeProcesses, { claude: 2, codex: 3, antigravity: 1 });
  assert.equal(fetchCalls, 1);

  // Providers
  const byId = Object.fromEntries(result.providers.map((p) => [p.id, p]));

  assert.equal(byId.claude.label, "Claude");
  assert.equal(byId.claude.totalAccounts, 2);
  assert.equal(byId.claude.activeAccounts, 0);
  assert.equal(byId.claude.availableModels, 0);
  assert.deepEqual(byId.claude.models, []);
  assert.equal(byId.claude.status, "exhausted");
  assert.equal(byId.claude.nextResetAt, new Date(futureSoonSec * 1000).toISOString());

  const claudeSupport = byId.claude.accounts.find((a) => a.id === "claude-support.json");
  assert.deepEqual(claudeSupport, {
    id: "claude-support.json",
    email: "support@buildbetter.app",
    organization: "BuildBetter Inc",
    provider: "claude",
    status: "quota_held",
    disabled: true,
    utilizationPct: 100,
    remainingPct: 0,
    window: "7d",
    overageReason: "org_level_disabled",
    resetAt: new Date(futureSoonSec * 1000).toISOString()
  });

  assert.equal(byId.codex.label, "Codex");
  assert.equal(byId.codex.totalAccounts, 2);
  assert.equal(byId.codex.activeAccounts, 1);
  assert.equal(byId.codex.availableModels, 2);
  assert.deepEqual(byId.codex.models, ["gpt-6.2-sol", "gpt-6.1-sol"]);
  assert.equal(byId.codex.status, "degraded");
  assert.equal(byId.codex.nextResetAt, new Date(codexResetSec * 1000).toISOString());
  const codexHeld = byId.codex.accounts.find((a) => a.id === "codex-promax.json");
  assert.equal(codexHeld.status, "quota_held");
  assert.equal(codexHeld.utilizationPct, 99);
  assert.equal(codexHeld.remainingPct, 1);
  assert.equal(codexHeld.window, "7d");

  assert.equal(byId.antigravity.label, "Antigravity");
  assert.equal(byId.antigravity.status, "healthy");

  // Top consumers + bounded Codex head/tail slice verification
  assert.equal(result.topConsumers.length, 2);
  assert.ok(codexBytesRead > 0 && codexBytesRead <= 64 * 1024, `expected bounded Codex read <= 64KB, got ${codexBytesRead}`);

  const claudeConsumer = result.topConsumers.find((c) => c.provider === "claude");
  assert.equal(claudeConsumer.id, "sess-claude-heavy");
  assert.equal(claudeConsumer.project, "buildbetter");
  assert.equal(claudeConsumer.turns, 2);
  assert.equal(claudeConsumer.outputTokens, 75000);
  assert.equal(claudeConsumer.cacheCreateTokens, 2000000);
  assert.equal(claudeConsumer.cacheReadTokens, 50000000);
  assert.equal(claudeConsumer.recent48h, true);
  assert.ok(claudeConsumer.title.length <= 90);
  assert.ok(!claudeConsumer.title.includes("ghp_"), "GitHub token must be redacted in consumer title");

  const codexConsumer = result.topConsumers.find((c) => c.provider === "codex");
  assert.equal(codexConsumer.id, "codex-big-1");
  assert.equal(codexConsumer.project, "openagi");
  assert.equal(codexConsumer.title, "Optimize token burn reporting");
  assert.equal(codexConsumer.outputTokens, 120000);
  assert.equal(codexConsumer.cacheCreateTokens, 250000);
  assert.equal(codexConsumer.cacheReadTokens, 18000000);
  assert.equal(codexConsumer.turns, 2);
  assert.equal(codexConsumer.recent48h, true);

  // Cache hit within 15s reuses cached fetch, but reflects updated smartModelRouting preference immediately
  const cached = await collectLoadBalancerStatus({
    env,
    homeDir,
    fetchImpl,
    preferences: { smartModelRouting: false },
    now: now + 5_000,
    listProcesses
  });
  assert.equal(fetchCalls, 1);
  assert.equal(cached.smartModelRouting, false);

  // forceRefresh bypasses cache
  const refreshed = await collectLoadBalancerStatus({
    env,
    homeDir,
    fetchImpl,
    preferences: { smartModelRouting: true },
    forceRefresh: true,
    now: now + 6_000,
    listProcesses
  });
  assert.equal(fetchCalls, 2);
  assert.equal(refreshed.checkedAt, new Date(now + 6_000).toISOString());
});

test("collectLoadBalancerStatus degrades gracefully on an empty host without cliproxy or claude dirs", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const now = Date.parse("2026-12-09T02:00:00.000Z");

  const result = await collectLoadBalancerStatus({
    env: { PATH: "" },
    homeDir,
    fetchImpl: async () => { throw new Error("should not be called without proxy URL"); },
    now,
    listProcesses: async () => { throw new Error("ps unavailable"); }
  });

  assert.equal(result.ok, true);
  assert.equal(result.proxyBaseUrl, null);
  assert.equal(result.subagentModel, null);
  assert.equal(result.smartModelRouting, true);
  assert.deepEqual(result.activeProcesses, { claude: 0, codex: 0, antigravity: 0 });
  assert.deepEqual(result.topConsumers, []);
  assert.equal(result.providers.length, 3);
  for (const p of result.providers) {
    assert.equal(p.totalAccounts, 0);
    assert.equal(p.activeAccounts, 0);
    assert.equal(p.availableModels, 0);
    assert.deepEqual(p.accounts, []);
    assert.equal(p.nextResetAt, null);
    assert.equal(p.status, "unknown");
  }
});

test("load balancer roster recognizes Gemini CLI OAuth and API-key credentials without retaining secrets", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const oauthSecret = "oauth-secret-must-not-escape";
  const apiSecret = "AIzaSy-should-not-escape";
  writeJson(path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), {
    token: { access_token: oauthSecret, refresh_token: "refresh-secret" },
    auth_method: "consumer",
    id_token_email: "gemini@example.test",
    tier_display_name: "Google AI Ultra"
  });

  const result = await collectLoadBalancerStatus({
    homeDir,
    env: { GEMINI_API_KEY: apiSecret, PATH: "" },
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 }),
    fetchImpl: async () => { throw new Error("no proxy configured"); }
  });

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(oauthSecret), false);
  assert.equal(serialized.includes(apiSecret), false);
  const antigravity = result.providers.find((provider) => provider.id === "antigravity");
  assert.equal(antigravity.totalAccounts, 2);
  assert.equal(antigravity.activeAccounts, 2);
  assert.equal(antigravity.status, "healthy");
  assert.deepEqual(antigravity.accounts.map(({ id, email, authMethod, tier }) => ({ id, email, authMethod, tier })), [
    { id: "gemini-api-key", email: null, authMethod: "api-key", tier: undefined },
    { id: "gemini-cli-oauth", email: "gemini@example.test", authMethod: "oauth", tier: "Google AI Ultra" }
  ]);
});

test("local Gemini credentials cannot clear a disabled or quota-held proxy pool", async (t) => {
  const homeDir = makeTempHome(t);
  const id = "antigravity-user.json";
  const authPath = path.join(homeDir, ".config", "cliproxy-native", "auth", id);
  const account = { type: "antigravity", email: "user@example.test" };
  writeJson(path.join(homeDir, ".gemini", "oauth_creds.json"), { email: account.email });
  writeJson(authPath, { ...account, disabled: true });
  const read = () => readExhaustedLoadBalancerProviders({ homeDir, forceRefresh: true });
  assert.deepEqual(await read(), ["antigravity"]);

  writeJson(authPath, account);
  const quotaPath = path.join(homeDir, ".local", "state", "cliproxy-native", "quota-guard.json");
  writeJson(quotaPath, { accounts: { [id]: { guard_hold: { until: "2099-01-01T00:00:00Z" } } } });
  assert.deepEqual(await read(), ["antigravity"]);
  writeJson(quotaPath, {});
  assert.deepEqual(await read(), []);
});

test("load-balancer health does not wait for slow top-consumer attribution", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const started = Date.now();
  const result = await collectLoadBalancerStatus({
    env: { PATH: "" },
    homeDir,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "gpt-6.3-astra" }] }) }),
    listProcesses: async () => [], // Exclude host-wide ps latency from the attribution budget.
    topConsumersBudgetMs: 5,
    topConsumersLoader: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return [{ id: "slow", provider: "codex", turns: 1 }];
    }
  });

  assert.ok(Date.now() - started < 80, "health must not wait for consumer attribution");
  assert.deepEqual(result.topConsumers, []);
  assert.equal(result.ok, true);
});

test("changing the pool token never reuses a different account's cached models", async t => {
  const homeDir = makeTempHome(t);
  writeJson(path.join(homeDir, ".config/cliproxy-native/auth/codex-test.json"), { type: "codex", disabled: false });
  const seen = [];
  const read = (key, status, forceRefresh = false) => collectLoadBalancerStatus({
    homeDir, env: { OPENAI_BASE_URL: "http://127.0.0.1:8318/v1", CODEX_LB_API_KEY: key, PATH: "" },
    listProcesses: async () => ({}), forceRefresh,
    fetchImpl: async (url, options) => {
      seen.push([url, options.headers.Authorization, options.redirect]);
      return { ok: status === 200, status, json: async () => ({ data: [{id:"gpt-6.3-astra"}] }) };
    }
  });
  const codex = s => s.providers.find(p => p.id === "codex");
  assert.deepEqual(codex(await read("first-token", 200)).models, ["gpt-6.3-astra"]);
  const denied = await read("second-token", 401);
  assert.equal(denied.catalogIssue, "authorization");
  assert.equal(codex(denied).activeAccounts, 1);
  assert.equal(codex(denied).status, "unknown");
  assert.deepEqual(codex(denied).models, []);
  assert.doesNotMatch(JSON.stringify(denied), /first-token|second-token/);
  assert.deepEqual(seen[1], ["http://127.0.0.1:8318/v1/models", "Bearer second-token", "error"]);
  assert.equal((await read("first-token", 403, true)).catalogIssue, "authorization");
  assert.equal((await read("first-token", 503, true)).catalogIssue, "unavailable");
  assert.equal(codex(await read("first-token", 200, true)).status, "healthy");
});

test("an offline fleet computer cannot be replaced by another host's pool or session pages", async () => {
  const calls = [];
  const supervisor = new RemoteFleetSupervisor({ nodeId: "selected", runtime: { nodeCapabilities: {
    list: () => [{ nodeId: "other" }],
    dispatch: async (id, cap, op, payload) => {
      calls.push([id, payload.path, payload.lightweight]);
      if (id === "selected") throw new Error("selected node is not connected");
      return { lightweight: true, response: { status: 200, body: { providers: [], sessions: [] } } };
    }
  } } });
  const endpoint = "/fleet/api/load-balancer";
  const route = createFleetRoute({ supervisor });
  const result = await route("GET", endpoint, new URL(endpoint, "http://localhost"), async () => ({}));
  assert.equal(result.status, 503);
  assert.match(result.body.error, /fleet computer/);
  await assert.rejects(supervisor.getSessionLifecycleAudit({offset: 200}));
  assert.deepEqual(calls, [["selected", endpoint, true], ["selected", "/fleet/api/sessions/lifecycle", true]]);
});

test("a delayed remote model response cannot restore a pool after a failed refresh", async () => {
  const supervisor = new RemoteFleetSupervisor({ nodeId: "selected", runtime: {} });
  const slow = Promise.withResolvers();
  let calls = 0;
  supervisor.request = async () => {
    if (++calls === 1) return slow.promise;
    if (calls === 2) throw new Error("unavailable");
    return { providers: [], catalogIssue: "authorization" };
  };
  const before = supervisor.loadBalancer();
  await assert.rejects(supervisor.loadBalancer({ forceRefresh: true }), /unavailable/);
  slow.resolve({ providers: [{ models: ["stale"] }] });
  await before;
  assert.equal((await supervisor.loadBalancer()).catalogIssue, "authorization");
});

test("GET /fleet/api/load-balancer works through fleet routes, main-data-router, and mobile-node allowlist", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  let proxyCalls = 0;

  const supervisor = {
    deps: {
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318", PATH: "" },
      homeDir,
      fetchImpl: async () => {
        proxyCalls += 1;
        return {
          ok: true,
          async json() {
            return { data: [{ id: "claude-opus-5-5" }, { id: "gpt-6.2-sol" }] };
          }
        };
      },
      listProcesses: async () => ({ claude: 1, codex: 2, antigravity: 0 })
    },
    store: {
      preferences: () => ({ smartModelRouting: false })
    },
    now: () => Date.parse("2026-12-09T03:00:00.000Z"),
    getState: () => ({ mode: "observe", questions: [], actions: [] })
  };

  const route = createFleetRoute({ supervisor });
  const emptyBody = async () => ({});

  const res = await route("GET", "/fleet/api/load-balancer", new URL("http://127.0.0.1/fleet/api/load-balancer"), emptyBody);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.smartModelRouting, false);
  assert.equal(res.body.proxyBaseUrl, "http://127.0.0.1:8318");
  assert.deepEqual(res.body.activeProcesses, { claude: 1, codex: 2, antigravity: 0 });
  assert.equal(proxyCalls, 1);

  // Cached hit
  const cachedRes = await route("GET", "/fleet/api/load-balancer", new URL("http://127.0.0.1/fleet/api/load-balancer"), emptyBody);
  assert.equal(cachedRes.status, 200);
  assert.equal(proxyCalls, 1);

  // ?refresh=1 forces cache bypass
  const refreshedRes = await route("GET", "/fleet/api/load-balancer", new URL("http://127.0.0.1/fleet/api/load-balancer?refresh=1"), emptyBody);
  assert.equal(refreshedRes.status, 200);
  assert.equal(proxyCalls, 2);

  // POST rejected with 405
  const postRes = await route("POST", "/fleet/api/load-balancer", new URL("http://127.0.0.1/fleet/api/load-balancer"), emptyBody);
  assert.equal(postRes.status, 405);

  // Paired-node forwarding & mobile phone scope
  assert.equal(isMainDataRoute("GET", "/fleet/api/load-balancer"), true);
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/load-balancer"), true);
  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/load-balancer"), false);
});

test("createFleetCapability and createFleetRoute forward GET /fleet/api/load-balancer across main -> worker", async (t) => {
  const { createFleetCapability } = await import("../src/fleet/remote.js");
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);

  const workerSupervisor = {
    deps: {
      env: { ANTHROPIC_BASE_URL: "http://100.99.3.113:8318", PATH: "" },
      homeDir,
      fetchImpl: async () => ({
        ok: true,
        async json() {
          return { data: [{ id: "gpt-6.2-sol" }] };
        }
      }),
      listProcesses: async () => ({ claude: 2, codex: 3, antigravity: 1 })
    },
    store: { preferences: () => ({ smartModelRouting: true }) },
    now: () => Date.parse("2026-12-09T04:00:00.000Z"),
    getState: () => ({ mode: "auto", questions: [], actions: [] })
  };

  const cap = createFleetCapability(workerSupervisor);
  const capRes = await cap.invoke("request", {
    method: "GET",
    path: "/fleet/api/load-balancer",
    body: { refresh: true }
  });
  assert.equal(capRes.response.status, 200);
  assert.equal(capRes.response.body.ok, true);
  assert.deepEqual(capRes.response.body.activeProcesses, { claude: 2, codex: 3, antigravity: 1 });
  assert.equal(capRes.response.body.smartModelRouting, true);

  // Main route delegates to remote supervisor.loadBalancer() when present
  let seenForceRefresh = null;
  const mainRoute = createFleetRoute({
    supervisor: {
      async loadBalancer({ forceRefresh }) {
        seenForceRefresh = forceRefresh;
        return capRes.response.body;
      },
      getState: () => ({ mode: "auto", questions: [], actions: [] })
    }
  });
  const mainRes = await mainRoute("GET", "/fleet/api/load-balancer", new URL("http://127.0.0.1/fleet/api/load-balancer?refresh=1"), async () => ({}));
  assert.equal(mainRes.status, 200);
  assert.equal(seenForceRefresh, true);
  assert.deepEqual(mainRes.body.activeProcesses, { claude: 2, codex: 3, antigravity: 1 });
});

test("the main gives the fleet computer's load balancer read longer than a cold catalog scan", async () => {
  const supervisor = new RemoteFleetSupervisor({ nodeId: "selected", runtime: {} });
  const seen = [];
  supervisor.request = async (method, path, body, opts) => {
    seen.push({ path, refresh: body?.refresh, timeoutMs: opts?.timeoutMs });
    return { providers: [{ id: "claude", accounts: [] }] };
  };
  await supervisor.loadBalancer({ forceRefresh: true });
  await supervisor.loadBalancer({ forceRefresh: false });
  assert.equal(REMOTE_LOAD_BALANCER_TIMEOUT_MS, 85_000);
  // 25s made a healthy pool (17s cold, about 74s under load) read as unavailable.
  // The Mac app waits 90s, so the hub must answer before that.
  assert.ok(REMOTE_LOAD_BALANCER_TIMEOUT_MS >= 75_000 && REMOTE_LOAD_BALANCER_TIMEOUT_MS < 90_000);
  assert.deepEqual(seen, [{ path: "/fleet/api/load-balancer", refresh: true, timeoutMs: REMOTE_LOAD_BALANCER_TIMEOUT_MS }]);
});

test("remote CLIProxyAPI management auth-files populates all pool accounts without leaking secrets", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const mgmtSecret = "mgmt-secret-must-not-leak";
  const tokenSecret = "oauth-access-token-must-not-leak";
  const calls = [];

  const result = await collectLoadBalancerStatus({
    homeDir,
    env: {
      OPENAGI_FLEET_LB_URL: "http://100.110.6.117:8318",
      OPENAGI_FLEET_LB_MANAGEMENT_KEY: mgmtSecret,
      PATH: ""
    },
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 }),
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts?.headers?.Authorization });
      if (url.endsWith("/v0/management/auth-files")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            files: [
              { name: "claude-1.json", provider: "claude", email: "c1@example.test", organization_name: "Team", disabled: false, access_token: tokenSecret },
              { name: "claude-2.json", provider: "claude", email: "c2@example.test", disabled: false, status: "quota_held" },
              { name: "codex-1.json", provider: "codex", email: "x1@example.test", account: "pro", disabled: false, unavailable: false }
            ]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: "claude-opus-5-6" }, { id: "gpt-6.3-astra" }] })
      };
    }
  });

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(mgmtSecret), false);
  assert.equal(serialized.includes(tokenSecret), false);
  assert.ok(calls.some((c) => c.url === "http://100.110.6.117:8318/v0/management/auth-files" && c.auth === `Bearer ${mgmtSecret}`));

  const claude = result.providers.find((p) => p.id === "claude");
  assert.equal(claude.totalAccounts, 2);
  assert.equal(claude.activeAccounts, 1);
  assert.deepEqual(claude.accounts.map((a) => ({ id: a.id, email: a.email, disabled: a.disabled })), [
    { id: "claude-1.json", email: "c1@example.test", disabled: false },
    { id: "claude-2.json", email: "c2@example.test", disabled: true }
  ]);

  const codex = result.providers.find((p) => p.id === "codex");
  assert.equal(codex.totalAccounts, 1);
  assert.equal(codex.activeAccounts, 1);
  assert.equal(codex.accounts[0].organization, "pro");
});

test("remote management endpoint selects private proxy over public API and skips public-only envs", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const mgmtSecret = "mgmt-secret-private-only";
  const calls = [];

  await collectLoadBalancerStatus({
    homeDir,
    env: {
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      ANTHROPIC_BASE_URL: "http://100.99.3.113:8318",
      OPENAGI_FLEET_LB_MANAGEMENT_KEY: mgmtSecret,
      PATH: ""
    },
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 }),
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts?.headers?.Authorization, redirect: opts?.redirect });
      if (url.endsWith("/v0/management/auth-files")) {
        return { ok: true, status: 200, json: async () => ({ files: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }
  });

  assert.ok(calls.some((c) => c.url === "http://100.99.3.113:8318/v0/management/auth-files" && c.auth === `Bearer ${mgmtSecret}` && c.redirect === "error"));
  assert.equal(calls.some((c) => c.url.includes("api.openai.com")), false);

  clearLoadBalancerStatusCache();
  const publicCalls = [];
  await collectLoadBalancerStatus({
    homeDir,
    forceRefresh: true,
    env: {
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      OPENAGI_FLEET_LB_MANAGEMENT_KEY: mgmtSecret,
      PATH: ""
    },
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 }),
    fetchImpl: async (url) => {
      publicCalls.push(url);
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }
  });
  assert.equal(publicCalls.length, 0);
});

test("stale local quota-guard holds do not override active remote auth-files accounts", async (t) => {
  clearLoadBalancerStatusCache();
  const homeDir = makeTempHome(t);
  const now = Date.parse("2026-12-26T18:00:00Z");
  const qgPath = path.join(homeDir, ".cli-proxy-api", "quota-guard.json");
  fs.mkdirSync(path.dirname(qgPath), { recursive: true });
  fs.writeFileSync(qgPath, JSON.stringify({
    accounts: {
      "claude-1.json": { provider: "claude", disabled: true, status: "paused", email: "old@example.test" }
    },
    owned_holds: {
      "claude-1.json": {
        provider: "claude",
        until: "2026-12-27T18:00:00Z",
        window: { utilization: 1, window: "7d" }
      }
    }
  }));

  const result = await collectLoadBalancerStatus({
    homeDir,
    now,
    env: {
      OPENAGI_FLEET_LB_URL: "http://100.110.6.117:8318",
      OPENAGI_FLEET_LB_MANAGEMENT_KEY: "mgmt-secret",
      PATH: ""
    },
    listProcesses: async () => ({ claude: 0, codex: 0, antigravity: 0 }),
    fetchImpl: async (url) => {
      if (url.endsWith("/v0/management/auth-files")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            files: [
              { name: "claude-1.json", provider: "claude", email: "live@example.test", disabled: false }
            ]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "claude-opus-5-6" }] }) };
    }
  });

  const claude = result.providers.find((p) => p.id === "claude");
  assert.equal(claude.totalAccounts, 1);
  assert.equal(claude.activeAccounts, 1);
  assert.equal(claude.accounts[0].status, "active");
  assert.equal(claude.accounts[0].disabled, false);
  assert.equal(claude.accounts[0].email, "live@example.test");
});
