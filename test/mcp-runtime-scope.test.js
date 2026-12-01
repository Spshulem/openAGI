// Regression: an OAuth MCP connected in one OpenAGI runtime's dashboard was
// invisible to the owner's chat, which runs on a different runtime.
//
// Live shape (2026-11-30): the Mac's local dashboard (a node paired to the
// main) showed a time-tracking MCP "live, authorized" with two tools. The
// owner's phone chat runs on the main, where the same server was registered
// but never authorized. `list_mcp_tools { server }` and `{ server, tool }`
// returned zero with no reason, and a tool call started yet another browser
// OAuth on the main that timed out at the 127.0.0.1 callback.
//
// The fix keeps runtimes and logins separate (nothing is copied between
// them) and makes the mismatch explicit: empty lookups carry a diagnosis, a
// chat tool call never starts interactive OAuth, and once the server is
// authorized on the chat's own runtime the EXISTING chat sees and calls its
// tools without a restart.
//
// The fake server below is an OAuth-protected Streamable HTTP MCP reached
// through a stubbed fetch. It never sees a real token and returns no data.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createDurableRuntime } from "../src/abi-runtime.js";
import { createHostedInterface, mcpHostContext } from "../src/hosted-interface.js";
import { NodeRegistry } from "../src/node-registry.js";
import { explainEmptyMcpLookup, mcpServerState } from "../src/mcp-diagnosis.js";

const ORIGIN = "https://mcp.fake-time.test";
const ENDPOINT = `${ORIGIN}/mcp`;
const TOOLS = [
  { name: "list_my_time_entries", description: "List your time entries (read-only).", inputSchema: { type: "object", properties: { start: { type: "string" } } } },
  { name: "create_time_entry", description: "Create a time entry.", inputSchema: { type: "object", properties: { start: { type: "string" } }, required: ["start"] } }
];

// Each runtime gets its own token; the server accepts only tokens it issued.
function fakeOAuthMcp() {
  const state = { validTokens: new Set(), discovery: 0, toolCalls: [], initializes: 0 };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.origin !== ORIGIN) throw new Error(`unexpected fetch ${url.origin}`);
    if (url.pathname.startsWith("/.well-known/")) {
      // Reaching discovery means a browser OAuth flow started. Fail it here
      // so a regression can never open a browser from a test.
      state.discovery += 1;
      return new Response("not found", { status: 404 });
    }
    const auth = new Headers(init.headers ?? {}).get("authorization") ?? "";
    if (!state.validTokens.has(auth.replace(/^Bearer /, ""))) {
      return new Response(JSON.stringify({ error: "invalid_token" }), {
        status: 401,
        headers: { "content-type": "application/json", "www-authenticate": `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"` }
      });
    }
    const message = JSON.parse(init.body);
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
      status: 200, headers: { "content-type": "application/json", "mcp-session-id": "fake-session" }
    });
    if (message.method === "initialize") state.initializes += 1;
    if (message.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-time", version: "1" } });
    if (message.method === "tools/list") return reply({ tools: TOOLS });
    if (message.method === "tools/call") {
      state.toolCalls.push(message.params.name);
      // Read-only acceptance needs only success, never entry contents.
      return reply({ content: [{ type: "text", text: JSON.stringify({ entries: [], count: 0 }) }] });
    }
    return reply({});
  };
  return { state, fetchImpl };
}

function authorize(dataDir, name, token, mcp) {
  const dir = path.join(dataDir, "mcp", "auth");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ access_token: token, expires_at: Date.now() + 3_600_000 }));
  mcp.state.validTokens.add(token);
}

function makeRuntime(prefix, role) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runtime = createDurableRuntime({ dataDir, autoConnectMcp: false });
  runtime.mcp.registerServer({ name: "rize", url: ENDPOINT, transport: "http", auth: "oauth", trustLevel: "trusted" });
  runtime.mcp.setHostContext(() => role);
  return { dataDir, runtime };
}

async function withFakeFetch(mcp, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mcp.fetchImpl;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

const invoke = (runtime, name, args) => runtime.tools.invoke(name, args, {});
const advertised = (runtime) => runtime.tools.toOpenAITools().map((tool) => tool.name);

test("an OAuth MCP authorized on a paired node stays invisible to the main's chat, and the chat says why", async () => {
  const mcp = fakeOAuthMcp();
  const mac = makeRuntime("openagi-scope-node-", { role: "node", main: "100.64.0.1:43210" });
  const main = makeRuntime("openagi-scope-main-", { role: "main", pairedNodes: 2 });
  try {
    await withFakeFetch(mcp, async () => {
      // The Mac dashboard's view: authorized and live, two tools.
      authorize(mac.dataDir, "rize", "node-only-token", mcp);
      await Promise.all([mac.runtime.mcp.connectAll({ silent: true }), main.runtime.mcp.connectAll({ silent: true })]);
      const macServer = mac.runtime.mcp.listServers().find((server) => server.name === "rize");
      assert.equal(macServer.connected, true);
      assert.deepEqual(macServer.tools, ["list_my_time_entries", "create_time_entry"]);

      // The main never got that login: logins are per runtime.
      assert.equal(fs.existsSync(path.join(main.dataDir, "mcp", "auth", "rize.json")), false);
      assert.equal(main.runtime.mcp.hasOAuthToken("rize"), false);

      // Server-filtered discovery from the main's chat: zero tools, with why.
      const byServer = await invoke(main.runtime, "list_mcp_tools", { server: "Rize" });
      assert.equal(byServer.ok, true);
      assert.equal(byServer.result.count, 0);
      const diagnosis = byServer.result.diagnosis;
      assert.equal(diagnosis.runtime.role, "main");
      assert.equal(diagnosis.server.name, "rize");
      assert.equal(diagnosis.server.state, "not_authorized");
      assert.equal(diagnosis.server.endpointHost, "mcp.fake-time.test");
      assert.match(diagnosis.explanation, /never copied between computers/);
      assert.match(diagnosis.explanation, /paired Mac's local dashboard/);
      assert.match(diagnosis.remediation, /browser on this main's host/);
      assert.match(diagnosis.remediation, /phone browser cannot complete it/);

      // Exact tool lookup: same answer, not a bare zero.
      const byTool = await invoke(main.runtime, "list_mcp_tools", { server: "rize", tool: "list_my_time_entries" });
      assert.equal(byTool.result.count, 0);
      assert.equal(byTool.result.diagnosis.server.state, "not_authorized");

      // A chat tool call fails fast with the reason. It does NOT start a new
      // browser OAuth on the main (no discovery request) and reaches no tool.
      const call = await invoke(main.runtime, "run_mcp_tool", { server: "rize", tool: "list_my_time_entries", args: {} });
      assert.equal(call.ok, false);
      assert.match(call.error, /not authorized on this main/);
      assert.match(call.error, /127\.0\.0\.1 callback/);
      assert.equal(mcp.state.discovery, 0, "a chat tool call must not start interactive OAuth");
      assert.deepEqual(mcp.state.toolCalls, []);
      assert.equal(advertised(main.runtime).some((name) => name.startsWith("mcp_rize_")), false);

    });
  } finally {
    await mac.runtime.mcp.disconnectAll();
    await main.runtime.mcp.disconnectAll();
    fs.rmSync(mac.dataDir, { recursive: true, force: true });
    fs.rmSync(main.dataDir, { recursive: true, force: true });
  }
});

test("after the owner authorizes on the main, the existing chat discovers and calls the read-only tool without a restart", async () => {
  const mcp = fakeOAuthMcp();
  const main = makeRuntime("openagi-scope-existing-", { role: "main", pairedNodes: 1 });
  try {
    await withFakeFetch(mcp, async () => {
      await main.runtime.mcp.connectAll({ silent: true });
      // The existing chat's runtime has already looked once and found nothing.
      assert.equal((await invoke(main.runtime, "list_mcp_tools", { server: "rize" })).result.count, 0);

      // OAuth completed on the main itself (simulated by its own token cache).
      authorize(main.dataDir, "rize", "main-token", mcp);

      // Same runtime, same tool registry, no reconnect click: the call path
      // reconnects silently with the saved login and runs the tool.
      const call = await invoke(main.runtime, "run_mcp_tool", { server: "Rize", tool: "list_my_time_entries", args: {} });
      assert.equal(call.ok, true, call.error);
      assert.deepEqual(mcp.state.toolCalls, ["list_my_time_entries"]);
      assert.equal(mcp.state.discovery, 0);

      // Discovery now agrees, whichever spelling the model uses.
      const byServer = await invoke(main.runtime, "list_mcp_tools", { server: "Rize" });
      assert.deepEqual(byServer.result.items.map((item) => item.name), ["list_my_time_entries", "create_time_entry"]);
      assert.equal(byServer.result.diagnosis, undefined);
      for (const tool of ["list_my_time_entries", "mcp_rize_list_my_time_entries"]) {
        const exact = await invoke(main.runtime, "list_mcp_tools", { server: "rize", tool });
        assert.equal(exact.result.count, 1, `exact lookup by ${tool}`);
        assert.equal(exact.result.items[0].registeredName, "mcp_rize_list_my_time_entries");
      }

      // The direct functions are in the very next turn's tool list (tools
      // are built per turn, so fresh and existing chats see the same set),
      // and calling the registered name also works.
      assert.ok(advertised(main.runtime).includes("mcp_rize_list_my_time_entries"));
      const direct = await invoke(main.runtime, "mcp_rize_list_my_time_entries", {});
      assert.equal(direct.ok, true, direct.error);
      // Same call by the function name through run_mcp_tool.
      const byRegisteredName = await invoke(main.runtime, "run_mcp_tool", { server: "rize", tool: "mcp_rize_list_my_time_entries" });
      assert.equal(byRegisteredName.ok, true, byRegisteredName.error);
      assert.deepEqual(mcp.state.toolCalls, ["list_my_time_entries", "list_my_time_entries", "list_my_time_entries"]);
      assert.equal(mcp.state.toolCalls.includes("create_time_entry"), false);
    });
  } finally {
    await main.runtime.mcp.disconnectAll();
    fs.rmSync(main.dataDir, { recursive: true, force: true });
  }
});

test("a fresh runtime with the login already saved exposes the tools on its first turn", async () => {
  const mcp = fakeOAuthMcp();
  const fresh = makeRuntime("openagi-scope-fresh-", { role: "standalone" });
  try {
    await withFakeFetch(mcp, async () => {
      authorize(fresh.dataDir, "rize", "fresh-token", mcp);
      await fresh.runtime.mcp.connectAll({ silent: true });
      assert.ok(advertised(fresh.runtime).includes("mcp_rize_list_my_time_entries"));
      const call = await invoke(fresh.runtime, "run_mcp_tool", { server: "rize", tool: "list_my_time_entries" });
      assert.equal(call.ok, true, call.error);
      assert.equal(mcp.state.discovery, 0);
    });
  } finally {
    await fresh.runtime.mcp.disconnectAll();
    fs.rmSync(fresh.dataDir, { recursive: true, force: true });
  }
});

test("concurrent calls share one silent reconnect; only an interactive authorization in flight fails fast", async () => {
  const mcp = fakeOAuthMcp();
  const main = makeRuntime("openagi-scope-concurrent-", { role: "main", pairedNodes: 1 });
  try {
    await withFakeFetch(mcp, async () => {
      authorize(main.dataDir, "rize", "main-token", mcp);
      // Both calls arrive while the server is disconnected. The first starts
      // a silent reconnect; the second must await it, not fail.
      const calls = await Promise.all([
        invoke(main.runtime, "run_mcp_tool", { server: "rize", tool: "list_my_time_entries" }),
        invoke(main.runtime, "run_mcp_tool", { server: "rize", tool: "list_my_time_entries" })
      ]);
      assert.deepEqual(calls.map((call) => call.ok), [true, true], JSON.stringify(calls.map((call) => call.error)));
      assert.equal(mcp.state.initializes, 1, "one shared reconnect");

      // A silent boot reconnect in flight is shared the same way.
      await main.runtime.mcp.disconnect("rize");
      const boot = main.runtime.mcp.connectAll({ silent: true });
      const during = await invoke(main.runtime, "run_mcp_tool", { server: "rize", tool: "list_my_time_entries" });
      await boot;
      assert.equal(during.ok, true, during.error);

      // An interactive connect waiting on a browser is not queued behind.
      await main.runtime.mcp.disconnect("rize");
      let release;
      main.runtime.mcp.connecting.set("rize", { silent: false, promise: new Promise((resolve) => { release = resolve; }) });
      const blocked = await invoke(main.runtime, "run_mcp_tool", { server: "rize", tool: "list_my_time_entries" });
      release();
      main.runtime.mcp.connecting.delete("rize");
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /still connecting/);
      assert.equal(mcp.state.discovery, 0);
    });
  } finally {
    await main.runtime.mcp.disconnectAll();
    fs.rmSync(main.dataDir, { recursive: true, force: true });
  }
});

test("a server that is not registered here explains the per-runtime split from a node", async () => {
  const node = makeRuntime("openagi-scope-missing-", { role: "node", main: "main.example.test" });
  try {
    const result = await invoke(node.runtime, "list_mcp_tools", { server: "linear" });
    assert.equal(result.result.count, 0);
    assert.equal(result.result.diagnosis.server.state, "not_registered");
    assert.deepEqual(result.result.diagnosis.registeredServers, [{ name: "rize", connected: false, toolCount: 0 }]);
    assert.match(result.result.diagnosis.explanation, /chats from the phone and other devices run on the main at main\.example\.test/);
    const call = await invoke(node.runtime, "run_mcp_tool", { server: "linear", tool: "list_issues" });
    assert.equal(call.ok, false);
    assert.match(call.error, /not registered on this computer/);
  } finally {
    fs.rmSync(node.dataDir, { recursive: true, force: true });
  }
});

test("diagnosis states cover reconnect-without-OAuth and missing tool names", () => {
  assert.equal(mcpServerState({ registered: true, enabled: true, auth: "oauth", authenticated: true, connected: false }), "authorized_not_connected");
  const reconnect = explainEmptyMcpLookup({
    query: "rize",
    status: { name: "rize", registered: true, enabled: true, auth: "oauth", authenticated: true, connected: false, lastError: "fetch failed", toolCount: 0 },
    host: { role: "main" }
  });
  assert.match(reconnect.remediation, /no new authorization is needed/);
  const missingTool = explainEmptyMcpLookup({
    query: "rize",
    tool: "delete_everything",
    status: { name: "rize", registered: true, enabled: true, auth: "oauth", authenticated: true, connected: true, toolCount: 2, toolNames: ["list_my_time_entries", "create_time_entry"] },
    host: { role: "standalone" }
  });
  assert.equal(missingTool.server.state, "connected");
  assert.deepEqual(missingTool.server.tools, ["list_my_time_entries", "create_time_entry"]);
});

test("host context names the main for a paired node without exposing its credentials", () => {
  const node = mcpHostContext({ pairing: { remote: "https://main.example.test:43210", token: "secret-a", nodeToken: "secret-b", ownerProxyToken: "secret-c" } });
  assert.deepEqual(node, { role: "node", main: "main.example.test:43210" });
  assert.doesNotMatch(JSON.stringify(node), /secret/);
  assert.deepEqual(mcpHostContext({ nodeRegistry: { list: () => [{ nodeId: "a" }] } }), { role: "main", pairedNodes: 1 });
  assert.deepEqual(mcpHostContext({}), { role: "standalone" });
});

test("the dashboard reports which runtime owns its MCP list", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-scope-http-"));
  // Any configured model serves the dashboard instead of the setup wizard.
  const priorModel = process.env.OPENAGI_LOCAL_MODEL;
  process.env.OPENAGI_LOCAL_MODEL = "scope-test";
  const runtime = createDurableRuntime({ dataDir, autoConnectMcp: false });
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  nodeRegistry.upsert({ nodeId: "mac-node", name: "Mac", role: "worker" });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, dataDir, authToken: "", nodeRegistry });
  const listened = await app.listen();
  const base = listened.url ?? `http://127.0.0.1:${listened.port}`;
  try {
    const scope = await (await fetch(`${base}/mcp/scope`)).json();
    assert.deepEqual(scope, { role: "main", pairedNodes: 1 });
    const page = await (await fetch(`${base}/`)).text();
    const script = page.match(/<script[^>]*>([\s\S]*)<\/script>/)?.[1];
    assert.doesNotThrow(() => new vm.Script(script), "dashboard script must still parse");
    assert.match(script, /This computer only/);
    assert.match(script, /fetchJson\("\/mcp\/scope"\)/);
  } finally {
    if (priorModel === undefined) delete process.env.OPENAGI_LOCAL_MODEL;
    else process.env.OPENAGI_LOCAL_MODEL = priorModel;
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
