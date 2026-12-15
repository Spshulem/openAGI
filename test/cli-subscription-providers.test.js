import { codexPlanHome } from "./support/codex-plan-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ClaudeCliProvider,
  CodexCliProvider,
  claudeCliStatus,
  codexCliStatus,
  extractCliFailureDetail
} from "../src/cli-subscription-providers.js";
import { FailoverModelProvider, createModelProvider } from "../src/model-provider.js";
import { classifyAgentFailure, isTransientProviderError } from "../src/agent-failure.js";

test("claudeCliStatus and codexCliStatus detect host binary and account config safely", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cli-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeClaude = path.join(binDir, "claude");
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(fakeClaude, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.writeFileSync(fakeCodex, "#!/bin/sh\necho ok\n", { mode: 0o755 });

  // No ~/.claude or ~/.codex auth yet
  assert.equal(claudeCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);
  assert.equal(codexCliStatus({ env: { PATH: binDir }, homeDir: dir }).available, false);

  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }));
  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "fixture" } }));

  const cStatus = claudeCliStatus({ env: { PATH: binDir, CLAUDE_CLI_MODEL: "claude-opus-4-7" }, homeDir: dir });
  assert.equal(cStatus.available, true);
  assert.equal(cStatus.model, "claude-opus-4-7");

  const xStatus = codexCliStatus({ env: { PATH: binDir, CODEX_CLI_MODEL: "gpt-5.4" }, homeDir: dir });
  assert.equal(xStatus.available, true);
  assert.equal(xStatus.model, "gpt-5.4");
});

test("ClaudeCliProvider strips ANTHROPIC_API_KEY and runs multi-hop tool loop via ToolRegistry", async () => {
  let hop = 0;
  let capturedEnv = null;
  let capturedArgs = null;
  const streamed = [];
  const provider = new ClaudeCliProvider({
    bin: "/usr/local/bin/claude-stub",
    model: "claude-sonnet-4-6",
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp", ANTHROPIC_API_KEY: "sk-ant-should-not-leak" },
    run: async (_bin, args, opts) => {
      hop += 1;
      capturedArgs = args;
      capturedEnv = opts.env;
      if (hop === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            subtype: "success",
            structured_output: {
              reply: "",
              tool_calls: [{ name: "echo_tool", arguments_json: "{\"msg\":\"hello\"}" }]
            }
          })
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          subtype: "success",
          structured_output: {
            reply: "Tool echoed hello cleanly.",
            tool_calls: []
          }
        })
      };
    }
  });

  const registry = {
    toOpenAITools: () => [{ type: "function", name: "echo_tool", description: "Echo", parameters: {} }],
    invoke: async (name, args) => ({ ok: true, result: { echoed: `${name}:${args.msg}` } })
  };

  const result = await provider.generate({
    input: "echo hello",
    messages: [],
    toolRegistry: registry,
    agent: { name: "OpenAGI" },
    onTextDelta: (ev) => streamed.push(ev.text)
  });

  assert.equal(result.provider, "claude-cli");
  assert.equal(result.model, "claude-sonnet-4-6");
  assert.equal(result.text, "Tool echoed hello cleanly.");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].result.result.echoed, "echo_tool:hello");
  assert.deepEqual(streamed, ["Tool echoed hello cleanly."]);
  assert.equal(capturedEnv.ANTHROPIC_API_KEY, undefined);
  assert.ok(capturedArgs.includes("--safe-mode"));
  assert.ok(capturedArgs.includes("--no-session-persistence"));
});

test("CodexCliProvider strips OPENAI_API_KEY, passes out-schema, and completes multi-hop turn", async () => {
  let hop = 0;
  let capturedEnv = null;
  const provider = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/usr/local/bin/codex-stub",
    model: "gpt-5.4",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp",
      OPENAI_API_KEY: "sk-openai-should-not-leak",
      CODEX_LB_API_KEY: "lb-pass"
    },
    run: async (_bin, args) => {
      hop += 1;
      assert.ok(args.includes("--ignore-user-config"));
      assert.ok(args.includes('model_provider="openai"'));
      assert.ok(args.includes('forced_login_method="chatgpt"'));
      const outIdx = args.indexOf("-o");
      assert.ok(outIdx >= 0);
      const outFile = args[outIdx + 1];
      const payload = hop === 1
        ? { reply: "", tool_calls: [{ name: "ping", arguments_json: "{}" }] }
        : { reply: "Pong from Codex account.", tool_calls: [] };
      fs.writeFileSync(outFile, JSON.stringify(payload));
      return { code: 0, stdout: "", stderr: "" };
    }
  });

  // Spy via wrapper to capture opts.env cleanly
  const origRun = provider.run;
  provider.run = async (bin, args, opts) => {
    capturedEnv = opts.env;
    return await origRun(bin, args, opts);
  };

  const registry = {
    toOpenAITools: () => [{ type: "function", name: "ping", description: "Ping", parameters: {} }],
    invoke: async () => ({ ok: true, result: { pong: true } })
  };

  const res = await provider.generate({ input: "ping", messages: [], toolRegistry: registry });
  assert.equal(res.provider, "codex-cli");
  assert.equal(res.text, "Pong from Codex account.");
  assert.equal(res.toolCalls.length, 1);
  assert.equal(capturedEnv.OPENAI_API_KEY, undefined);
  assert.equal(capturedEnv.CODEX_LB_API_KEY, undefined);
});

test("Codex CLI timeout follows CODEX_CLI_TIMEOUT_MS and expands high reasoning by default", async () => {
  const observed = [];
  const makeProvider = (env, effort) => new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/usr/local/bin/codex-stub",
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp", ...env },
    run: async (_bin, args, opts) => {
      observed.push(opts.timeoutMs);
      fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ reply: "ok", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    }
  });

  await makeProvider({ CODEX_CLI_TIMEOUT_MS: "420000" }, "high").generate({ input: "wait", reasoningEffort: "high" });
  await makeProvider({}, "high").generate({ input: "wait", reasoningEffort: "high" });
  assert.deepEqual(observed, [420_000, 600_000]);
});

test("a Claude plan failure is actionable, sanitized and not retried as transient HTTP 429", async () => {
  let attempts = 0;
  const provider = new ClaudeCliProvider({ bin: "/stub/claude", env: {}, retryDelayMs: 0,
    run: async () => {
      attempts++;
      return { code: 1, stderr: "ERROR: HTTP 429 You've hit your session limit. PRIVATE_DETAIL" };
    }
  });
  await assert.rejects(provider.generate({ input: "status" }), error => {
    const publicError = classifyAgentFailure(error);
    assert.equal(publicError.code, "provider-rate-limit");
    assert.match(publicError.message, /Claude subscription limit/);
    assert.doesNotMatch(publicError.message, /PRIVATE_DETAIL/);
    return true;
  });
  assert.equal(attempts, 1);
  assert.equal(classifyAgentFailure({ code: "claude-login-required" }).code, "provider-auth");
});

test("a Codex plan limit is neither an API budget error nor a transient retry", async () => {
  let attempts = 0;
  const provider = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/stub/codex",
    retryDelayMs: 0,
    run: async () => {
      attempts += 1;
      return { code: 1, stderr: "ERROR: HTTP 429 usage_limit_reached: You've hit your usage limit." };
    }
  });
  await assert.rejects(provider.generate({ input: "test" }), error => {
    const failure = classifyAgentFailure(error);
    assert.equal(failure.code, "provider-rate-limit");
    assert.match(failure.message, /Codex subscription limit/);
    return true;
  });
  assert.equal(attempts, 1);
});

test("Codex tool receipts fail over to Claude without replaying the completed tool", async () => {
  let codexHops = 0;
  let claudeCalls = 0;
  const codex = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/stub/codex",
    retryDelayMs: 0,
    run: async (_bin, args) => {
      codexHops += 1;
      if (codexHops === 1) {
        fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({
          reply: "",
          tool_calls: [{ name: "read_state", arguments_json: '{"id":"item-1"}' }]
        }));
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "ERROR: HTTP 429 usage_limit_reached: You've hit your usage limit." };
    }
  });
  const claude = new ClaudeCliProvider({
    bin: "/stub/claude",
    run: async () => {
      claudeCalls += 1;
      return {
        code: 0,
        stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "Finished from the existing receipt.", tool_calls: [] } }),
        stderr: ""
      };
    }
  });
  let toolCalls = 0;
  const result = await new FailoverModelProvider(codex, [claude]).generate({
    input: "Read the item and report back.",
    toolRegistry: {
      invoke: async () => {
        toolCalls += 1;
        return { ok: true, result: { status: "ready" } };
      }
    }
  });
  assert.equal(result.provider, "claude-cli");
  assert.equal(result.failoverFrom, "codex-cli");
  assert.equal(codexHops, 2);
  assert.equal(claudeCalls, 1);
  assert.equal(toolCalls, 1);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, "read_state");
});

test("an explicit subscription never silently selects paid API keys", async () => {
  const env = { OPENAI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key", HOME: "/missing", PATH: "" };
  for (const preferred of ["codex-cli", "chatgpt"]) {
    const provider = createModelProvider({ env, preferred, mobile: false, dataDir: "/missing" });
    assert.equal(provider.name, preferred);
    assert.equal(provider.isConfigured(), false);
    assert.equal(provider.fallbacks, undefined);
    await assert.rejects(provider.generate({ input: "test" }), /login|sign.in/i);
  }
  const optedIn = createModelProvider({ env, preferred: "codex-cli", fallbackProviders: ["openai"], mobile: false });
  assert.equal(optedIn.fallbacks.length, 1);
});

test("createModelProvider selects claude-cli and codex-cli when preferred and configured", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cli-factory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "claude"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "codex"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }));
  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "fixture" } }));

  const c = createModelProvider({ preferred: "claude-cli", mobile: false, claudeCli: { env: { PATH: binDir }, homeDir: dir } });
  assert.equal(c.name, "claude-cli");

  const x = createModelProvider({ preferred: "codex-cli", mobile: false, codexCli: { env: { PATH: binDir }, homeDir: dir } });
  assert.equal(x.name, "codex-cli");
});

test("ClaudeCliProvider spills large system prompts (>=32KB) to --system-prompt-file to prevent spawn E2BIG", async () => {
  let seenArgs = null;
  let fileContentDuringRun = null;
  let promptFilePath = null;
  const bigInstructions = "X".repeat(40 * 1024);
  const provider = new ClaudeCliProvider({
    bin: "/fake/claude",
    run: async (_cmd, args) => {
      seenArgs = args;
      const idx = args.indexOf("--system-prompt-file");
      if (idx >= 0) {
        promptFilePath = args[idx + 1];
        fileContentDuringRun = fs.readFileSync(promptFilePath, "utf8");
      }
      return {
        code: 0,
        stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "OK", tool_calls: [] } }),
        stderr: ""
      };
    }
  });
  const res = await provider.generate({ input: "ping", instructions: bigInstructions, messages: [] });
  assert.equal(res.text, "OK");
  assert.ok(seenArgs.includes("--system-prompt-file"), "must use --system-prompt-file for >=32KB prompts");
  assert.ok(!seenArgs.includes("--system-prompt"), "must not pass huge system prompt inline on argv");
  assert.ok(fileContentDuringRun && fileContentDuringRun.includes(bigInstructions));
  assert.equal(fs.existsSync(promptFilePath), false, "temp prompt file must be cleaned up after turn");
});

test("ClaudeCliProvider and CodexCliProvider handle >256KB prompts without oversized argv (no spawn E2BIG)", async () => {
  const hugePrompt = "U".repeat(280 * 1024);
  const hugeSystem = "S".repeat(280 * 1024);

  let claudeArgs = null;
  let claudeInput = null;
  let claudeSysContent = null;
  const claude = new ClaudeCliProvider({
    bin: "/fake/claude",
    run: async (_cmd, args, opts) => {
      claudeArgs = args;
      claudeInput = opts.input;
      const idx = args.indexOf("--system-prompt-file");
      assert.ok(idx >= 0, "ClaudeCliProvider must spill >256KB system prompt to --system-prompt-file");
      claudeSysContent = fs.readFileSync(args[idx + 1], "utf8");
      return {
        code: 0,
        stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "Claude huge ok", tool_calls: [] } }),
        stderr: ""
      };
    }
  });
  const cRes = await claude.generate({ input: hugePrompt, instructions: hugeSystem, messages: [] });
  assert.equal(cRes.text, "Claude huge ok");
  assert.ok(claudeArgs.every((a) => Buffer.byteLength(String(a), "utf8") < 4096), "no Claude argv entry may exceed 4KB");
  assert.ok(Buffer.byteLength(claudeInput, "utf8") >= 280 * 1024, "huge user prompt must travel over stdin");
  assert.ok(claudeSysContent.includes(hugeSystem), "huge system prompt must travel via --system-prompt-file");

  let codexArgs = null;
  let codexInput = null;
  const codex = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/fake/codex",
    run: async (_cmd, args, opts) => {
      codexArgs = args;
      codexInput = opts.input;
      const outIdx = args.indexOf("-o");
      fs.writeFileSync(args[outIdx + 1], JSON.stringify({ reply: "Codex huge ok", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    }
  });
  const xRes = await codex.generate({ input: hugePrompt, instructions: hugeSystem, messages: [] });
  assert.equal(xRes.text, "Codex huge ok");
  assert.ok(codexArgs.every((a) => Buffer.byteLength(String(a), "utf8") < 4096), "no Codex argv entry may exceed 4KB");
  assert.ok(Buffer.byteLength(codexInput, "utf8") >= 560 * 1024, "Codex combined huge prompt must travel over stdin");
});

test("CodexCliProvider extracts trailing 503 overload behind MCP startup noise, retries once, and enables FailoverModelProvider to Claude", async () => {
  const noisy503Stderr = [
    '2026-12-10T04:52:38.726Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed',
    '2026-12-10T04:52:38.728Z  WARN codex_mcp_startup: MCP server unavailable server_name="pixellab" reason="initialization failed"',
    "WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively.",
    "OpenAI Codex v0.174.0",
    "--------",
    "workdir: /tmp/openagi-codex-turn-abc",
    "model: gpt-6.2-sol",
    "provider: codex-lb",
    "approval: never",
    "sandbox: read-only",
    "--------",
    'ERROR: unexpected status 503 Service Unavailable: auth_unavailable: no auth available (providers=codex, model=gpt-6.2-sol; last upstream error: server_is_overloaded: Our servers are currently overloaded. Please try again later.)'
  ].join("\n");

  const extracted = extractCliFailureDetail({ stderr: noisy503Stderr });
  assert.equal(extracted.status, 503);
  assert.match(extracted.detail, /503 Service Unavailable/i);
  assert.match(extracted.detail, /server_is_overloaded/i);
  assert.doesNotMatch(extracted.detail, /pixellab/i);

  // 1) Transient retry recovers on attempt 2
  let retryCalls = 0;
  const recoveringCodex = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/fake/codex",
    model: "gpt-6.2-sol",
    transientRetries: 1,
    retryDelayMs: 1,
    run: async (_bin, args) => {
      retryCalls += 1;
      if (retryCalls === 1) {
        return { code: 1, stdout: "", stderr: noisy503Stderr };
      }
      const outIdx = args.indexOf("-o");
      fs.writeFileSync(args[outIdx + 1], JSON.stringify({ reply: "Recovered on attempt 2", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    }
  });
  const recovered = await recoveringCodex.generate({ input: "yes 92", messages: [] });
  assert.equal(retryCalls, 2);
  assert.equal(recovered.text, "Recovered on attempt 2");

  // 2) Persistent 503 classifies as provider-transient (not agent-error) and fails over to ClaudeCliProvider
  let persistentCodexCalls = 0;
  const overloadedCodex = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/fake/codex",
    model: "gpt-6.2-sol",
    transientRetries: 1,
    retryDelayMs: 1,
    run: async () => {
      persistentCodexCalls += 1;
      return { code: 1, stdout: "", stderr: noisy503Stderr };
    }
  });
  await assert.rejects(
    () => overloadedCodex.generate({ input: "yes 92", messages: [] }),
    (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.openagiProvider, "codex-cli");
      assert.equal(isTransientProviderError(err), true);
      const pub = classifyAgentFailure(err);
      assert.equal(pub.code, "provider-transient");
      assert.match(pub.message, /codex-cli, HTTP 503/i);
      return true;
    }
  );
  assert.equal(persistentCodexCalls, 2);

  const claudeFallback = new ClaudeCliProvider({
    bin: "/fake/claude",
    model: "claude-sonnet-5-5",
    run: async () => ({
      code: 0,
      stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "Handled by Claude failover.", tool_calls: [] } }),
      stderr: ""
    })
  });
  const failover = new FailoverModelProvider(overloadedCodex, [claudeFallback]);
  const failoverRes = await failover.generate({ input: "yes 92", messages: [] });
  assert.equal(failoverRes.provider, "claude-cli");
  assert.equal(failoverRes.failoverFrom, "codex-cli");
  assert.equal(failoverRes.text, "Handled by Claude failover.");
});

test("a binary override cannot bypass ChatGPT authentication", async () => {
  const homeDir = codexPlanHome();
  const authFile = path.join(homeDir, ".codex", "auth.json");
  let calls = 0;
  const provider = new CodexCliProvider({ bin: "/stub/codex", env: {}, homeDir,
    run: async () => { calls++; } });
  for (const auth of [{}, { auth_mode: "apikey", OPENAI_API_KEY: "fixture" }]) {
    fs.writeFileSync(authFile, JSON.stringify(auth));
    assert.equal(provider.isConfigured(), false);
    await assert.rejects(provider.generate({ input: "test" }), { code: "codex-login-required" });
  }
  assert.equal(calls, 0);
});

test("Codex still sees the claimed assignment after inspecting several other records", async () => {
  const prompts = [];
  const calls = ["agent_pick_next", "read_diff", "read_branch", "check_build", "check_reviews"];
  const provider = new CodexCliProvider({
    homeDir: codexPlanHome(), env: {}, bin: "/stub/codex", maxToolHops: 8,
    run: async (_bin, args, { input }) => {
      const name = calls[prompts.length];
      prompts.push(input);
      fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify(name
        ? { reply: "", tool_calls: [{ name, arguments_json: "{}" }] }
        : { reply: "Checked", tool_calls: [] }));
      return { code: 0, stdout: "", stderr: "" };
    }
  });
  const brief = "Review the portfolio. ".repeat(425) + "Keep the project open across versions.";
  await provider.generate({ input: "Check agent queue", toolRegistry: {
    invoke: async (name) => ({ ok: true, result: name === "agent_pick_next"
      ? { task: { id: "task_projects", description: brief } }
      : { evidence: "x".repeat(1600) } })
  } });
  assert.ok(prompts.at(-1).includes(brief), "the owner brief disappeared before the final check");
  assert.match(prompts.at(-1), /tool output trimmed: read_diff/);
});

test("local CLI model discovery requests capabilities without a prompt or hub credentials", async t => {
  const { localModels } = await import("../src/supervisor-catalog.js");
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-cli-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const env = { HOME: homeDir, PATH: homeDir, OPENAI_API_KEY: "private", ANTHROPIC_AUTH_TOKEN: "proxy", OPENAGI_AUTH_TOKEN: "hub" };
  for (const kind of ["claude", "codex", "agy"]) {
    const bin = path.join(homeDir, kind);
    fs.writeFileSync(bin, "#!" + process.execPath + "\n" + [
      "if(process.env.OPENAI_API_KEY || process.env.OPENAGI_AUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN) process.exit(1)",
      "if(process.argv[2]==='models'){console.log('  gemini-7-blue'); process.exit(0)}",
      "const emit = x=>console.log(JSON.stringify(x))",
      "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
      " const m=JSON.parse(line);",
      " if(m.method==='initialize') emit({id:1,result:{}});",
      " else if(m.method==='model/list') emit({id:2,result:{data:[{model:'gpt-new'}, {model:'gpt-secret',hidden:true}]}});",
      " else if(m.request?.subtype==='initialize') emit({type:'control_response', response:{request_id:m.request_id,response:{models:[{value:'opus-next'}]}}});",
      " else if(m.method!=='initialized') process.exit(1);",
      "})"
    ].join("\n"), { mode: 0o700 });
  }
  const ids = async kind => (await localModels(kind, { env, homeDir, subscription: true })).map(m => m.id);
  assert.deepEqual(await ids("claude"), ["opus-next"]);
  assert.deepEqual(await ids("codex"), ["gpt-new"]);
  assert.deepEqual(await ids("agy"), ["gemini-7-blue"]);
});
