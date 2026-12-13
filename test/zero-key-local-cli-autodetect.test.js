import { codexPlanHome } from "./support/codex-plan-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCliChildEnv,
  ClaudeCliProvider,
  CodexCliProvider,
  claudeCliStatus,
  codexCliStatus,
  verifyCodexCliStatus,
  findCliBinary
} from "../src/cli-subscription-providers.js";
import { createModelProvider, DeterministicModelProvider } from "../src/model-provider.js";
import { createDefaultRuntime, createHostedInterface } from "../src/index.js";
import { _resetDataDirCache } from "../src/data-dir.js";

test("cold Codex primary awaits the login probe before an opted-in API fallback", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-primary-probe-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const bin = makeExec(path.join(homeDir, "bin", "codex"));
  fs.mkdirSync(path.join(homeDir, ".codex"));
  fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), 'cli_auth_credentials_store = "auto"');
  fs.writeFileSync(bin, '#!/bin/sh\necho "Logged in using ChatGPT" >&2\n');
  let apiCalls = 0;
  const chain = createModelProvider({
    homeDir, env: { HOME: homeDir, PATH: "/usr/bin:/bin", OPENAI_API_KEY: "mock" },
    preferred: "codex-cli", fallbackProviders: ["openai"], mobile: false,
    codexCli: { bin, run: async (_, args) => {
      fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ reply: "from plan", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    } }
  });
  chain.fallbacks[0].generate = async () => { apiCalls++; return { text: "paid" }; };
  assert.equal(chain.primary.isConfigured(), false);
  assert.equal((await chain.generate({ input: "ping", messages: [] })).text, "from plan");
  assert.equal(apiCalls, 0);
});

function makeExec(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  return filePath;
}

test("findCliBinary discovers ~/.claude/local, Volta, Bun, and newest NVM Node version safely", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-find-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) ~/.claude/local (official Claude Code native installer)
  const claudeHome = path.join(root, "home-claude-local");
  const claudeLocalBin = makeExec(path.join(claudeHome, ".claude", "local", "claude"));
  assert.equal(
    findCliBinary("claude", { env: { PATH: "/usr/bin:/bin" }, homeDir: claudeHome }),
    claudeLocalBin
  );

  // 2) Volta
  const voltaHome = path.join(root, "home-volta");
  const voltaCodex = makeExec(path.join(voltaHome, ".volta", "bin", "codex"));
  assert.equal(
    findCliBinary("codex", { env: { PATH: "/usr/bin:/bin" }, homeDir: voltaHome }),
    voltaCodex
  );

  // 3) Bun
  const bunHome = path.join(root, "home-bun");
  const bunClaude = makeExec(path.join(bunHome, ".bun", "bin", "claude"));
  assert.equal(
    findCliBinary("claude", { env: { PATH: "/usr/bin:/bin" }, homeDir: bunHome }),
    bunClaude
  );

  // 4) NVM: sorts semver descending so v22.14.0 beats v20.11.1 and v9.0.0
  const nvmHome = path.join(root, "home-nvm");
  makeExec(path.join(nvmHome, ".nvm", "versions", "node", "v9.0.0", "bin", "codex"));
  makeExec(path.join(nvmHome, ".nvm", "versions", "node", "v20.11.1", "bin", "codex"));
  const newestNvmCodex = makeExec(path.join(nvmHome, ".nvm", "versions", "node", "v22.14.0", "bin", "codex"));
  makeExec(path.join(nvmHome, ".nvm", "versions", "node", "v22.2.0", "bin", "codex"));
  assert.equal(
    findCliBinary("codex", { env: { PATH: "/usr/bin:/bin" }, homeDir: nvmHome }),
    newestNvmCodex
  );

  // 5) Mock fs without readdirSync works cleanly without throwing
  const mockTarget = "/mock/home/.bun/bin/claude";
  const mockFs = {
    constants: fs.constants,
    accessSync(p) {
      if (p !== mockTarget) throw new Error("ENOENT");
    },
    statSync(p) {
      if (p !== mockTarget) throw new Error("ENOENT");
      return { isFile: () => true };
    }
  };
  assert.equal(
    findCliBinary("claude", { env: { PATH: "/usr/bin:/bin" }, homeDir: "/mock/home", fs: mockFs }),
    mockTarget
  );
});

test("buildCliChildEnv enriches minimal macOS GUI PATH with node, Homebrew, user bins, and binPath dir", async () => {
  const homeDir = codexPlanHome();
  const nvmCodexBin = path.join(homeDir, ".nvm/versions/node/v22.14.0/bin/codex");
  const childEnv = buildCliChildEnv({
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: homeDir,
      OPENAI_API_KEY: "sk-must-not-leak"
    },
    homeDir,
    kind: "codex",
    binPath: nvmCodexBin
  });

  assert.equal(childEnv.OPENAI_API_KEY, undefined);
  const parts = childEnv.PATH.split(path.delimiter);
  assert.equal(parts.length, new Set(parts).size, "PATH must be deduplicated");
  assert.equal(parts[0], path.dirname(nvmCodexBin), "binary's own directory comes first so sibling node resolves");
  for (const required of [
    path.dirname(process.execPath),
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".claude", "local"),
    path.join(homeDir, ".ccodex", "bin"),
    path.join(homeDir, ".volta", "bin"),
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin"
  ]) {
    assert.ok(parts.includes(required), `Expected enriched PATH to include ${required}; got ${childEnv.PATH}`);
  }

  // ClaudeCliProvider and CodexCliProvider forward binPath to buildCliChildEnv
  let claudePathSeen = "";
  const claudeBin = path.join(homeDir, ".claude/local/claude");
  const claudeProvider = new ClaudeCliProvider({
    bin: claudeBin,
    env: { PATH: "/usr/bin:/bin", HOME: homeDir },
    homeDir,
    run: async (_bin, _args, opts) => {
      claudePathSeen = opts.env.PATH;
      return {
        code: 0,
        stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "ok", tool_calls: [] } })
      };
    }
  });
  await claudeProvider.generate({ input: "hi", messages: [] });
  assert.equal(claudePathSeen.split(path.delimiter)[0], path.dirname(claudeBin));

  let codexPathSeen = "";
  const codexProvider = new CodexCliProvider({
    bin: nvmCodexBin,
    env: { PATH: "/usr/bin:/bin", HOME: homeDir },
    homeDir,
    run: async (_bin, args, opts) => {
      codexPathSeen = opts.env.PATH;
      const outIdx = args.indexOf("-o");
      fs.writeFileSync(args[outIdx + 1], JSON.stringify({ reply: "ok", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    }
  });
  await codexProvider.generate({ input: "hi", messages: [] });
  assert.equal(codexPathSeen.split(path.delimiter)[0], path.dirname(nvmCodexBin));
});

test("claudeCliStatus and codexCliStatus detect macOS Keychain-backed sessions and expose installed/signedIn/bin", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-keychain-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // --- Claude ---
  const claudeHome = path.join(root, "claude-home");
  const claudeBin = makeExec(path.join(claudeHome, ".claude", "local", "claude"));
  fs.mkdirSync(path.join(claudeHome, ".claude"), { recursive: true });

  // Empty ~/.claude -> installed: true, signedIn: false, available: false
  let st = claudeCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: claudeHome });
  assert.equal(st.installed, true);
  assert.equal(st.bin, claudeBin);
  assert.equal(st.signedIn, false);
  assert.equal(st.available, false);

  // Empty {} ~/.claude.json -> still signedIn: false
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), "{}");
  st = claudeCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: claudeHome });
  assert.equal(st.installed, true);
  assert.equal(st.signedIn, false);
  assert.equal(st.available, false);

  // userID with numStartups === 0 -> still signedIn: false
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({ userID: "abc", numStartups: 0 }));
  st = claudeCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: claudeHome });
  assert.equal(st.signedIn, false);
  assert.equal(st.available, false);

  // macOS Keychain Claude Code: hasCompletedOnboarding: true
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  st = claudeCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: claudeHome });
  assert.equal(st.installed, true);
  assert.equal(st.bin, claudeBin);
  assert.equal(st.signedIn, true);
  assert.equal(st.available, true);

  // macOS Keychain Claude Code: userID + numStartups > 0
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({ userID: "usr-123", numStartups: 2 }));
  st = claudeCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: claudeHome });
  assert.equal(st.installed, true);
  assert.equal(st.signedIn, true);
  assert.equal(st.available, true);

  // --- Codex ---
  const codexHome = path.join(root, "codex-home");
  const codexBin = makeExec(path.join(codexHome, ".volta", "bin", "codex"));
  fs.mkdirSync(path.join(codexHome, ".codex"), { recursive: true });

  // Empty ~/.codex -> installed: true, signedIn: false, available: false
  let xSt = codexCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: codexHome });
  assert.equal(xSt.installed, true);
  assert.equal(xSt.bin, codexBin);
  assert.equal(xSt.signedIn, false);
  assert.equal(xSt.available, false);

  // Empty ~/.codex/sessions -> still signedIn: false
  fs.mkdirSync(path.join(codexHome, ".codex", "sessions"), { recursive: true });
  xSt = codexCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: codexHome });
  assert.equal(xSt.signedIn, false);
  assert.equal(xSt.available, false);

  fs.mkdirSync(path.join(codexHome, ".codex", "sessions", "2026"), { recursive: true });
  assert.equal(codexCliStatus({ env: { PATH: "/usr/bin:/bin" }, homeDir: codexHome }).available, false);
  fs.writeFileSync(path.join(codexHome, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"');
  fs.writeFileSync(codexBin, '#!/bin/sh\necho check >> "$HOME/probes"\n[ "$*" = "login status" ] && echo "Logged in using ChatGPT" >&2\n');
  const opts = { env: { PATH: "/usr/bin:/bin", HOME: codexHome }, homeDir: codexHome };
  // Sync health reads return before the subprocess can deliver its result.
  for (let i = 0; i < 4; i++) assert.equal(codexCliStatus(opts).available, false);
  const chain = createModelProvider({
    ...opts, preferred: "openai", openai: { apiKey: "mock" }, mobile: false,
    fallbackProviders: ["codex-cli"], budgetGuard: { enabled: true }
  });
  assert.equal(chain.fallbacks[0].isConfigured(), false);
  assert.equal(chain.budgetGuard, null);
  xSt = await verifyCodexCliStatus(opts);
  assert.equal(chain.fallbacks[0].isConfigured(), true);
  chain.primary.generate = async () => { throw Object.assign(new Error("Daily budget reached"), { code: "BUDGET_EXCEEDED" }); };
  chain.fallbacks[0].generate = async () => ({ text: "via plan" });
  assert.equal((await chain.generate({ input: "ping" })).text, "via plan");
  assert.equal(codexCliStatus(opts).available, true);
  assert.equal(fs.readFileSync(path.join(codexHome, "probes"), "utf8"), "check\n");
  fs.writeFileSync(codexBin, '#!/bin/sh\necho "Logged in using an API key" >&2\n');
  let attempts = 0;
  const provider = new CodexCliProvider({ ...opts, bin: codexBin, run: () => { attempts++; } });
  await assert.rejects(provider.generate({}), { code: "codex-login-required" });
  assert.equal(attempts, 0);
  assert.equal(codexCliStatus(opts).available, false);
  assert.equal(xSt.installed, true);
  assert.equal(xSt.bin, codexBin);
  assert.equal(xSt.signedIn, true);
  assert.equal(xSt.available, true);

  // Missing binary via isolated mock fs -> installed: false, bin: null
  const missingFs = {
    constants: fs.constants,
    accessSync() { throw new Error("ENOENT"); },
    statSync() { throw new Error("ENOENT"); },
    existsSync() { return false; },
    readFileSync() { throw new Error("ENOENT"); },
    readdirSync() { throw new Error("ENOENT"); }
  };
  const noClaude = claudeCliStatus({ env: { PATH: "" }, homeDir: "/no-such-home", fs: missingFs });
  assert.equal(noClaude.installed, false);
  assert.equal(noClaude.bin, null);
  assert.equal(noClaude.signedIn, false);
  assert.equal(noClaude.available, false);
  const noCodex = codexCliStatus({ env: { PATH: "" }, homeDir: "/no-such-home", fs: missingFs });
  assert.equal(noCodex.installed, false);
  assert.equal(noCodex.bin, null);
  assert.equal(noCodex.signedIn, false);
  assert.equal(noCodex.available, false);
});

test("DeterministicModelProvider gives consumer-friendly guidance without mentioning OPENAI_API_KEY or .openagi/.env", async (t) => {
  const prevOpenAI = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  t.after(() => {
    if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAI;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
  });

  const det = new DeterministicModelProvider();

  const general = await det.generate({ input: "What is on my calendar?" });
  assert.doesNotMatch(general.text, /OPENAI_API_KEY/);
  assert.doesNotMatch(general.text, /\.openagi\/\.env/);
  assert.match(general.text, /No AI model is connected yet/);
  assert.match(general.text, /Claude Code or Codex CLI \(\$0 API key\)/);

  const schedule = await det.generate({ input: "Remind me every day at 9am to check logs" });
  assert.doesNotMatch(schedule.text, /OPENAI_API_KEY/);
  assert.doesNotMatch(schedule.text, /\.openagi\/\.env/);
  assert.match(schedule.text, /no AI model is connected yet/i);
});

test("AgentHost lazily hot-upgrades _autoFallback DeterministicModelProvider when CLI auth appears, but never touches explicit DeterministicModelProvider", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-hot-upgrade-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const prevProvider = process.env.OPENAGI_PROVIDER;
  delete process.env.OPENAGI_PROVIDER;
  t.after(() => {
    if (prevProvider === undefined) delete process.env.OPENAGI_PROVIDER;
    else process.env.OPENAGI_PROVIDER = prevProvider;
  });

  // 1) Hot-upgrade to codex-cli once ~/.codex/auth.json appears
  const codexHome = path.join(root, "codex-home");
  const codexBin = makeExec(path.join(codexHome, ".volta", "bin", "codex"));
  const codexDataDir = path.join(root, "codex-data");
  fs.mkdirSync(codexDataDir, { recursive: true });

  let codexRunCount = 0;
  const initialDetForCodex = createModelProvider({
    dataDir: codexDataDir,
    homeDir: codexHome,
    env: { PATH: "/usr/bin:/bin", HOME: codexHome },
    mobile: false,
    failover: false,
    codexCli: {
      run: async (_bin, args) => {
        codexRunCount += 1;
        const outIdx = args.indexOf("-o");
        fs.writeFileSync(args[outIdx + 1], JSON.stringify({ reply: "Hot-upgraded Codex reply!", tool_calls: [] }));
        return { code: 0, stdout: "", stderr: "" };
      }
    }
  });
  assert.ok(initialDetForCodex instanceof DeterministicModelProvider);
  assert.equal(initialDetForCodex._autoFallback, true);
  assert.equal(initialDetForCodex._autoFallbackOptions.dataDir, codexDataDir);

  const codexRuntime = createDefaultRuntime({ modelProvider: initialDetForCodex });
  // Simulate user completing `codex login` while OpenAGI is running
  fs.mkdirSync(path.join(codexHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(codexHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "ok" } }));

  const codexTurn = await codexRuntime.agentHost.handleMessage({
    text: "Hello after codex login",
    sessionId: "upgrade-codex",
    channel: "local",
    routeTo: false
  });
  assert.equal(codexRunCount, 1);
  assert.equal(codexRuntime.agentHost.modelProvider.name, "codex-cli");
  assert.equal(codexRuntime.agentHost.modelProvider.resolveBinary(), codexBin);
  assert.equal(codexTurn.reply, "Hot-upgraded Codex reply!");

  // 2) Hot-upgrade to claude-cli once ~/.claude.json onboarding completes
  const claudeHome = path.join(root, "claude-home");
  makeExec(path.join(claudeHome, ".claude", "local", "claude"));
  const claudeDataDir = path.join(root, "claude-data");
  fs.mkdirSync(claudeDataDir, { recursive: true });

  let claudeRunCount = 0;
  const initialDetForClaude = createModelProvider({
    dataDir: claudeDataDir,
    homeDir: claudeHome,
    env: { PATH: "/usr/bin:/bin", HOME: claudeHome },
    mobile: false,
    failover: false,
    claudeCli: {
      run: async () => {
        claudeRunCount += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            subtype: "success",
            structured_output: { reply: "Hot-upgraded Claude reply!", tool_calls: [] }
          })
        };
      }
    }
  });
  assert.ok(initialDetForClaude instanceof DeterministicModelProvider);
  assert.equal(initialDetForClaude._autoFallback, true);

  const claudeRuntime = createDefaultRuntime({ modelProvider: initialDetForClaude });
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));

  const claudeTurn = await claudeRuntime.agentHost.handleMessage({
    text: "Hello after claude auth login",
    sessionId: "upgrade-claude",
    channel: "local",
    routeTo: false
  });
  assert.equal(claudeRunCount, 1);
  assert.equal(claudeRuntime.agentHost.modelProvider.name, "claude-cli");
  assert.equal(claudeTurn.reply, "Hot-upgraded Claude reply!");

  // 3) Explicitly injected new DeterministicModelProvider() & forceDeterministic MUST NEVER be hot-upgraded
  const forcedDet = createModelProvider({ forceDeterministic: true, dataDir: codexDataDir });
  assert.ok(forcedDet instanceof DeterministicModelProvider);
  assert.equal(forcedDet._autoFallback, undefined);

  const explicitDet = new DeterministicModelProvider();
  const explicitRuntime = createDefaultRuntime({ modelProvider: explicitDet });
  const explicitTurn = await explicitRuntime.agentHost.handleMessage({
    text: "Keep me deterministic",
    sessionId: "stay-det",
    channel: "local",
    routeTo: false
  });
  assert.equal(explicitRuntime.agentHost.modelProvider, explicitDet);
  assert.match(explicitTurn.reply, /Heard: "Keep me deterministic"/);
});

test("POST /setup/save passes dataDir when rebuilding modelProvider and GET /setup/status returns live CLI & ChatGPT status", async (t) => {
  const keys = [
    "OPENAGI_DATA_DIR",
    "OPENAGI_AUTH_TOKEN",
    "OPENAGI_PROVIDER",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENAGI_LOCAL_MODEL"
  ];
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-setup-datadir-"));
  const otherEnvDataDir = path.join(root, "other-env-data");
  const appDataDir = path.join(root, "app-data");
  fs.mkdirSync(otherEnvDataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  // Point OPENAGI_DATA_DIR elsewhere so POST /setup/save MUST explicitly pass `dataDir`
  // into createModelProvider({ dataDir, budgetGuard }) for ChatGPT auth in appDataDir to work.
  process.env.OPENAGI_DATA_DIR = otherEnvDataDir;
  _resetDataDirCache();

  fs.writeFileSync(
    path.join(appDataDir, "chatgpt-auth.json"),
    JSON.stringify({
      accessToken: "fake-access-token",
      refreshToken: "fake-refresh-token",
      planScopeGranted: true,
      accountEmail: "owner@example.com",
      expiresAt: Date.now() + 3600_000
    }),
    { mode: 0o600 }
  );

  const runtime = createDefaultRuntime({ modelProvider: new DeterministicModelProvider() });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir: appDataDir });
  const address = await app.listen();
  t.after(async () => {
    await app.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetDataDirCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) GET /setup/status returns claudeCli, codexCli, chatgpt alongside onDevice/availability
  const statusRes = await fetch(`${address.url}/setup/status`);
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(typeof statusBody.onDevice, "boolean");
  assert.equal(typeof statusBody.availability, "string");
  assert.equal(typeof statusBody.claudeCli?.installed, "boolean");
  assert.equal(typeof statusBody.claudeCli?.signedIn, "boolean");
  assert.equal(typeof statusBody.claudeCli?.available, "boolean");
  assert.equal(typeof statusBody.codexCli?.installed, "boolean");
  assert.equal(typeof statusBody.codexCli?.signedIn, "boolean");
  assert.equal(typeof statusBody.codexCli?.available, "boolean");
  assert.deepEqual(statusBody.chatgpt, { signedIn: true, email: "owner@example.com" });

  // 2) POST /setup/save rebuilds modelProvider with appDataDir so ChatGPTPlanProvider activates immediately
  const saveRes = await fetch(`${address.url}/setup/save`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      setupModel: true,
      OPENAGI_PROVIDER: "chatgpt",
      OPENAGI_AUTH_TOKEN: "owner-token"
    })
  });
  assert.equal(saveRes.status, 200);
  const active = runtime.agentHost.modelProvider;
  const inner = active?.primary ?? active;
  assert.equal(inner.name, "chatgpt");
  assert.equal(inner.dataDir, appDataDir);
});
