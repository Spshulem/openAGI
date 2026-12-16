import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { _resetDataDirCache } from "../src/data-dir.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";

const ENV_KEYS = ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CODEX_LB_API_KEY", "CODEX_CLI_BIN", "CODEX_HOME", "OPENAGI_FALLBACK_PROVIDERS", "OPENAGI_DATA_DIR", "OPENAGI_PROVIDER", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_MODEL", "OPENAI_MODEL", "OPENAGI_PROFILE"];

async function withApp(t, options = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-ws-"));
  process.env.OPENAGI_DATA_DIR = dir;
  _resetDataDirCache();
  const runtime = createDurableRuntime({ dataDir: dir });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir: dir, authToken: "owner", ...options });
  const listened = await app.listen();
  t.after(async () => {
    await app.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    _resetDataDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = listened.url ?? `http://127.0.0.1:${listened.port}`;
  const call = async (method, route, body) => {
    const res = await fetch(base + route, {
      method,
      headers: { authorization: "Bearer owner", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { dir, runtime, call };
}

test("model settings: keys are saved to .env, applied live, and never returned", async (t) => {
  const { dir, runtime, call } = await withApp(t);
  const before = await call("GET", "/settings/models");
  assert.equal(before.status, 200);
  assert.equal(before.body.providers.anthropic.configured, false);

  const saved = await call("POST", "/settings/models", { anthropicKey: "sk-ant-test-123", preference: "anthropic", anthropicModel: "claude-test" });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.providers.anthropic.configured, true);
  assert.equal(saved.body.preference, "anthropic");
  assert.equal(saved.body.active.provider, "anthropic");
  assert.equal(saved.body.active.model, "claude-test");
  assert.doesNotMatch(JSON.stringify(saved.body), /sk-ant-test-123/);
  assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), /ANTHROPIC_API_KEY=sk-ant-test-123/);
  assert.equal(runtime.agentHost.modelProvider.constructor.name, "AnthropicProvider");

  const cleared = await call("POST", "/settings/models", { clear: ["anthropicKey"], preference: "auto" });
  assert.equal(cleared.body.providers.anthropic.configured, false);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, ".env"), "utf8"), /ANTHROPIC_API_KEY/);

  assert.equal((await call("POST", "/settings/models", { preference: "gemini" })).status, 400);
  // Native on-device models are supported by Mac and phone apps.
  assert.equal((await call("POST", "/settings/models", { preference: "on-device" })).status, process.platform === "darwin" ? 200 : 400);
  assert.equal((await call("POST", "/settings/models", { openaiKey: "has space" })).status, 400);
});

test("plan fallback requires explicit consent for the current primary and survives readback", async t => {
  const { dir, call } = await withApp(t);
  process.env.CODEX_HOME = dir;
  process.env.CODEX_CLI_BIN = path.join(dir, "codex");
  fs.writeFileSync(process.env.CODEX_CLI_BIN, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture" } }));
  const update = body => call("POST", "/settings/models", body);
  const read = () => call("GET", "/settings/models");
  const preference = "codex-cli";
  assert.deepEqual((await update({ preference, openaiKey: "test-key" })).body.active.fallbacks, []);
  assert.equal((await update({ preference, apiFallback: "anthropic" })).status, 400);
  assert.equal((await update({ preference: "chatgpt", apiFallback: "openai" })).status, 409);
  assert.deepEqual((await read()).body.active.fallbacks, []);
  for (const choice of ["openai", "none", "openai"]) {
    const expected = choice === "none" ? [] : [choice];
    assert.deepEqual((await update({ preference, apiFallback: choice })).body.active.fallbacks, expected);
    assert.deepEqual((await read()).body.active.fallbacks, expected);
    assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), new RegExp("OPENAGI_FALLBACK_PROVIDERS=" + choice));
  }
  await update({ preference: "openai" });
  assert.equal((await update({ preference, apiFallback: "openai" })).status, 409);
  assert.deepEqual((await update({ preference })).body.active.fallbacks, []);
});

test("a missing Codex login cannot save a paid route as a subscription", async (t) => {
  const { dir, runtime, call } = await withApp(t);
  await call("POST", "/settings/models", { preference: "openai", openaiKey: "test-key" });
  const before = fs.readFileSync(path.join(dir, ".env"), "utf8");
  for (const route of ["/settings/models", "/admin/provider", "/setup/save"]) {
    const response = await call("POST", route, { preference: "codex-cli", OPENAGI_PROVIDER: "codex-cli", setupModel: true });
    assert.equal(response.status, 400);
    assert.match(response.body.message, /codex login/);
  }
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), before);
  assert.equal(runtime.agentHost.modelProvider.constructor.name, "OpenAIResponsesProvider");
});

test("model verification tests only the primary and reports the answering provider", async (t) => {
  const { runtime, call } = await withApp(t);
  const { CodexCliProvider, FailoverModelProvider } = await import("../src/model-provider.js");
  const primary = new CodexCliProvider({ bin: "/stub/codex" });
  let paidCalls = 0;
  primary.generate = async () => { throw Object.assign(new Error("overloaded"), { status: 503 }); };
  runtime.agentHost.modelProvider = new FailoverModelProvider(primary, [{
    generate: async () => { paidCalls += 1; return { text: "OK", provider: "openai" }; }
  }]);
  assert.equal((await call("POST", "/settings/models/test", {})).body.ok, false);
  assert.equal(paidCalls, 0);
  primary.generate = async () => ({ text: "", provider: "codex-cli" });
  assert.equal((await call("POST", "/settings/models/test", {})).body.ok, false);
  primary.generate = async () => ({ text: "OK", provider: "codex-cli" });
  const result = await call("POST", "/settings/models/test", {});
  assert.equal(result.body.ok, true);
  assert.equal(result.body.provider, "codex-cli");
});

test("a provider that ignores cancellation cannot hang the model test", { timeout: 4000 }, async (t) => {
  const { runtime, call } = await withApp(t, { modelProbeTimeoutMs: 20 });
  const { CodexCliProvider } = await import("../src/model-provider.js");
  const primary = new CodexCliProvider({ bin: "/stub/codex" });
  let signal;
  primary.generate = ({ context }) => {
    signal = context.signal;
    return new Promise(() => {});
  };
  runtime.agentHost.modelProvider = primary;
  assert.equal((await call("POST", "/settings/models/test", {})).body.ok, false);
  assert.equal(signal.aborted, true);
});

test("workspace: persona read and replace", async (t) => {
  const { call } = await withApp(t);
  const put = await call("PUT", "/workspace/persona", { markdown: "# Pip\n\nName: Pip\n\nKeep answers short." });
  assert.equal(put.status, 200);
  assert.equal(put.body.name, "Pip");
  const got = await call("GET", "/workspace/persona");
  assert.match(got.body.markdown, /Keep answers short/);
  assert.equal(got.body.name, "Pip");
  assert.equal((await call("PUT", "/workspace/persona", { markdown: "  " })).status, 400);
});

test("workspace: skills create, read, edit, delete; built-ins are read-only", async (t) => {
  const { dir, call } = await withApp(t);
  const created = await call("PUT", "/workspace/skills/grocery-list", { description: "Build a grocery list", instructions: "List what to buy for: {{input}}" });
  assert.equal(created.status, 200);
  assert.equal(created.body.editable, true);
  assert.ok(fs.existsSync(path.join(dir, "skills", "grocery-list", "SKILL.md")));

  const list = await call("GET", "/workspace/skills");
  assert.ok(list.body.skills.some((skill) => skill.name === "grocery-list" && skill.editable));

  const edited = await call("PUT", "/workspace/skills/grocery-list", { description: "Groceries", instructions: "New body" });
  assert.equal(edited.body.description, "Groceries");
  assert.equal((await call("GET", "/workspace/skills/grocery-list")).body.instructions, "New body");

  const builtIn = list.body.skills.find((skill) => !skill.editable);
  if (builtIn) {
    assert.equal((await call("PUT", `/workspace/skills/${builtIn.name}`, { instructions: "x" })).status, 409);
    assert.equal((await call("DELETE", `/workspace/skills/${builtIn.name}`)).status, 409);
  }
  assert.equal((await call("PUT", "/workspace/skills/grocery-list", { instructions: "" })).status, 400);
  assert.equal((await call("DELETE", "/workspace/skills/grocery-list")).status, 200);
  assert.equal((await call("GET", "/workspace/skills/grocery-list")).status, 404);
});

test("workspace: scheduled jobs list and toggle", async (t) => {
  const { call } = await withApp(t);
  const jobs = await call("GET", "/workspace/jobs");
  const job = jobs.body.jobs.find((entry) => entry.id === "daily-plan-morning");
  assert.ok(job);
  const off = await call("POST", "/workspace/jobs/daily-plan-morning", { enabled: false });
  assert.deepEqual(off.body, { id: "daily-plan-morning", enabled: false });
  // Turning it back on schedules the next run; it must not fire right away.
  const on = await call("POST", "/workspace/jobs/daily-plan-morning", { enabled: true });
  assert.equal(on.body.enabled, true);
  const rescheduled = (await call("GET", "/workspace/jobs")).body.jobs.find((entry) => entry.id === "daily-plan-morning");
  assert.ok(new Date(rescheduled.nextRunAt).getTime() > Date.now());
  await call("POST", "/workspace/jobs/daily-plan-morning", { enabled: false });
  assert.equal((await call("GET", "/workspace/jobs")).body.jobs.find((entry) => entry.id === "daily-plan-morning").enabled, false);
  assert.equal((await call("POST", "/workspace/jobs/nope", { enabled: true })).status, 404);
  assert.equal((await call("POST", "/workspace/jobs/daily-plan-morning", {})).status, 400);
});

test("a phone node may reach the workspace and model settings routes, nothing broader", () => {
  for (const [method, route] of [
    ["GET", "/settings/models"], ["POST", "/settings/models"], ["POST", "/settings/models/test"],
    ["GET", "/workspace/persona"], ["PUT", "/workspace/persona"], ["GET", "/workspace/skills"],
    ["GET", "/workspace/skills/grocery-list"], ["PUT", "/workspace/skills/grocery-list"], ["DELETE", "/workspace/skills/grocery-list"],
    ["GET", "/workspace/jobs"], ["POST", "/workspace/jobs/daily-plan-morning"]
  ]) assert.equal(isMobileRouteAllowed(method, route), true, `${method} ${route}`);
  for (const [method, route] of [
    ["POST", "/setup/save"], ["POST", "/admin/provider"], ["PUT", "/workspace/skills/../etc"],
    ["PUT", "/workspace/skills/UPPER"], ["DELETE", "/workspace/jobs/x"], ["POST", "/cron"]
  ]) assert.equal(isMobileRouteAllowed(method, route), false, `${method} ${route}`);
});

test("offline copy over HTTP: Mac snapshot imports on the phone; offline work flows back once", async (t) => {
  const mac = await withApp(t);
  await mac.call("PUT", "/workspace/persona", { markdown: "# Pip\n\nName: Pip" });
  const snapshot = await mac.call("GET", "/mobile/mirror");
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.version, 1);

  const phone = await withApp(t);
  const imported = await phone.call("POST", "/mirror/import", snapshot.body);
  assert.equal(imported.status, 200);
  assert.match((await phone.call("GET", "/workspace/persona")).body.markdown, /Pip/);

  const offline = await phone.call("GET", "/mirror/offline");
  assert.equal(offline.status, 200);
  const sent = await mac.call("POST", "/mobile/offline-import", offline.body);
  assert.equal(sent.status, 200);
  assert.equal((await phone.call("POST", "/mirror/offline/sent", offline.body)).status, 200);

  assert.equal((await phone.call("POST", "/mirror/import", { version: 99 })).status, 400);
});

test("phone node: offline copy and ChatGPT routes allowed; phone-side import stays owner-only", () => {
  for (const [method, route] of [["GET", "/mobile/mirror"], ["POST", "/mobile/offline-import"], ["POST", "/auth/chatgpt/start"], ["GET", "/auth/chatgpt/status"], ["POST", "/auth/chatgpt/signout"]]) {
    assert.equal(isMobileRouteAllowed(method, route), true, `${method} ${route}`);
  }
  for (const [method, route] of [["POST", "/mirror/import"], ["GET", "/mirror/offline"], ["POST", "/mirror/offline/sent"]]) {
    assert.equal(isMobileRouteAllowed(method, route), false, `${method} ${route}`);
  }
});

test("Supervisor uses its own refreshed catalog and refuses a disappeared choice before saving", async t => {
  const { createServer } = await import("node:http");
  let models = ["gpt-8.4-astra", "claude-future-8"];
  const pool = createServer((req, res) => {
    if (req.url !== "/v1/models" || req.headers.authorization !== "Bearer pool-only") {
      res.writeHead(401).end();
      return;
    }
    res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
  });
  await new Promise(resolve => pool.listen(0, "127.0.0.1", resolve));
  t.after(() => pool.close());
  const { call, runtime } = await withApp(t);
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:" + pool.address().port;
  process.env.CODEX_LB_API_KEY = "pool-only";
  process.env.OPENAI_API_KEY = "other-account";
  const load = async () => (await call("GET", "/settings/models?catalog=1")).body;
  const view = await load();
  assert.deepEqual(view.providers.openai.models, ["gpt-8.4-astra"]);
  assert.deepEqual(view.providers.anthropic.models, ["claude-future-8"]);
  assert.equal(view.providers.openai.source, "proxy");
  assert.doesNotMatch(JSON.stringify(view), /pool-only|other-account/);
  const choose = model => call("POST", "/settings/models", { preference: "openai", modelSource: "proxy", openaiModel: model });
  models = ["gpt-8.5-astra"];
  assert.equal((await choose("gpt-8.4-astra")).status, 409);
  assert.equal(process.env.OPENAI_MODEL, undefined);
  assert.deepEqual((await load()).providers.openai.models, models);
  const saved = await choose("gpt-8.5-astra");
  assert.equal(saved.body.active.model, models[0]);
  assert.equal(saved.body.active.provider, "openai");
  const active = runtime.agentHost.modelProvider;
  const primary = active.primary ?? active;
  assert.equal(primary.baseUrl, process.env.OPENAI_BASE_URL + "/v1");
  assert.equal(primary.apiKey, "pool-only");
});
