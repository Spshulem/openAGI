import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { waitForRuntimeHealth } from "../scripts/smoke-runtime.mjs";

const execFile = promisify(execFileCb);
const installer = fileURLToPath(new URL("../scripts/install.sh", import.meta.url));
const cli = fileURLToPath(new URL("../bin/openagi.js", import.meta.url));
const token = "test-only-dashboard-credential";
const releases = "https://github.com/Spshulem/openAGI/releases";

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-install-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, "openagi state");
  fs.mkdirSync(data);
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, OPENAGI_DATA_DIR: data,
    OPENAGI_DISCOVERY: "0", OPENAGI_DECISIONS_OWNER_INTENT: "off", NODE_ENV: "test",
    CODEX_HOME: path.join(home, ".codex"),
  };
  return { home, data, env };
}

function mockCommand(dir, name, script) {
  fs.writeFileSync(path.join(dir, name), "#!/bin/sh\nset -eu\n" + script + "\n", { mode: 0o755 });
}

test("verified Linux install and upgrade switch only the launcher, with explicit user service activation", {
  skip: process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)
}, (t) => {
  const { home, data, env } = sandbox(t);
  const bin = path.join(home, "bin"), assets = path.join(home, "assets");
  const target = path.join(home, "my OpenAGI"), commands = path.join(home, "commands");
  const name = "OpenAGI-Linux-" + process.arch + ".tar.gz";
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(data, ".env"), "OPENAGI_AUTH_TOKEN=" + token + "\nPORT=43601\n");
  for (const tag of ["v1.2.3", "v1.2.4"]) {
    const parent = path.join(assets, tag), bundle = path.join(parent, "OpenAGI");
    fs.mkdirSync(path.join(bundle, "node"), { recursive: true });
    fs.mkdirSync(path.join(bundle, "bin"));
    mockCommand(path.join(bundle, "node"), "node", 'exec "' + process.execPath + '" "$@"');
    fs.writeFileSync(path.join(bundle, "bin/openagi.js"), "// fixture runtime");
    const version = tag.slice(1);
    fs.writeFileSync(path.join(bundle, "package.json"), JSON.stringify({ version }));
    fs.writeFileSync(path.join(bundle, "runtime-manifest.json"), JSON.stringify({
      version, platform: process.platform, arch: process.arch, nodeVersion: process.version
    }));
    const archive = path.join(parent, name);
    const tar = spawnSync("tar", ["-czf", archive, "-C", parent, "OpenAGI"], { env });
    assert.equal(tar.status, 0);
    fs.writeFileSync(archive + ".sha256", createHash("sha256").update(fs.readFileSync(archive)).digest("hex") + "  " + name + "\n");
  }

  mockCommand(bin, "id", 'echo 1001');
  mockCommand(bin, "systemctl", [
    'printf "systemctl %s\\n" "$*" >> "$TEST_COMMANDS"',
    'case "$*" in *ActiveState*) echo inactive ;; esac'
  ].join("\n"));
  mockCommand(bin, "curl", [
    'output=',
    'while [ "$#" -gt 1 ]; do case "$1" in --output) output="$2"; shift ;; esac; shift; done',
    'printf "curl %s\\n" "$1" >> "$TEST_COMMANDS"',
    'case "$1" in',
    '  http://127.0.0.1:43601/health) exit "${TEST_PORT_RESULT:-7}" ;;',
    "  'http://127.0.0.1:43601/health?client=g2') printf '%s' '{\"service\":\"openagi\"}' ;;",
    '  "' + releases + '/latest") printf "' + releases + '/tag/v1.2.3" ;;',
    '  "' + releases + '/download/"*)',
    '    rel=${1#*/download/}',
    '    if [ "${TEST_BAD_CHECKSUM:-}" = 1 ] && [ "${rel##*.}" = sha256 ]; then',
    '      printf "%064d  %s\\n" 0 "' + name + '" > "$output"',
    '    else cp "$TEST_ASSETS/$rel" "$output"; fi ;;',
    '  *) exit 22 ;;',
    'esac'
  ].join("\n"));
  Object.assign(env, { PATH: bin + ":" + env.PATH, TEST_ASSETS: assets, TEST_COMMANDS: commands });
  const run = (args, extras = {}) => spawnSync("sh", [installer, ...args, "--install-dir", target], {
    env: { ...env, ...extras }, encoding: "utf8", cwd: home
  });
  let res = run(["--dry-run", "--launch", "service"]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /43601\/fleet/);
  assert.equal(fs.existsSync(commands), false);
  assert.equal(fs.existsSync(target), false);

  res = run(["install"]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /OpenAGI v1\.2\.3 installed/);
  assert.match(res.stdout, /Optional guided setup/);
  assert.ok(!res.stdout.includes(token));
  assert.doesNotMatch(fs.readFileSync(commands, "utf8"), /systemctl/);
  const active = () => fs.readlinkSync(path.join(target, "runtime"));
  assert.equal(active(), "releases/v1.2.3");

  res = run(["upgrade", "--version", "v1.2.4"], { TEST_BAD_CHECKSUM: "1" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /SHA-256 verification failed/);
  assert.equal(active(), "releases/v1.2.3");
  res = run(["upgrade", "--version", "v1.2.4"], { TEST_PORT_RESULT: "0" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /already in use/);
  assert.equal(active(), "releases/v1.2.3");

  res = run(["upgrade", "--version", "v1.2.4", "--launch", "service"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(active(), "releases/v1.2.4");
  assert.equal(fs.readFileSync(path.join(data, ".env"), "utf8"), "OPENAGI_AUTH_TOKEN=" + token + "\nPORT=43601\n");
  const unit = fs.readFileSync(path.join(home, ".config/systemd/user/openagi.service"), "utf8");
  assert.ok(unit.split("\n").includes("WorkingDirectory=" + path.join(target, "runtime")));
  assert.ok(unit.includes('Environment="OPENAGI_DATA_DIR=' + data + '"'));
  assert.ok(unit.includes('ExecStart=:"' + path.join(target, "runtime/node/node") + '"'));
  assert.ok(!unit.includes(token));
  assert.match(fs.readFileSync(commands, "utf8"), /systemctl --user enable --now openagi.service/);
  assert.match(run(["upgrade", "--version", "v1.2.3"]).stderr, /Refusing to downgrade/);
});

test("CLI uses the owner's local daemon, previews before copying, and leaves source files in place", { timeout: 25000 }, async (t) => {
  const { home, data, env } = sandbox(t);
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  fs.writeFileSync(path.join(data, ".env"), "OPENAGI_AUTH_TOKEN=" + token + "\nPORT=" + port + "\n");
  const work = path.join(home, "sample-project");
  const sessions = path.join(env.CODEX_HOME, "sessions", "2026", "12", "13");
  fs.mkdirSync(work);
  fs.mkdirSync(sessions, { recursive: true });
  const transcript = path.join(sessions, "rollout-2026-12-13T00-00-00-019a0000-0000-7000-8000-000000000401.jsonl");
  const secretTitle = "A fixture title that should not enter CLI output";
  const original = [
    { type: "session_meta", timestamp: "2026-12-13T00:00:00Z", payload: { cwd: work, originator: "codex_cli_rs" } },
    { type: "response_item", timestamp: "2026-12-13T00:01:00Z", payload: {
      type: "message", role: "user", content: [{ type: "input_text", text: secretTitle }]
    } }
  ].map(JSON.stringify).join("\n") + "\n";
  fs.writeFileSync(transcript, original);

  const child = spawn(process.execPath, [cli, "launch", "web"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 3000);
      await exited;
      clearTimeout(force);
    }
  });
  let stdout = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.resume();
  const base = "http://127.0.0.1:" + port;
  await waitForRuntimeHealth(child, base + "/health", { timeoutMs: 12000 });
  const run = (...args) => execFile(process.execPath, [cli, ...args], { env, cwd: home, timeout: 10000 });
  assert.ok(stdout.includes(base + "/fleet"));
  const fleet = await fetch(base + "/fleet", { headers: { authorization: "Bearer " + token } });
  assert.equal(fleet.status, 200);
  await fleet.body.cancel();
  assert.equal((await run("supervise")).stdout.trim(), base + "/fleet");
  await assert.rejects(run("launch", "web"), /stop the service that owns the port/);
  const preview = await run("coding", "import", "--sources", "codex", "--dry-run", "--json");
  assert.equal(JSON.parse(preview.stdout).counts.newChats, 1);
  const apply = await run("coding", "import", "--sources", "codex", "--apply", "--json");
  assert.equal(JSON.parse(apply.stdout).counts.newChats, 1);
  const again = await run("coding", "import", "--sources", "codex", "--json");
  assert.equal(JSON.parse(again.stdout).counts.newChats, 0);
  const allOutput = stdout + preview.stdout + apply.stdout + again.stdout;
  for (const privateValue of [token, secretTitle, transcript]) assert.ok(!allOutput.includes(privateValue));
  assert.equal(fs.readFileSync(transcript, "utf8"), original);
});
