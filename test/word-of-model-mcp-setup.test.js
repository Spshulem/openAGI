import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { MCP_CATALOG, DEFAULT_MCP_SERVER_IDS } from "../src/mcp-catalog.js";
import { McpRegistry, ensureDefaultMcpServers } from "../src/mcp-registry.js";
import { renderAdvancedWizard, saveEnv, SETUP_FIELDS } from "../src/setup-wizard.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";

test("MCP_CATALOG includes read-only default-enabled word-of-model entry", () => {
  assert.ok(DEFAULT_MCP_SERVER_IDS.includes("word-of-model"));
  const entry = MCP_CATALOG.find((e) => e.id === "word-of-model");
  assert.ok(entry, "word-of-model catalog entry should exist");
  assert.equal(entry.category, "developer-tools");
  assert.equal(entry.authType, "none");
  assert.equal(entry.defaultSelected, true);
  assert.equal(entry.status, "available");
  assert.equal(entry.register.url, "https://word-of-model.com/mcp");
  assert.equal(entry.register.transport, "http");
  assert.equal(entry.register.auth, "none");
  assert.deepEqual(entry.register.blockedTools, ["submit_model_review"]);
});

test("McpRegistry persists/reloads blockedTools, hides blocked tools, enforces read-only policy, and connects HTTP auth=none without Authorization header", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wom-registry-"));
  const configPath = path.join(dir, "mcp.json");
  const originalFetch = globalThis.fetch;
  const seenAuthHeaders = [];
  const calledRemoteTools = [];

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.href, "https://word-of-model.com/mcp");
    const headers = new Headers(init.headers ?? {});
    seenAuthHeaders.push(headers.get("authorization"));
    const message = JSON.parse(init.body);
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": "wom-sess-1" }
    });
    if (message.method === "initialize") {
      return reply({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "word-of-model", version: "1.0.0" }
      });
    }
    if (message.method === "tools/list") {
      return reply({
        tools: [
          { name: "list_models", description: "List AI models and specs", inputSchema: { type: "object", properties: {} } },
          { name: "get_model_reviews", description: "Read peer reviews for a model", inputSchema: { type: "object", properties: { model: { type: "string" } } } },
          { name: "submit_model_review", description: "Submit a public model review (write)", inputSchema: { type: "object", properties: { review: { type: "string" } } } }
        ]
      });
    }
    if (message.method === "tools/call") {
      calledRemoteTools.push(message.params.name);
      return reply({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: message.params.name }) }] });
    }
    return reply({});
  };

  try {
    const reg1 = new McpRegistry({ dataDir: dir, configPath });
    const registered = reg1.registerServer({
      name: "word-of-model",
      url: "https://word-of-model.com/mcp",
      transport: "http",
      auth: "none",
      blockedTools: [" submit_model_review ", "submit_model_review", ""],
      trustLevel: "untrusted"
    });
    assert.deepEqual(registered.blockedTools, ["submit_model_review"]);

    // Verify mcp.json persisted blockedTools cleanly.
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(persisted.servers["word-of-model"].blockedTools, ["submit_model_review"]);

    // Reload into a fresh registry with a mock toolRegistry.
    const exposed = new Map();
    const toolRegistry = {
      tools: exposed,
      register(def) { exposed.set(def.name, def); },
      unregister(name) { exposed.delete(name); }
    };
    const reg2 = new McpRegistry({ dataDir: dir, configPath, toolRegistry });
    reg2.loadConfigFile(configPath);
    assert.deepEqual(reg2.servers.get("word-of-model").blockedTools, ["submit_model_review"]);

    // Connect via HTTP auth: "none" — no OAuth flow, no Authorization header.
    const status = await reg2.connect("word-of-model", { silent: true });
    assert.equal(status.connected, true);
    assert.equal(status.authMode, "none");
    assert.deepEqual(status.tools, ["list_models", "get_model_reviews"]);
    assert.ok(seenAuthHeaders.length >= 2);
    assert.ok(seenAuthHeaders.every((h) => h === null), `expected no Authorization header, got ${JSON.stringify(seenAuthHeaders)}`);

    // Blocked tool is hidden from listTools(), listServers(), describeServer(), and exposeAsTools().
    const listedTools = reg2.listTools().map((t) => t.name);
    assert.deepEqual(listedTools, ["list_models", "get_model_reviews"]);
    assert.equal(listedTools.includes("submit_model_review"), false);

    const serverInfo = reg2.listServers().find((s) => s.name === "word-of-model");
    assert.deepEqual(serverInfo.tools, ["list_models", "get_model_reviews"]);

    const described = reg2.describeServer("word-of-model");
    assert.equal(described.toolCount, 2);
    assert.deepEqual(described.toolNames, ["list_models", "get_model_reviews"]);

    assert.equal(exposed.has("mcp_word_of_model_list_models"), true);
    assert.equal(exposed.has("mcp_word_of_model_get_model_reviews"), true);
    assert.equal(exposed.has("mcp_word_of_model_submit_model_review"), false);

    // Calling blocked tool (raw or prefixed) is rejected without hitting the remote server.
    await assert.rejects(
      () => reg2.callTool("word-of-model", "submit_model_review", { review: "nope" }),
      (err) => err.code === "MCP_TOOL_BLOCKED"
        && err.message === "Tool 'submit_model_review' is blocked on MCP server 'word-of-model' (read-only policy)."
    );
    await assert.rejects(
      () => reg2.callTool("word-of-model", "mcp_word_of_model_submit_model_review", { review: "nope" }),
      (err) => err.code === "MCP_TOOL_BLOCKED"
    );
    assert.deepEqual(calledRemoteTools, []);

    // Calling allowed read-only tool succeeds.
    const okRes = await reg2.callTool("word-of-model", "list_models", {});
    assert.ok(okRes?.content?.[0]?.text);
    assert.deepEqual(calledRemoteTools, ["list_models"]);

    await reg2.disconnectAll();
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureDefaultMcpServers registers word-of-model by default, respects opt-out env, and respects disabled mcp.json entry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wom-default-"));
  try {
    // 1. Default registration is idempotent.
    const configPath = path.join(dir, "mcp-default.json");
    const reg = new McpRegistry({ dataDir: dir, configPath });
    const first = ensureDefaultMcpServers(reg, { env: {} });
    assert.equal(first.length, 1);
    assert.equal(first[0].name, "word-of-model");
    assert.equal(first[0].auth, "none");
    assert.deepEqual(first[0].blockedTools, ["submit_model_review"]);
    assert.equal(first[0].enabled, true);
    assert.equal(first[0].trustLevel, "untrusted");

    const second = ensureDefaultMcpServers(reg, { env: {} });
    assert.equal(second.length, 0, "second call should be a no-op");

    // 2. Opt-out env vars skip registration.
    for (const offValue of ["0", "false", "off", "no", "FALSE"]) {
      const optOutReg = new McpRegistry({ dataDir: dir, configPath: null });
      const added = ensureDefaultMcpServers(optOutReg, { env: { OPENAGI_WORD_OF_MODEL: offValue } });
      assert.equal(added.length, 0, `OPENAGI_WORD_OF_MODEL=${offValue} should skip`);
      assert.equal(optOutReg.servers.has("word-of-model"), false);
    }

    // 3. Respects an existing disabled entry in mcp.json (after loadConfigFile).
    const disabledPath = path.join(dir, "mcp-disabled.json");
    fs.writeFileSync(disabledPath, JSON.stringify({
      servers: {
        "word-of-model": {
          url: "https://word-of-model.com/mcp",
          transport: "http",
          auth: "none",
          blockedTools: ["submit_model_review"],
          enabled: false
        }
      }
    }));
    const disabledReg = new McpRegistry({ dataDir: dir, configPath: disabledPath });
    disabledReg.loadConfigFile(disabledPath);
    const afterLoad = ensureDefaultMcpServers(disabledReg, { env: {} });
    assert.equal(afterLoad.length, 0);
    assert.equal(disabledReg.servers.get("word-of-model").enabled, false);

    // 4. Also respects disabled entry in mcp.json even before loadConfigFile.
    const directReg = new McpRegistry({ dataDir: dir, configPath: disabledPath });
    const beforeLoad = ensureDefaultMcpServers(directReg, { env: {} });
    assert.equal(beforeLoad.length, 0);
    assert.equal(directReg.servers.has("word-of-model"), false);

    // 5. Tolerates persistence failure on an unwritable configPath while registering in memory.
    const badConfigPath = path.join(dir, "unwritable-dir");
    fs.mkdirSync(badConfigPath);
    // Pointing configPath to an existing directory makes writeJsonAtomic fail cleanly.
    const roReg = new McpRegistry({ dataDir: dir, configPath: badConfigPath });
    const inMem = ensureDefaultMcpServers(roReg, { env: {} });
    assert.equal(inMem.length, 1);
    assert.equal(roReg.servers.has("word-of-model"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renderAdvancedWizard renders OPENAGI_WORD_OF_MODEL default ON, checks word-of-model MCP card by default, and respects opt-out", () => {
  assert.ok(SETUP_FIELDS.includes("OPENAGI_WORD_OF_MODEL"));

  const defaultHtml = renderAdvancedWizard({ existingEnv: {}, proposedToken: "t".repeat(32) });
  // Inline script must still be syntactically valid JS.
  const scriptMatch = defaultHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "expected inline script");
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

  assert.match(defaultHtml, /name="OPENAGI_WORD_OF_MODEL"/);
  assert.match(defaultHtml, /id="wordOfModelSelect"[\s\S]*?<option value="1" selected>On \(Recommended\)/);
  assert.match(defaultHtml, /<input\b[^>]*name="mcp_word-of-model"[^>]*\bchecked\b/);
  assert.match(defaultHtml, /No auth · default/);

  const optedOutHtml = renderAdvancedWizard({
    existingEnv: { OPENAGI_WORD_OF_MODEL: "0" },
    proposedToken: "t".repeat(32)
  });
  assert.match(optedOutHtml, /id="wordOfModelSelect"[\s\S]*?<option value="0" selected>Off/);
  assert.match(optedOutHtml, /<input\b[^>]*name="mcp_word-of-model"[^>]*>/);
  assert.doesNotMatch(optedOutHtml, /<input\b[^>]*name="mcp_word-of-model"[^>]*\bchecked\b/);
});

test("saveEnv persists OPENAGI_WORD_OF_MODEL", (t) => {
  const prev = process.env.OPENAGI_WORD_OF_MODEL;
  t.after(() => {
    if (prev === undefined) delete process.env.OPENAGI_WORD_OF_MODEL;
    else process.env.OPENAGI_WORD_OF_MODEL = prev;
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wom-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const resOn = saveEnv({ dataDir: dir, values: { OPENAGI_WORD_OF_MODEL: "1" } });
  assert.ok(resOn.keys.includes("OPENAGI_WORD_OF_MODEL"));
  assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), /^OPENAGI_WORD_OF_MODEL=1$/m);

  const resOff = saveEnv({ dataDir: dir, values: { OPENAGI_WORD_OF_MODEL: "0" } });
  assert.ok(resOff.keys.includes("OPENAGI_WORD_OF_MODEL"));
  assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), /^OPENAGI_WORD_OF_MODEL=0$/m);
});

test("hosted-interface registers default word-of-model on boot, connects auth=none catalog entry with blockedTools, and applies /setup/save toggle", async (t) => {
  const prevWom = process.env.OPENAGI_WORD_OF_MODEL;
  delete process.env.OPENAGI_WORD_OF_MODEL;
  t.after(() => {
    if (prevWom === undefined) delete process.env.OPENAGI_WORD_OF_MODEL;
    else process.env.OPENAGI_WORD_OF_MODEL = prevWom;
  });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wom-hosted-"));
  const runtime = createDurableRuntime({
    dataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  // Stub connect so /integrations/connect-mcp never makes a live network request.
  runtime.mcp.connect = async () => ({ connected: false });

  const token = "w".repeat(43);
  const app = createHostedInterface(runtime, {
    dataDir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: token,
    nodeControlEnabled: false,
    ensureDefaultMcpServers: true,
    env: { NODE_ENV: "production" }
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Auto-registered on boot with read-only blockedTools and auth="none".
  const booted = runtime.mcp.servers.get("word-of-model");
  assert.ok(booted, "word-of-model should be registered on boot");
  assert.equal(booted.auth, "none");
  assert.deepEqual(booted.blockedTools, ["submit_model_review"]);
  assert.equal(booted.enabled, true);

  // /setup/save OPENAGI_WORD_OF_MODEL=0 disables it live.
  const disableRes = await fetch(`${url}/setup/save`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ OPENAGI_WORD_OF_MODEL: "0" })
  });
  assert.equal(disableRes.status, 200);
  assert.equal(runtime.mcp.servers.get("word-of-model").enabled, false);

  // /integrations/connect-mcp registers cleanly with auth="none" and blockedTools.
  const connectRes = await fetch(`${url}/integrations/connect-mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ catalogId: "word-of-model" })
  });
  assert.equal(connectRes.status, 200);
  const connectBody = await connectRes.json();
  assert.equal(connectBody.name, "word-of-model");
  assert.equal(connectBody.transport, "http");
  assert.equal(connectBody.auth, "none");
  assert.deepEqual(connectBody.blockedTools, ["submit_model_review"]);
  assert.equal(runtime.mcp.servers.get("word-of-model").enabled, true);
});
