import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import os from "node:os";
import { cliModelCatalog } from "../src/cli-model-catalog.js";
import { verifyClaudePlanStatus, CodexCliProvider } from "../src/cli-subscription-providers.js";
import { CodingStore } from "../src/coding/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createDefaultRuntime, createHostedInterface } from "../src/index.js";

// Direct node --test runs do not load the repository-wide test bootstrap.
// These fixtures write CLI configuration, so they must own the entire tree.
function isolatedHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cli-setup-"));
  const previous = process.env;
  process.env = { ...previous, HOME: root, USERPROFILE: root, OPENAGI_DATA_DIR: path.join(root, ".openagi") };
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_BASE_URL", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) delete process.env[key];
  t.after(() => { process.env = previous; fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}

test("first-run hub finds signed-in CLIs, verifies the selected model, and disables paid fallback", async t => {
  const homeDir = isolatedHome(t);
  const binDir = path.join(homeDir, "bin");
  const codexHome = path.join(homeDir, ".codex");
  const claudeHome = path.join(homeDir, ".claude");
  for (const dir of [binDir, codexHome, claudeHome]) fs.mkdirSync(dir, { recursive: true });
  Object.assign(process.env, { PATH: binDir + path.delimiter + process.env.PATH, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome });
  for (const key of ["OPENAGI_AUTH_TOKEN", "OPENAGI_PROVIDER", "OPENAGI_LOCAL_MODEL", "CLAUDE_CLI_MODEL", "CODEX_CLI_MODEL", "OPENAGI_FALLBACK_PROVIDERS", "OPENAGI_CLAUDE_CLI_PLAN_ONLY"]) delete process.env[key];
  const authState = path.join(claudeHome, "auth-status.json");
  const claudeBin = path.join(binDir, "claude");
  fs.writeFileSync(claudeBin, `#!/bin/sh
if [ "$1" = auth ]; then
  cat "$CLAUDE_CONFIG_DIR/auth-status.json"
  exit 0
fi
while [ "$#" -gt 0 ]; do
  if [ "$1" = --model ]; then printf '%s' "$2" > "$CLAUDE_CONFIG_DIR/used-model"; break; fi
  shift
done
echo '{"subtype":"success","structured_output":{"reply":"Fixture reply","tool_calls":[]}}'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), '{"hasCompletedOnboarding":true}');
  fs.writeFileSync(authState, '{"loggedIn":true,"authMethod":"console","apiProvider":"firstParty"}');
  assert.equal((await verifyClaudePlanStatus({ fresh: true })).available, false, "an API account and old onboarding state are not proof of a subscription");
  fs.writeFileSync(path.join(binDir, "codex"), '#!/bin/sh\necho "Logged in using ChatGPT"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-local-plan"\ncli_auth_credentials_store = "keyring"\n');
  fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-local-plan", display_name: "Local plan model", visibility: "list", supported_in_api: false },
    { slug: "retired-model", visibility: "hide" }
  ] }));

  const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "13");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const transcript = path.join(sessionsDir, "rollout-2026-12-13T03-00-00-19df32c4-037f-47a5-a105-a6cccce74147.jsonl");
  const timestamp = "2026-12-13T03:00:00Z";
  const original = [
    { type: "session_meta", timestamp, payload: { cwd: homeDir, originator: "codex_cli_rs" } },
    { type: "response_item", timestamp, payload: { role: "user", content: "Fixture local conversation" } }
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(transcript, original);

  const dataDir = process.env.OPENAGI_DATA_DIR;
  const runtime = createDefaultRuntime({ dataDir });
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir });
  const { url } = await app.listen();
  t.after(() => app.close());
  const get = route => fetch(url + route, { headers: { authorization: "Bearer fixture-owner-token" } });
  const post = (route, body) => fetch(url + route, { method: "POST", headers: {
    "content-type": "application/json", authorization: "Bearer fixture-owner-token"
  }, body: JSON.stringify(body) });

  const start = await (await get("/setup")).text();
  assert.match(start, /value="codex-cli" checked/);
  assert.match(start, /value="gpt-local-plan" selected/);
  assert.match(start, /value="conservative" selected/);
  assert.doesNotMatch(start, /retired-model/);
  const status = await (await get("/setup/status")).json();
  assert.equal(status.claudeCli.available, false);
  assert.equal(status.codexCli.available, true);
  assert.equal(status.codexCli.model, "gpt-local-plan");

  fs.writeFileSync(authState, '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}');
  const payload = {
    setupModel: true, OPENAGI_PROVIDER: "claude-cli", CLAUDE_CLI_MODEL: "sonnet", OPENAGI_AUTH_TOKEN: "fixture-owner-token",
    OPENAGI_FLEET_MODE: "propose", OPENAGI_SUPERVISOR_AUTO_APPROVE: "false", OPENAGI_SUPERVISOR_AUTO_SLICES: "none"
  };
  const verify = await post("/setup/test", payload);
  const verified = await verify.json();
  assert.equal(verify.status, 200, JSON.stringify(verified));
  assert.equal(fs.readFileSync(path.join(claudeHome, "used-model"), "utf8"), "sonnet");
  assert.equal(fs.existsSync(path.join(dataDir, ".env")), false, "verification does not save");

  const saved = await post("/setup/save", payload);
  assert.equal(saved.status, 200);
  const settings = await (await get("/settings/models")).json();
  assert.equal(settings.active.provider, "claude-cli");
  assert.equal(settings.active.model, "sonnet");
  assert.equal(settings.active.configured, true);
  assert.deepEqual(settings.active.fallbacks, []);
  assert.equal(settings.providers.claudeCli.models.some(({ id }) => id === "opus"), true);
  assert.equal(runtime.fleetSupervisor.getState().mode, "propose");
  assert.equal(runtime.fleetSupervisor.getState().preferences.autoApprove, false);
  assert.match(fs.readFileSync(path.join(dataDir, ".env"), "utf8"), /OPENAGI_FALLBACK_PROVIDERS=none/);

  const modelChange = await post("/settings/models", { preference: "claude-cli", claudeCliModel: "opus" });
  assert.equal((await modelChange.json()).active.model, "opus");

  const watch = await get("/fleet");
  assert.match(await watch.text(), /id="otherH">Other coding conversations/);
  const jobs = async () => (await (await get("/coding/api/import/jobs")).json()).jobs;
  assert.deepEqual(await jobs(), []);
  const request = { sources: ["codex"], selection: { includeArchived: false } };
  const preview = (await (await post("/coding/api/import/preview", request)).json()).preview;
  assert.equal(preview.counts.newChats, 1);
  assert.deepEqual(await jobs(), [], "preview does not create an import job");
  const job = (await (await post("/coding/api/import/run", { ...request, jobId: preview.jobId })).json()).job;
  assert.equal(job.jobId, preview.jobId);
  assert.equal(job.counts.newChats, 1);
  assert.equal(fs.readFileSync(transcript, "utf8"), original, "import leaves the original transcript intact");
});

test("Codex uses the root CLI default and omits -m when there is no configured model", async t => {
  const homeDir = isolatedHome(t);
  const codexHome = path.join(homeDir, "alternate-codex");
  fs.mkdirSync(codexHome, { recursive: true });
  const env = { CODEX_HOME: codexHome };
  fs.writeFileSync(path.join(codexHome, "config.toml"), "[profiles.private]\nmodel = 'not-the-default'\n");
  fs.writeFileSync(path.join(codexHome, "auth.json"), '{"auth_mode":"chatgpt","tokens":{"access_token":"fixture"}}');
  assert.deepEqual(cliModelCatalog("codex-cli", { env, homeDir }), {
    defaultModel: null, models: [{ id: "auto", label: "Codex default" }]
  });
  let args;
  const provider = new CodexCliProvider({ env, homeDir, bin: "fixture-codex", run: async (_bin, value) => {
    args = value;
    fs.writeFileSync(args[args.indexOf("-o") + 1], '{"reply":"Fixture reply","tool_calls":[]}');
    return { code: 0, stdout: "", stderr: "" };
  } });
  assert.equal((await provider.generate({ input: "hi" })).text, "Fixture reply");
  assert.equal(args.includes("-m"), false);
  await provider.generate({ input: "hi", model: "selected-from-hub" });
  assert.equal(args[args.indexOf("-m") + 1], "selected-from-hub");
});

test("native sessions use the execution host’s CLI model choices", async t => {
  const dataDir = path.join(isolatedHome(t), "native-settings");
  const codexHome = path.join(dataDir, "fixture-codex");
  fs.mkdirSync(codexHome, { recursive: true });
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (previousCodexHome) process.env.CODEX_HOME = previousCodexHome; else delete process.env.CODEX_HOME; });
  fs.writeFileSync(path.join(codexHome, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-local-plan", display_name: "Local plan model", visibility: "list" }] }));
  const store = new CodingStore({ dataDir: path.join(dataDir, "coding") });
  t.after(() => store.close());
  const project = store.upsertProject({ name: "Fixture", rootPath: dataDir });
  const supervisor = new FleetSupervisor({ dataDir, runtime: { codingStore: store }, config: { paseo: { enabled: false } } });
  const create = (hostNodeId, provider) => {
    const workspace = store.upsertWorkspace({ projectId: project.projectId, path: dataDir, hostNodeId });
    return store.createChat({ projectId: project.projectId, workspaceId: workspace.workspaceId, hostNodeId,
      title: "Fixture session", executionState: "direct_owned",
      executionBinding: { runner: "direct", mode: "direct_owned", hostNodeId, provider, model: "current-fixture" }
    });
  };
  const local = create("local", "codex");
  const remote = create("remote-fixture", "codex");
  const claude = create("local", "claude");
  const settings = async chat => (await supervisor.paseoSessionSettings(`coding:${chat.chatId}`)).settings;
  assert.deepEqual((await settings(local)).supported.model.map(x => x.id), ["current-fixture", "gpt-local-plan"]);
  assert.equal((await settings(remote)).supported.model.some(x => x.id === "gpt-local-plan"), false);
  assert.equal((await settings(claude)).supported.model.some(x => x.id === "sonnet"), true);
  const updated = await supervisor.updatePaseoSessionSettings(`coding:${local.chatId}`, { model: "gpt-local-plan" });
  assert.equal(updated.settings.current.model, "gpt-local-plan");
});
