import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import {
  classifyAgentFailure,
  isTransientProviderError,
  publicAgentFailure,
  safeErrorDiagnostic
} from "../src/agent-failure.js";
import {
  AnthropicProvider,
  FailoverModelProvider,
  MAX_RETRY_AFTER_MS,
  OpenAIResponsesProvider,
  PROVIDER_RETRY_DELAYS_MS,
  createModelProvider,
  isUnmeteredProxy,
  isUnmeteredProxyBaseUrl,
  parseRetryAfterMs,
  providerHttpError,
  providerRequest
} from "../src/model-provider.js";
import { BudgetGuard } from "../src/budget-guard.js";
import { saveEnv } from "../src/setup-wizard.js";
import { buildCliChildEnv, ClaudeCliProvider, CodexCliProvider } from "../src/cli-subscription-providers.js";
import { createDefaultRuntime, createHostedInterface } from "../src/index.js";
import { VoiceSession, createVoiceSpend } from "../src/voice/broker.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { registerFleetTools } from "../src/fleet/tools.js";

// ============================================================================
// 1. Transient provider retry regex fix, Retry-After, HTML snippets, diagnostics
// ============================================================================

test("isTransientProviderError retries undici timeouts, ENOTFOUND, and 429, while excluding turn-level timeouts and hard quota", async () => {
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ENOTFOUND"]) {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error(`${code} detail`), { code }) });
    assert.equal(isTransientProviderError(err), true, `expected ${code} to retry`);
  }

  assert.equal(isTransientProviderError(providerHttpError("OpenAI", 429, { error: { message: "Rate limit reached" } })), true);
  assert.equal(
    isTransientProviderError(providerHttpError("OpenAI", 429, { error: { code: "insufficient_quota", message: "Quota exceeded" } })),
    false,
    "hard quota 429 must not retry"
  );

  // Turn-level aborts and absolute/idle stream timeouts must never retry.
  assert.equal(isTransientProviderError(Object.assign(new Error("aborted"), { name: "AbortError" })), false);
  assert.equal(isTransientProviderError(Object.assign(new Error("owner stopped"), { code: "OWNER_INTERRUPTED" })), false);
  assert.equal(isTransientProviderError(new Error("Provider stream exceeded its absolute timeout.")), false);
  assert.equal(isTransientProviderError(new Error("Provider stream exceeded its idle timeout.")), false);
  assert.equal(isTransientProviderError(Object.assign(new Error("timed out"), { name: "TimeoutError" })), false);

  // Verify providerRequest actually retries UND_ERR_CONNECT_TIMEOUT and succeeds.
  let attempts = 0;
  const result = await providerRequest(async () => {
    attempts += 1;
    if (attempts < 3) {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    }
    return "recovered";
  }, { delays: [0, 0, 0], provider: "openai", model: "gpt-6.2-sol" });
  assert.equal(result, "recovered");
  assert.equal(attempts, 3);
});

test("providerRequest honors short capped Retry-After headers on 429 and exposes fast-first defaults", async () => {
  assert.deepEqual(PROVIDER_RETRY_DELAYS_MS, [1_500, 4_000, 10_000]);
  assert.equal(parseRetryAfterMs("2"), 2_000);
  assert.equal(parseRetryAfterMs("999"), MAX_RETRY_AFTER_MS);
  const futureDate = new Date(Date.now() + 3_500).toUTCString();
  const parsedDate = parseRetryAfterMs(futureDate);
  assert.ok(parsedDate >= 1_000 && parsedDate <= MAX_RETRY_AFTER_MS);

  const slept = [];
  let calls = 0;
  const ok = await providerRequest(async () => {
    calls += 1;
    if (calls === 1) throw providerHttpError("OpenAI", 429, {}, { retryAfterMs: 2_500 });
    if (calls === 2) throw providerHttpError("OpenAI", 429, {}, { retryAfterMs: 120_000 });
    return "ok";
  }, {
    delays: [100, 100, 100],
    maxRetryAfterMs: 5_000,
    sleep: async (ms) => { slept.push(ms); },
    provider: "openai"
  });
  assert.equal(ok, "ok");
  assert.deepEqual(slept, [2_500, 5_000]);
});

test("safeErrorDiagnostic and classifyAgentFailure surface cause code/message and redacted diagnostic hints", () => {
  const secretCause = Object.assign(
    new Error("connect ECONNREFUSED at /Users/alice/secret.env Bearer sk-secret-token-123456"),
    { code: "UND_ERR_CONNECT_TIMEOUT" }
  );
  const err = Object.assign(new TypeError("fetch failed", { cause: secretCause }), {
    openagiProvider: "openai",
    openagiProviderAttempts: 4
  });

  const diag = safeErrorDiagnostic(err);
  assert.match(diag, /UND_ERR_CONNECT_TIMEOUT/);
  assert.match(diag, /ECONNREFUSED/);

  const pub = publicAgentFailure(err, "sess-1", "req-1");
  assert.equal(pub.code, "provider-timeout");
  assert.match(pub.error, /openai/);
  assert.match(pub.error, /UND_ERR_CONNECT_TIMEOUT/);
  assert.match(pub.error, /4 attempts/);
  assert.doesNotMatch(pub.error, /sk-secret|Users\/alice|Bearer/);

  const rateErr = Object.assign(providerHttpError("Anthropic", 429, { error: { message: "Slow down sk-ant-secret-99999999" } }), {
    openagiProviderAttempts: 3
  });
  const rateFailure = classifyAgentFailure(rateErr);
  assert.equal(rateFailure.code, "provider-rate-limit");
  assert.match(rateFailure.message, /anthropic, HTTP 429, 3 attempts/);
  assert.doesNotMatch(rateFailure.message, /sk-ant-secret/);

  // Plain untyped error keeps exact base string without noisy empty parentheses.
  const plain = publicAgentFailure(new Error("provider unavailable"), "s1");
  assert.equal(plain.error, "The model provider is unavailable. Check its connection and try again.");
});

test("OpenAI and Anthropic capture raw text snippets from non-JSON 502/503 HTML error bodies", async () => {
  const htmlBody = "<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>nginx upstream timed out</p></body></html>";
  const makeResponse = (status, retryAfter) => ({
    ok: false,
    status,
    headers: new Headers(retryAfter ? { "retry-after": retryAfter, "content-type": "text/html" } : { "content-type": "text/html" }),
    text: async () => htmlBody,
    json: async () => { throw new SyntaxError("Unexpected token <"); }
  });

  const openai = new OpenAIResponsesProvider({
    apiKey: "sk-test",
    baseUrl: "https://api.openai.com/v1",
    retryDelaysMs: [],
    fetchImpl: async () => makeResponse(502, "3")
  });
  await assert.rejects(
    openai.generate({ input: "hi", agent: { name: "Test" } }),
    (err) => err.status === 502 && err.retryAfterMs === 3_000 && /502 Bad Gateway/.test(err.message) && /nginx upstream/.test(err.rawBodySnippet)
  );

  // Streaming path too
  await assert.rejects(
    openai.generate({ input: "hi", agent: { name: "Test" }, onTextDelta: () => {} }),
    (err) => err.status === 502 && /502 Bad Gateway/.test(err.message)
  );

  const anthropic = new AnthropicProvider({
    apiKey: "sk-ant-test",
    baseUrl: "https://api.anthropic.com/v1",
    retryDelaysMs: [],
    fetchImpl: async () => makeResponse(503)
  });
  await assert.rejects(
    anthropic.generate({ input: "hi", agent: { name: "Test" } }),
    (err) => err.status === 503 && /502 Bad Gateway/.test(err.message)
  );
  await assert.rejects(
    anthropic.generate({ input: "hi", agent: { name: "Test" }, onTextDelta: () => {} }),
    (err) => err.status === 503 && /502 Bad Gateway/.test(err.message)
  );
});

// ============================================================================
// 2. Cross-provider FailoverModelProvider
// ============================================================================

test("FailoverModelProvider fails over on 5xx, 429, and network errors, resetting streamed deltas", async () => {
  const deltas = [];
  const progress = [];
  const primary = {
    name: "openai",
    model: "gpt-6.2-sol",
    reasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
    setReasoningEffort(v) { this.reasoningEffort = v; return v; },
    reasoningEffortSupport() { return { supported: true, provider: "openai", model: this.model, options: ["low", "medium", "high"] }; },
    isConfigured: () => true,
    async generate({ onTextDelta }) {
      onTextDelta?.({ text: "partial-", reset: true });
      throw providerHttpError("OpenAI", 503, { error: { message: "Service unavailable" } });
    }
  };
  const fallback = {
    name: "anthropic",
    model: "claude-sonnet-5-5",
    isConfigured: () => true,
    async generate({ onTextDelta }) {
      onTextDelta?.({ text: "clean answer", reset: false });
      return { provider: "anthropic", model: "claude-sonnet-5-5", text: "clean answer", toolCalls: [] };
    }
  };

  const wrapped = new FailoverModelProvider(primary, [fallback]);
  assert.equal(wrapped.name, "openai");
  assert.equal(wrapped.model, "gpt-6.2-sol");
  assert.equal(wrapped.reasoningEffort, "medium");
  assert.deepEqual(wrapped.supportedReasoningEfforts, ["low", "medium", "high"]);
  wrapped.setReasoningEffort("high");
  assert.equal(primary.reasoningEffort, "high");
  assert.equal(wrapped.reasoningEffortSupport().supported, true);

  const result = await wrapped.generate({
    input: "hello",
    onTextDelta: (d) => deltas.push(d),
    onProgress: (p) => progress.push(p)
  });
  assert.equal(result.provider, "anthropic");
  assert.equal(result.text, "clean answer");
  assert.equal(result.failoverFrom, "openai");
  assert.deepEqual(deltas.map((d) => [d.text, d.reset]), [["partial-", true], ["clean answer", true]]);
  assert.ok(progress.some((p) => p.stage === "model-failover" && p.fromProvider === "openai" && p.toProvider === "anthropic"));
});

test("FailoverModelProvider NEVER replays tool side effects if primary fails after toolRegistry.invoke", async () => {
  let toolExecutions = 0;
  let fallbackCalled = false;
  const registry = {
    async invoke(name, args) {
      toolExecutions += 1;
      return { ok: true, result: { name, args } };
    }
  };
  const primary = {
    name: "openai",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    async generate({ toolRegistry }) {
      await toolRegistry.invoke("send_message", { to: "owner" });
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    }
  };
  const fallback = {
    name: "anthropic",
    model: "claude-sonnet-5-5",
    isConfigured: () => true,
    async generate() {
      fallbackCalled = true;
      return { provider: "anthropic", model: "claude-sonnet-5-5", text: "must not run", toolCalls: [] };
    }
  };

  const wrapped = new FailoverModelProvider(primary, [fallback]);
  await assert.rejects(wrapped.generate({ input: "send it", toolRegistry: registry }), /fetch failed/);
  assert.equal(toolExecutions, 1);
  assert.equal(fallbackCalled, false);
});

test("FailoverModelProvider continues a tool-complete provider stop without replaying tools", async () => {
  let fallbackArgs = null;
  const completed = { name: "read_state", arguments: { id: "item-1" }, result: { ok: true, result: { status: "ready" } } };
  const primary = {
    name: "codex-cli",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    async generate() {
      return {
        provider: "codex-cli",
        model: "gpt-6.2-sol",
        stoppedAtProviderFailure: "provider-rate-limit",
        text: "The tool call completed: read_state (ok). Do not repeat it.",
        toolCalls: [completed]
      };
    }
  };
  const fallback = {
    name: "claude-cli",
    model: "claude-sonnet-5-5",
    isConfigured: () => true,
    async generate(args) {
      fallbackArgs = args;
      return { provider: "claude-cli", model: "claude-sonnet-5-5", text: "Finished from the existing receipt.", toolCalls: [] };
    }
  };

  const result = await new FailoverModelProvider(primary, [fallback]).generate({
    input: "Inspect the item and report back.",
    tools: [{ type: "function", name: "read_state" }],
    toolRegistry: { invoke: async () => { throw new Error("must not be invoked"); } }
  });

  assert.equal(result.provider, "claude-cli");
  assert.equal(result.failoverFrom, "codex-cli");
  assert.deepEqual(result.toolCalls, [completed]);
  assert.equal(fallbackArgs.toolRegistry, undefined);
  assert.deepEqual(fallbackArgs.tools, []);
  assert.match(fallbackArgs.input, /Do not repeat them/);
  assert.match(fallbackArgs.input, /read_state/);
});

test("FailoverModelProvider fails over on BUDGET_EXCEEDED only to zero-API-cost fallbacks and skips metered ones", async () => {
  const budgetErr = Object.assign(new Error("Daily budget reached"), { code: "BUDGET_EXCEEDED" });
  const fakeGuard = { check() { throw budgetErr; } };

  let meteredFallbackCalls = 0;
  const primary = {
    name: "openai",
    model: "gpt-6.2-sol",
    budgetGuard: fakeGuard,
    isConfigured: () => true,
    async generate() { throw budgetErr; }
  };
  const meteredFallback = {
    name: "anthropic",
    model: "claude-sonnet-5-5",
    budgetGuard: fakeGuard,
    isConfigured: () => true,
    async generate() { meteredFallbackCalls += 1; return { provider: "anthropic", text: "should skip" }; }
  };
  const cliFallback = {
    name: "codex-cli",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    async generate() { return { provider: "codex-cli", model: "gpt-6.2-sol", text: "answered via codex-cli", toolCalls: [] }; }
  };

  // Metered-only chain retains primary.budgetGuard and does not fail over on BUDGET_EXCEEDED.
  const meteredOnly = new FailoverModelProvider(primary, [meteredFallback]);
  assert.equal(meteredOnly.budgetGuard, fakeGuard);
  await assert.rejects(meteredOnly.generate({ input: "hi" }), { code: "BUDGET_EXCEEDED" });
  assert.equal(meteredFallbackCalls, 0);

  // Chain with a zero-API-cost fallback clears preflight budgetGuard and skips meteredFallback straight to codex-cli.
  const withZeroCost = new FailoverModelProvider(primary, [meteredFallback, cliFallback]);
  assert.equal(withZeroCost.budgetGuard, null);
  const res = await withZeroCost.generate({ input: "hi" });
  assert.equal(res.provider, "codex-cli");
  assert.equal(res.text, "answered via codex-cli");
  assert.equal(meteredFallbackCalls, 0);
});

test("createModelProvider wires FailoverModelProvider with OPENAGI_FALLBACK_PROVIDERS and keeps explicit local isolated", () => {
  const env = {
    OPENAGI_PROVIDER: "openai",
    OPENAI_API_KEY: "sk-openai-test",
    ANTHROPIC_API_KEY: "sk-ant-test",
    OPENAGI_FALLBACK_PROVIDERS: "anthropic"
  };
  const provider = createModelProvider({ env, mobile: false, chatgpt: { dataDir: os.tmpdir() } });
  assert.ok(provider instanceof FailoverModelProvider);
  assert.equal(provider.primary.constructor.name, "OpenAIResponsesProvider");
  assert.deepEqual(provider.fallbacks.map((p) => p.constructor.name), ["AnthropicProvider"]);

  const disabled = createModelProvider({ env: { ...env, OPENAGI_FALLBACK_PROVIDERS: "none" }, mobile: false });
  assert.equal(disabled.constructor.name, "OpenAIResponsesProvider");

  const localOnly = createModelProvider({ env, preferred: "local", mobile: false, local: { model: "llama3.2" } });
  assert.equal(localOnly.constructor.name, "LocalModelProvider");
});

// ============================================================================
// 3. First-class cli-proxy-api load balancer & unmetered proxy support
// ============================================================================

test("isUnmeteredProxyBaseUrl & isUnmeteredProxy detect loopback, RFC1918, Tailscale CGNAT, and explicit env flags", () => {
  for (const url of [
    "http://127.0.0.1:8318/v1",
    "http://localhost:8318/v1",
    "http://[::1]:8318/v1",
    "http://100.99.3.113:8318/v1",
    "http://100.64.0.1:8318/v1",
    "http://10.0.1.5:8318/v1",
    "http://172.16.4.2:8318/v1",
    "http://192.168.1.50:8318/v1"
  ]) {
    assert.equal(isUnmeteredProxyBaseUrl(url), true, url);
  }
  for (const url of [
    "https://api.openai.com/v1",
    "https://api.anthropic.com/v1",
    "https://openrouter.ai/api/v1",
    "http://100.128.0.1:8318/v1" // outside 100.64.0.0/10
  ]) {
    assert.equal(isUnmeteredProxyBaseUrl(url), false, url);
  }

  assert.equal(isUnmeteredProxy({ baseUrl: "https://lb.example.com/v1", env: { OPENAGI_PROXY_UNMETERED: "1" } }), true);
  assert.equal(isUnmeteredProxy({ baseUrl: "http://100.99.3.113:8318/v1", env: { OPENAGI_PROXY_UNMETERED: "0" } }), false);
  assert.equal(isUnmeteredProxy({ baseUrl: "https://api.openai.com/v1", env: { OPENAGI_DAILY_USD_LIMIT: "0" } }), true);
});

test("Anthropic subscription proxy can authenticate from ANTHROPIC_AUTH_TOKEN without enabling public API auth", () => {
  const privateProxy = new AnthropicProvider({
    env: {
      ANTHROPIC_BASE_URL: "http://100.99.3.113:8318",
      ANTHROPIC_AUTH_TOKEN: "proxy-token"
    }
  });
  assert.equal(privateProxy.isConfigured(), true);

  const publicEndpoint = new AnthropicProvider({
    env: {
      ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1",
      ANTHROPIC_AUTH_TOKEN: "must-not-be-used"
    }
  });
  assert.equal(publicEndpoint.isConfigured(), false);
});

test("cli-proxy-api on Tailscale IP skips BudgetGuard & per-turn $2 cap and strips Anthropic trailing slashes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-proxy-unmetered-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Exhausted budget guard ($10 spent of $10 limit) must NOT block cli-proxy-api.
  const exhaustedBudget = new BudgetGuard({ storePath: path.join(dir, "usage.json"), dailyUsdLimit: 10 });
  exhaustedBudget.recordUsd(15, "gpt-6.2-sol");
  assert.throws(() => exhaustedBudget.check(), { code: "BUDGET_EXCEEDED" });

  const requestedUrls = [];
  const fetchImpl = async (url) => {
    requestedUrls.push(url);
    if (url.endsWith("/responses")) {
      return { ok: true, json: async () => ({ id: "r1", output_text: "proxy openai ok", output: [], usage: { input_tokens: 500000, output_tokens: 100000 } }) };
    }
    return { ok: true, json: async () => ({ id: "m1", content: [{ type: "text", text: "proxy anthropic ok" }], usage: { input_tokens: 500000, output_tokens: 100000 } }) };
  };

  const openaiProxy = createModelProvider({
    preferred: "openai",
    mobile: false,
    failover: false,
    budgetGuard: exhaustedBudget,
    env: {},
    openai: { apiKey: "proxy-key", baseUrl: "http://100.99.3.113:8318/v1///", fetchImpl }
  });
  assert.equal(openaiProxy.budgetGuard, null);
  assert.equal(openaiProxy.turnUsdLimit, 0);
  const oRes = await openaiProxy.generate({ input: "ping", agent: { name: "Test" } });
  assert.equal(oRes.text, "proxy openai ok");

  const anthropicProxy = createModelProvider({
    preferred: "anthropic",
    mobile: false,
    failover: false,
    budgetGuard: exhaustedBudget,
    env: {},
    anthropic: { apiKey: "proxy-key", baseUrl: "http://100.99.3.113:8318/v1///", fetchImpl }
  });
  assert.equal(anthropicProxy.budgetGuard, null);
  assert.equal(anthropicProxy.turnUsdLimit, 0);
  const aRes = await anthropicProxy.generate({ input: "ping", agent: { name: "Test" } });
  assert.equal(aRes.text, "proxy anthropic ok");

  const anthropicBareProxy = createModelProvider({
    preferred: "anthropic",
    mobile: false,
    failover: false,
    budgetGuard: exhaustedBudget,
    env: {},
    anthropic: { apiKey: "proxy-key", baseUrl: "http://100.99.3.113:8318", fetchImpl }
  });
  assert.equal(anthropicBareProxy.budgetGuard, null);
  const aBareRes = await anthropicBareProxy.generate({ input: "ping", agent: { name: "Test" } });
  assert.equal(aBareRes.text, "proxy anthropic ok");

  assert.deepEqual(requestedUrls, [
    "http://100.99.3.113:8318/v1/responses",
    "http://100.99.3.113:8318/v1/messages",
    "http://100.99.3.113:8318/v1/messages"
  ]);
});

test("saveEnv persists ANTHROPIC_BASE_URL and /setup/test passes ANTHROPIC_BASE_URL through", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-anthropic-base-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const keys = ["ANTHROPIC_BASE_URL", "OPENAGI_FALLBACK_PROVIDERS", "OPENAGI_PROXY_UNMETERED", "OPENAGI_AUTH_TOKEN"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  saveEnv({
    dataDir: dir,
    values: {
      ANTHROPIC_BASE_URL: "http://100.99.3.113:8318/v1",
      OPENAGI_FALLBACK_PROVIDERS: "openai,codex-cli",
      OPENAGI_PROXY_UNMETERED: "1"
    }
  });
  const envText = fs.readFileSync(path.join(dir, ".env"), "utf8");
  assert.match(envText, /ANTHROPIC_BASE_URL=http:\/\/100\.99\.3\.113:8318\/v1/);
  assert.match(envText, /OPENAGI_FALLBACK_PROVIDERS=openai,codex-cli/);
  assert.match(envText, /OPENAGI_PROXY_UNMETERED=1/);

  // Verify /setup/test forwards ANTHROPIC_BASE_URL (mocking global fetch to capture URL).
  const prevFetch = globalThis.fetch;
  const seen = [];
  const runtime = createDefaultRuntime();
  delete process.env.OPENAGI_AUTH_TOKEN;
  const app = createHostedInterface(runtime, { port: 0, dataDir: dir, tickerMs: 60_000 });
  const address = await app.listen();
  t.after(async () => {
    globalThis.fetch = prevFetch;
    await app.close();
  });

  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(address.url)) return prevFetch(url, init);
    seen.push(String(url));
    return new Response(JSON.stringify({ id: "m1", content: [{ type: "text", text: "Hi!" }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const res = await prevFetch(`${address.url}/setup/test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      setupModel: true,
      OPENAGI_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "proxy-key",
      ANTHROPIC_BASE_URL: "http://100.99.3.113:8318/v1///",
      ANTHROPIC_MODEL: "claude-sonnet-5-5"
    })
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.deepEqual(seen, ["http://100.99.3.113:8318/v1/messages"]);
});

test("buildCliChildEnv keeps Claude's proxy but isolates Codex subscription turns from API credentials", () => {
  const baseEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    ANTHROPIC_API_KEY: "sk-ant-strip-me",
    ANTHROPIC_BASE_URL: "http://100.99.3.113:8318",
    ANTHROPIC_AUTH_TOKEN: "proxy-auth-token",
    CLAUDE_CONFIG_DIR: "/tmp/custom-claude",
    OPENAI_API_KEY: "sk-openai-strip-me",
    OPENAI_BASE_URL: "http://100.99.3.113:8318/v1",
    CODEX_LB_API_KEY: "lb-key"
  };

  const claudeEnv = buildCliChildEnv({ env: baseEnv, homeDir: "/tmp/home", kind: "claude" });
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(claudeEnv.ANTHROPIC_BASE_URL, "http://100.99.3.113:8318");
  assert.equal(claudeEnv.ANTHROPIC_AUTH_TOKEN, "proxy-auth-token");
  assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, "/tmp/custom-claude");
  assert.equal(claudeEnv.OPENAI_BASE_URL, undefined);

  const codexEnv = buildCliChildEnv({ env: baseEnv, homeDir: "/tmp/home", kind: "codex" });
  assert.equal(codexEnv.OPENAI_API_KEY, undefined);
  assert.equal(codexEnv.OPENAI_BASE_URL, undefined);
  assert.equal(codexEnv.CODEX_LB_API_KEY, undefined);
  assert.equal(codexEnv.ANTHROPIC_AUTH_TOKEN, undefined);
});

// ============================================================================
// 4. Voice / On-Call Hub fixes
// ============================================================================

class FakeRealtimeUpstream extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
  }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
  event(value) { this.emit("message", Buffer.from(JSON.stringify(value))); }
}

test("VoiceSession.respond reserves tokens (bytes / 4) instead of raw bytes and forwards sanitized upstream error details", (t) => {
  const registry = new ToolRegistry();
  registerFleetTools(registry, { getState: () => ({ snapshot: { threads: [] }, questions: [], actions: [] }) });
  const spend = createVoiceSpend({ capUsd: 50 });
  const events = [];
  const ends = [];
  let upstream = null;
  const secretKey = "sk-test-voice-secret-key-99999";

  const session = new VoiceSession({
    apiKey: secretKey,
    model: "gpt-realtime-2.1",
    upstreamFactory: () => { upstream = new FakeRealtimeUpstream(); return upstream; },
    registry,
    principal: ownerPrincipal("voice", null),
    device: { source: "mac-voice", nodeId: null, name: "Mac" },
    spend,
    io: {
      send: (e) => events.push(e),
      sendAudio: () => {},
      end: (reason, code) => ends.push({ reason, code })
    }
  });
  t.after(() => session.close());
  session.start();
  upstream.event({ type: "session.created", session: {} });
  upstream.event({ type: "session.updated", session: {} });

  // Verify the 4x byte-vs-token reservation fix.
  const config = session.sessionConfig();
  const rawBytes = Buffer.byteLength(config.instructions + JSON.stringify(config.tools));
  const expectedTokens = Math.ceil(rawBytes / 4);
  const expectedReserve = ((8000 + expectedTokens + 1024) * 32 + 1024 * 64) / 1e6;
  const oldBuggyReserve = ((8000 + rawBytes + 1024) * 32 + 1024 * 64) / 1e6;
  assert.ok(rawBytes > 4000, "sanity check: instructions + tools exceed 4KB");
  assert.ok(oldBuggyReserve > expectedReserve * 1.3, "token reservation must be materially lower than raw-byte bug");

  upstream.event({ type: "input_audio_buffer.committed", item_id: "in_1" });
  const reserved = spend.amount(session.responseReservation);
  assert.ok(Math.abs(reserved - expectedReserve) < 1e-9, `reserved ${reserved} != expected ${expectedReserve}`);

  // Verify upstream OpenAI Realtime error code & message are logged and forwarded safely (with secrets redacted).
  const stderrLines = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk));
    return origWrite.call(process.stderr, chunk, ...rest);
  };
  t.after(() => { process.stderr.write = origWrite; });

  upstream.event({
    type: "error",
    error: {
      code: "invalid_model",
      message: `Model unavailable for Bearer ${secretKey} at /Users/dev/secret.txt`
    }
  });
  const errEvent = events.findLast((e) => e.type === "error");
  assert.equal(errEvent.code, "model");
  assert.equal(errEvent.upstreamCode, "invalid_model");
  assert.match(errEvent.message, /invalid_model/);
  assert.match(errEvent.message, /Model unavailable/);
  assert.equal(errEvent.message.includes(secretKey), false, "API key must never leak to client");
  assert.equal(errEvent.message.includes("/Users/dev"), false, "local path must never leak to client");
  assert.ok(stderrLines.some((l) => l.includes("voice-upstream-error") && l.includes("invalid_model")));
  assert.equal(stderrLines.join("").includes(secretKey), false, "API key must never leak to stderr");

  // Verify upstream socket error forwards sanitized detail on end.
  upstream.emit("error", Object.assign(new Error(`Unexpected server response: 401 with ${secretKey}`), { code: "ECONNREFUSED" }));
  assert.equal(ends.at(-1).code, "upstream");
  assert.match(ends.at(-1).reason, /Unexpected server response: 401/);
  assert.equal(ends.at(-1).reason.includes(secretKey), false);
});
