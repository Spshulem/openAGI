import { codexPlanHome } from "./support/codex-plan-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  ClaudeCliProvider,
  CodexCliProvider,
  claudeCliStatus,
  codexCliStatus
} from "../src/cli-subscription-providers.js";
import { createModelProvider, DeterministicModelProvider } from "../src/model-provider.js";
import { isFirstRun, renderAdvancedWizard, renderWizard, SETUP_FIELDS } from "../src/setup-wizard.js";
import { renderModelSetup } from "../src/model-setup-ui.js";
import { createDefaultRuntime, createHostedInterface } from "../src/index.js";
import { _resetDataDirCache } from "../src/data-dir.js";

function makeFakeBin(dir, name) {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, name);
  fs.writeFileSync(target, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  return { binDir, target };
}

test("claudeCliStatus rejects empty ~/.claude dir and requires real auth/session indicators", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-w2-claude-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { binDir } = makeFakeBin(dir, "claude");

  // Signed-out empty ~/.claude dir MUST NOT produce a false positive
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  assert.equal(claudeCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);

  // Empty JSON object in .credentials.json is also not signed in
  const credPath = path.join(dir, ".claude", ".credentials.json");
  fs.writeFileSync(credPath, "{}");
  assert.equal(claudeCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);

  assert.equal(
    claudeCliStatus({ env: { PATH: binDir, ANTHROPIC_API_KEY: "sk-ant-test" }, homeDir: dir }).available,
    false
  );

  // ~/.claude.json with oauthAccount counts (e.g. macOS Keychain login)
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "acct-1" } }));
  assert.equal(claudeCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, true);

  // Explicit CLAUDE_CONFIG_DIR isolates from homeDir/.claude.json
  const altDir = path.join(dir, "alt-claude");
  fs.mkdirSync(altDir, { recursive: true });
  assert.equal(
    claudeCliStatus({ env: { PATH: binDir, CLAUDE_CONFIG_DIR: altDir }, homeDir: dir }).available,
    false
  );
  fs.writeFileSync(path.join(altDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }));
  assert.equal(
    claudeCliStatus({ env: { PATH: binDir, CLAUDE_CONFIG_DIR: altDir }, homeDir: dir }).available,
    true
  );
});

test("codexCliStatus checks CODEX_HOME, CCODEX_HOME, and default ~/.codex / ~/.ccodex", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-w2-codex-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { binDir } = makeFakeBin(dir, "codex");

  // Empty home -> unavailable
  assert.equal(codexCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);

  // Custom CODEX_HOME with auth.json
  const customCodex = path.join(dir, "custom-codex");
  fs.mkdirSync(customCodex, { recursive: true });
  fs.writeFileSync(path.join(customCodex, "auth.json"), JSON.stringify({ tokens: { access_token: "abc" } }));
  assert.equal(
    codexCliStatus({ env: { PATH: binDir, CODEX_HOME: customCodex }, homeDir: dir }).available,
    true
  );

  // Empty CODEX_HOME isolates from populated ~/.codex
  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".codex", "config.toml"), "model = \"gpt-6.2-sol\"\n");
  const emptyCodex = path.join(dir, "empty-codex");
  fs.mkdirSync(emptyCodex, { recursive: true });
  assert.equal(
    codexCliStatus({ env: { PATH: binDir, CODEX_HOME: emptyCodex }, homeDir: dir }).available,
    false
  );
  assert.equal(codexCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);
  fs.writeFileSync(path.join(dir, ".codex", "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture" }));
  assert.equal(codexCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);

  // Custom CCODEX_HOME (with binary inside CCODEX_HOME/bin)
  const customCcodex = path.join(dir, "custom-ccodex");
  fs.mkdirSync(path.join(customCcodex, "bin"), { recursive: true });
  fs.writeFileSync(path.join(customCcodex, "bin", "codex"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.writeFileSync(path.join(customCcodex, "config.toml"), "model = \"gpt-6.2-sol\"\n");
  assert.equal(
    codexCliStatus({ env: { PATH: "", CCODEX_HOME: customCcodex }, homeDir: path.join(dir, "empty-home") }).available,
    false
  );
});

test("CliTurnRunner trims older toolSteps beyond 3 and drops oldest history turns when over budget", async () => {
  let hop = 0;
  const seenPrompts = [];
  const fakeTools = Array.from({ length: 126 }, (_, i) => ({
    type: "function",
    name: `tool_${i}`,
    description: `Tool number ${i} description for supervisor`,
    parameters: { type: "object", properties: { id: { type: "string" } } }
  }));

  const provider = new ClaudeCliProvider({
    bin: "/fake/claude",
    maxInputTokens: 9000,
    maxToolHops: 8,
    run: async (_bin, _args, opts) => {
      hop += 1;
      seenPrompts.push(opts.input);
      if (hop <= 5) {
        return {
          code: 0,
          stdout: JSON.stringify({
            subtype: "success",
            structured_output: {
              reply: "",
              tool_calls: [{ name: `tool_${hop}`, arguments_json: `{"id":"step-${hop}"}` }]
            }
          })
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          subtype: "success",
          structured_output: { reply: "All 5 steps bounded cleanly.", tool_calls: [] }
        })
      };
    }
  });

  const history = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `History turn ${i}: ` + "H".repeat(900)
  }));

  const registry = {
    toOpenAITools: () => fakeTools,
    invoke: async (name) => ({ ok: true, result: { tool: name, payload: "R".repeat(2500) } })
  };

  const res = await provider.generate({
    input: "Run 5 hops with 126 tools",
    messages: history,
    toolRegistry: registry
  });

  assert.equal(res.text, "All 5 steps bounded cleanly.");
  assert.equal(res.toolCalls.length, 5);
  const lastPrompt = seenPrompts.at(-1);
  // Step 1 and Step 2 are beyond the most recent 3 (Steps 3, 4, 5), so they must be stubbed
  assert.match(lastPrompt, /\[tool output trimmed: tool_1/);
  assert.match(lastPrompt, /\[tool output trimmed: tool_2/);
  // Oldest history turns were dropped under tight budget
  assert.doesNotMatch(lastPrompt, /History turn 0:/);
});

test("CodexCliProvider isolates MCP servers via --config mcp_servers={}", async () => {
  let capturedArgs = null;
  const provider = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/fake/codex",
    model: "gpt-6.2-sol",
    run: async (_bin, args) => {
      capturedArgs = args;
      const outIdx = args.indexOf("-o");
      fs.writeFileSync(args[outIdx + 1], JSON.stringify({ reply: "Isolated codex ok", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    }
  });

  const res = await provider.generate({ input: "hi", messages: [] });
  assert.equal(res.text, "Isolated codex ok");
  const mcpFlagIdx = capturedArgs.findIndex((a, i) => (a === "--config" || a === "-c") && capturedArgs[i + 1] === "mcp_servers={}");
  assert.ok(mcpFlagIdx >= 0, `Expected --config mcp_servers={} in codex args: ${JSON.stringify(capturedArgs)}`);
});

test("CliTurnRunner returns providerFailureStop receipt on hop 2+ failure after side-effecting tools", async () => {
  let hop = 0;
  const provider = new ClaudeCliProvider({
    bin: "/fake/claude",
    model: "claude-sonnet-5-5",
    transientRetries: 0,
    run: async () => {
      hop += 1;
      if (hop === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            subtype: "success",
            structured_output: {
              reply: "",
              tool_calls: [{ name: "send_update", arguments_json: "{\"id\":\"42\"}" }]
            }
          })
        };
      }
      return { code: 1, stdout: "", stderr: "ERROR: HTTP 503 Service Unavailable: server_is_overloaded" };
    }
  });

  const registry = {
    toOpenAITools: () => [{ type: "function", name: "send_update", description: "Send", parameters: {} }],
    invoke: async () => ({ ok: true, result: { sent: true, id: "42" } })
  };

  const res = await provider.generate({ input: "send update", messages: [], toolRegistry: registry });
  assert.equal(res.provider, "claude-cli");
  assert.equal(res.stoppedAtProviderFailure, "provider-transient");
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, "send_update");
  assert.match(res.text, /send_update \(ok\)/);
  assert.match(res.displayText, /send_update \(ok\)/);

  // Hop 1 failure with zero tool calls still throws so FailoverModelProvider can fail over
  const hop1Fail = new ClaudeCliProvider({
    bin: "/fake/claude",
    transientRetries: 0,
    run: async () => ({ code: 1, stdout: "", stderr: "ERROR: HTTP 503 Service Unavailable" })
  });
  await assert.rejects(() => hop1Fail.generate({ input: "hi", messages: [] }), /503/);
});

test("CLI providers route lightweight background tasks to fast models and honor reasoning effort defaults including max", async () => {
  const claudeDefault = new ClaudeCliProvider({
    bin: "/fake/claude",
    env: { CLAUDE_CLI_MODEL: "claude-opus-5-5", CLAUDE_CLI_REASONING_EFFORT: "max" }
  });
  assert.equal(claudeDefault.resolveModel(), "claude-opus-5-5");
  assert.equal(claudeDefault.resolveModel({ task: "chat" }), "claude-opus-5-5");
  assert.equal(claudeDefault.resolveModel({ task: "observer" }), "haiku");
  assert.equal(claudeDefault.resolveModel({ task: "scrutiny" }), "haiku");
  assert.equal(claudeDefault.resolveModel({ task: "triage" }), "haiku");
  assert.equal(claudeDefault.resolveModel({ task: "classify" }), "haiku");

  const claudeSupport = claudeDefault.reasoningEffortSupport();
  assert.ok(claudeSupport.options.includes("max"), "CLAUDE_CLI_EFFORTS must include max");
  assert.equal(claudeSupport.configuredDefault, "max");

  let capturedClaudeArgs = null;
  const claudeRun = new ClaudeCliProvider({
    bin: "/fake/claude",
    env: { CLAUDE_CLI_MODEL: "claude-opus-5-5", CLAUDE_CLI_REASONING_EFFORT: "max", CLAUDE_CLI_FAST_MODEL: "sonnet" },
    run: async (_bin, args) => {
      capturedClaudeArgs = args;
      return { code: 0, stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "ok", tool_calls: [] } }) };
    }
  });
  assert.equal(claudeRun.resolveModel({ task: "condense" }), "sonnet");
  await claudeRun.generate({ input: "deep question", task: "chat", messages: [] });
  assert.equal(capturedClaudeArgs[capturedClaudeArgs.indexOf("--effort") + 1], "max");

  const codexConfigured = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/fake/codex",
    env: {
      CODEX_CLI_MODEL: "gpt-6.2-sol",
      CODEX_CLI_FAST_MODEL: "gpt-6-luna",
      OPENAI_REASONING_EFFORT_TASK_CHAT: "high"
    }
  });
  assert.equal(codexConfigured.resolveModel({ task: "chat" }), "gpt-6.2-sol");
  assert.equal(codexConfigured.resolveModel({ task: "sweep" }), "gpt-6-luna");
  assert.equal(codexConfigured.resolveModel({ task: "extract" }), "gpt-6-luna");
  assert.equal(codexConfigured.reasoningEffortSupport().configuredDefault, "high");

  const codexDirectEffort = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/fake/codex",
    env: {
      CODEX_CLI_MODEL: "gpt-6.2-sol",
      CODEX_CLI_REASONING_EFFORT: "xhigh",
      OPENAI_REASONING_EFFORT_TASK_CHAT: "low"
    }
  });
  assert.equal(codexDirectEffort.reasoningEffortSupport().configuredDefault, "xhigh");
});

test("createModelProvider forwards env/dataDir and falls back to signed-in claude-cli / codex-cli before deterministic", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-w2-auto-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const emptyHome = path.join(dir, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  // Isolated empty env / HOME -> DeterministicModelProvider
  const det = createModelProvider({ env: { PATH: "", HOME: emptyHome }, dataDir, mobile: false });
  assert.ok(det instanceof DeterministicModelProvider);

  // Signed-in codex-cli only -> auto selects codex-cli
  const codexHome = path.join(dir, "codex-only-home");
  const { binDir: codexBinDir } = makeFakeBin(codexHome, "codex");
  fs.mkdirSync(path.join(codexHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(codexHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "ok" } }));
  const autoCodex = createModelProvider({ env: { PATH: codexBinDir, HOME: codexHome }, dataDir, mobile: false, failover: false });
  assert.equal(autoCodex.name, "codex-cli");

  // Signed-in claude-cli -> auto prefers claude-cli before codex-cli & deterministic
  const claudeHome = path.join(dir, "claude-home");
  const { binDir: claudeBinDir } = makeFakeBin(claudeHome, "claude");
  fs.mkdirSync(path.join(claudeHome, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "ok" } }));
  const autoClaude = createModelProvider({ env: { PATH: claudeBinDir, HOME: claudeHome }, dataDir, mobile: false, failover: false });
  assert.equal(autoClaude.name, "claude-cli");
});

test("isFirstRun, WIZARD_FIELDS, and renderAdvancedWizard support $0 CLI subscription providers", () => {
  assert.equal(isFirstRun({}), true);
  assert.equal(isFirstRun({ OPENAGI_PROVIDER: "auto" }), true);
  assert.equal(isFirstRun({ OPENAGI_PROVIDER: "claude-cli" }), false);
  assert.equal(isFirstRun({ OPENAGI_PROVIDER: "codex-cli" }), false);
  assert.equal(isFirstRun({ OPENAGI_PROVIDER: "chatgpt" }), false);
  assert.equal(isFirstRun({ OPENAGI_PROVIDER: "local" }), false);
  assert.equal(isFirstRun({ OPENAGI_PROVIDER: "on-device" }), false);
  assert.equal(isFirstRun({ ANTHROPIC_API_KEY: "sk-ant" }), false);
  assert.equal(isFirstRun({ OPENAI_API_KEY: "sk-oai" }), false);
  assert.equal(isFirstRun({ OPENAGI_LOCAL_MODEL: "llama3.2" }), false);
  assert.equal(isFirstRun({ OPENAGI_AUTH_TOKEN: "tok" }), false);

  for (const field of [
    "OPENAGI_FLEET_SUPERVISOR",
    "OPENAGI_FLEET_PASEO",
    "OPENAGI_OWNER_NAME",
    "CLAUDE_CLI_MODEL",
    "CODEX_CLI_MODEL"
  ]) {
    assert.ok(SETUP_FIELDS.includes(field), `SETUP_FIELDS must include ${field}`);
  }

  const advHtml = renderAdvancedWizard({ existingEnv: { OPENAGI_PROVIDER: "claude-cli" } });
  assert.match(advHtml, /name="OPENAGI_PROVIDER" value="claude-cli" checked/);
  assert.match(advHtml, /name="OPENAGI_PROVIDER" value="codex-cli"/);
  assert.match(advHtml, /name="OPENAGI_PROVIDER" value="local"/);
});

test("renderModelSetup auto-detects ready CLI/ChatGPT subscriptions with Ready ($0 API key) badges and pre-selection", () => {
  const htmlClaude = renderModelSetup({
    proposedToken: "tok",
    existingEnv: {},
    detectedProviders: { claudeCli: true, codexCli: true, chatgpt: false }
  });
  assert.match(htmlClaude, /value="claude-cli" checked/);
  assert.match(htmlClaude, /data-selected="claude-cli"/);
  assert.equal((htmlClaude.match(/Ready \(\$0 API key\)/g) ?? []).length, 2);

  const htmlCodex = renderWizard({
    proposedToken: "tok",
    existingEnv: {},
    detectedProviders: { claudeCli: false, codexCli: true, chatgpt: false }
  });
  assert.match(htmlCodex, /value="codex-cli" checked/);
  assert.match(htmlCodex, /Ready \(\$0 API key\)/);

  const htmlChatgpt = renderModelSetup({
    proposedToken: "tok",
    existingEnv: {},
    detectedProviders: { claudeCli: false, codexCli: false, chatgpt: true }
  });
  assert.match(htmlChatgpt, /value="chatgpt" checked/);
  assert.match(htmlChatgpt, /Ready \(\$0 API key\)/);
});

test("hosted-interface /setup/test returns actionable CLI auth errors and dashboard provider switch includes CLI/ChatGPT/local", async (t) => {
  const keys = ["OPENAGI_DATA_DIR", "OPENAGI_AUTH_TOKEN", "OPENAGI_PROVIDER", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-w2-hosted-"));
  process.env.OPENAGI_DATA_DIR = dir;
  process.env.OPENAGI_AUTH_TOKEN = "owner";
  _resetDataDirCache();

  const failingClaude = new ClaudeCliProvider({
    bin: "/fake/claude",
    transientRetries: 0,
    run: async () => ({ code: 1, stdout: "", stderr: "Error: Not logged in" })
  });
  const runtime = createDefaultRuntime({ modelProvider: failingClaude });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir: dir });
  const address = await app.listen();
  t.after(async () => {
    await app.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetDataDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1) /setup/test returns actionable CLI login error instead of API-key/billing message
  const testRes = await fetch(`${address.url}/setup/test`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer owner" },
    body: JSON.stringify({})
  });
  assert.equal(testRes.status, 400);
  const testBody = await testRes.json();
  assert.match(testBody.message, /claude auth login/i);
  assert.doesNotMatch(testBody.message, /Check your key, model access, billing/i);

  // 2) Dashboard HTML includes ClaudeCliProvider/CodexCliProvider labels and renderProviderSwitch options
  const pageRes = await fetch(`${address.url}/`, { headers: { authorization: "Bearer owner" } });
  const html = await pageRes.text();
  assert.match(html, /ClaudeCliProvider:\s*"Claude Code CLI"/);
  assert.match(html, /CodexCliProvider:\s*"Codex CLI"/);

  const fnSrc = html.match(/function renderProviderSwitch\(provider\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(fnSrc);
  const host = {};
  const select = {};
  const ctx = vm.createContext({
    $: (id) => (id === "providerSwitch" ? host : select),
    document: { activeElement: null },
    escapeHtml: (v) => String(v)
  });
  vm.runInContext(fnSrc, ctx);
  ctx.renderProviderSwitch({
    preference: "claude-cli",
    available: { claudeCli: true, codexCli: true, chatgpt: true, local: true }
  });
  assert.match(host.innerHTML, /<option value="claude-cli" selected>/);
  assert.match(host.innerHTML, /<option value="codex-cli">/);
  assert.match(host.innerHTML, /<option value="chatgpt">/);
  assert.match(host.innerHTML, /<option value="local">/);
});
