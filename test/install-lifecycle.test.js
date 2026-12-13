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
    'case "$*" in',
    '  *ActiveState*) echo inactive ;;',
    '  *FragmentPath*) printf "%s\\n" "${TEST_UNIT_FRAGMENT:-}" ;;',
    '  *DropInPaths*) printf "%s\\n" "${TEST_UNIT_DROPINS:-}" ;;',
    'esac'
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

  res = run(["install", "--version", "v1.2.3", "--launch", "service"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const unitPath = path.join(home, ".config/systemd/user/openagi.service");
  const originalUnit = fs.readFileSync(unitPath, "utf8");
  fs.appendFileSync(unitPath, "ExecStartPost=/bin/true\n");
  res = run(["upgrade", "--version", "v1.2.4", "--launch", "service"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /existing user unit differs/);
  assert.equal(active(), "releases/v1.2.3");
  assert.equal(fs.existsSync(path.join(target, "releases/v1.2.4")), false);
  fs.writeFileSync(unitPath, originalUnit);

  res = run(["upgrade", "--version", "v1.2.4", "--launch", "service"], { TEST_UNIT_FRAGMENT: path.join(home, "foreign.service") });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Another user unit owns/);
  assert.equal(active(), "releases/v1.2.3");
  res = run(["upgrade", "--version", "v1.2.4", "--launch", "service"], { TEST_UNIT_DROPINS: "/mock/override.conf" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /has user or system overrides/);
  assert.equal(active(), "releases/v1.2.3");

  const otherPath = path.join(home, "other tools") + ":" + env.PATH;
  res = run(["upgrade", "--version", "v1.2.4", "--launch", "service"], { PATH: otherPath, TEST_UNIT_FRAGMENT: unitPath });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(active(), "releases/v1.2.4");
  assert.equal(fs.readFileSync(path.join(data, ".env"), "utf8"), "OPENAGI_AUTH_TOKEN=" + token + "\nPORT=43601\n");
  const unit = fs.readFileSync(unitPath, "utf8");
  assert.equal(unit, originalUnit, "preserve the unit's existing PATH and launch configuration");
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

function dockerFixture(t) {
  const { home, env } = sandbox(t);
  const bin = path.join(home, "bin");
  const legacy = path.join(home, "old docker"), dest = path.join(home, ".local/share/openagi/docker");
  const log = path.join(home, "commands");
  fs.mkdirSync(bin);
  mockCommand(bin, "id", "echo 1001");
  mockCommand(bin, "mkdir", [
    'for arg in "$@"; do case "$arg" in -p|"$HOME"/*) ;; *) echo "Not writable: $arg" >&2; exit 1 ;; esac; done',
    'exec /bin/mkdir "$@"'
  ].join("\n"));
  const fixtureToken = "f".repeat(64);
  mockCommand(bin, "openssl", 'printf "%s\\n" "' + fixtureToken + '"');
  mockCommand(bin, "curl", 'exit 7');
  mockCommand(bin, "docker", [
    'printf "%s\\n" "$*" >> "$TEST_COMMANDS"',
    'case "$1 $2" in',
    '  "volume ls")',
    '    [ "${TEST_LIST_FAIL:-0}" = 0 ] || exit 1',
    '    case "$*" in *--filter*) printf "%s\\n" "${TEST_COMPOSE_VOLUMES:-}" ;; *) printf "%s\\n" "${TEST_VOLUMES:-}" ;; esac ;;',
    '  "volume inspect")',
    '    while [ "$#" -gt 1 ]; do shift; done',
    '    printf "%s\\n" "${TEST_VOLUMES:-}" | grep -Fxq -- "$1" || exit 1',
    '    printf "%s" "${TEST_VOLUME_OWNER:-}" ;;',
    '  "ps --all") case "$*" in',
    '     *"volume="*) printf "%s" "${TEST_CONTAINER_OWNER:-}" ;;',
    '  esac ;;',
    '  "ps --filter") printf "%s" "${TEST_ACTIVE:-}" ;;',
    '  "compose --project-name") case "$*" in *pull|*"up -d") ;; *) exit 1 ;; esac ;;',
    '  *) exit 1 ;;',
    'esac'
  ].join("\n"));
  const run = (args = [], extras = {}) => spawnSync("sh", [installer, "install", "--mode", "docker", "--version", "v1.2.3", ...args], {
    env: { ...env, HOME: home, OPENAGI_DATA_DIR: path.join(home, ".openagi"), PATH: bin + ":" + env.PATH,
      OPENAGI_LEGACY_DOCKER_DIR: legacy, TEST_COMMANDS: log, ...extras },
    encoding: "utf8", cwd: home
  });
  return { home, legacy, dest, run, log, fixtureToken };
}

test("Docker installs in the current user's data directory with a fixed volume name", { skip: process.platform !== "linux" }, t => {
  const { dest, run, log, fixtureToken } = dockerFixture(t);
  const result = run(["--launch", "service"]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const compose = path.join(dest, "docker-compose.yml");
  const contents = fs.readFileSync(compose, "utf8");
  assert.match(contents, /name: openagi-data/);
  assert.doesNotMatch(contents, /external: true/);
  assert.equal(fs.statSync(compose).mode & 0o777, 0o600);
  assert.ok(!result.stdout.includes(fixtureToken) && !result.stderr.includes(fixtureToken));
  assert.match(fs.readFileSync(log, "utf8"), /compose --project-name openagi-installer .+ up -d/);
});

test("Docker reuses the exact old standalone volume and refuses ambiguous or Compose-owned state", { skip: process.platform !== "linux" }, t => {
  const { dest, run, log } = dockerFixture(t);
  let result = run([], { TEST_LIST_FAIL: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not list Docker volumes/);
  result = run([], { TEST_VOLUMES: "openagi-data\nprevious_openagi-data" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Multiple .*volumes.*--docker-volume/);
  for (const env of [{ TEST_VOLUME_OWNER: "old-project" }, { TEST_CONTAINER_OWNER: "9a77" }, { TEST_ACTIVE: "af17" }]) {
    result = run([], { TEST_VOLUMES: "openagi-data", ...env });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /owned by Compose|running container/);
  }
  assert.equal(fs.existsSync(path.join(dest, "docker-compose.yml")), false);
  assert.doesNotMatch(fs.readFileSync(log, "utf8"), / pull|up -d/);

  result = run(["--docker-volume", "openagi-data"], { TEST_VOLUMES: "openagi-data\nprevious_openagi-data" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(fs.readFileSync(path.join(dest, "docker-compose.yml"), "utf8"),
    /volumes:\n  openagi-data:\n    name: openagi-data\n    external: true/);
});

test("Docker leaves old Compose configuration in its owning directory", { skip: process.platform !== "linux" }, t => {
  const { legacy, dest, home, run, log } = dockerFixture(t);
  const alternate = path.join(home, "another install");
  fs.mkdirSync(legacy);
  const prior = path.join(legacy, "docker-compose.yml");
  fs.writeFileSync(prior, "# existing deployment\n");
  for (const args of [[], ["--install-dir", alternate]]) {
    const result = run(args, { TEST_VOLUMES: "openagi-data" });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(prior), result.stderr);
    assert.equal(fs.readFileSync(prior, "utf8"), "# existing deployment\n");
  }
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(alternate), false);
  assert.equal(fs.existsSync(log), false);
});

test("Docker automatically adopts an unambiguous standalone volume with a custom install directory", {
  skip: process.platform !== "linux"
}, t => {
  const { home, dest, run, log } = dockerFixture(t);
  const custom = path.join(home, "custom Docker path");
  const result = run(["--install-dir", custom, "--launch", "service"], { TEST_VOLUMES: "openagi-data\nunrelated" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(fs.existsSync(dest), false);
  assert.match(fs.readFileSync(path.join(custom, "docker-compose.yml"), "utf8"),
    /volumes:\n  openagi-data:\n    name: openagi-data\n    external: true/);
  assert.match(fs.readFileSync(log, "utf8"), /compose --project-name openagi-installer .+ up -d/);
});

test("Mac desktop opens against a healthy OpenAGI daemon and refuses unrelated listeners", { skip: process.platform === "win32" }, t => {
  const { home, env } = sandbox(t);
  const bin = path.join(home, "bin"), log = path.join(home, "commands"), apps = path.join(home, "Mac apps");
  fs.mkdirSync(bin);
  mockCommand(bin, "id", "echo 1001");
  mockCommand(bin, "uname", 'case "$1" in -s) echo Darwin ;; -m) echo arm64 ;; *) exit 1 ;; esac');
  for (const command of ["spctl", "codesign"]) mockCommand(bin, command, 'printf "%s\\n" "$*" >> "$TEST_COMMANDS"');
  mockCommand(bin, "plutil", "printf '1.2.3'");
  mockCommand(bin, "ditto", 'cp -R "$1" "$2"');
  mockCommand(bin, "hdiutil", [
    'case "$1" in attach) while [ "$1" != -mountpoint ]; do shift; done; mkdir -p "$2/OpenAGI.app/Contents" ;;',
    '  detach) ;; *) exit 1 ;; esac'
  ].join("\n"));
  mockCommand(bin, "open", 'printf "open %s\\n" "$*" >> "$TEST_COMMANDS"');
  mockCommand(bin, "curl", [
    'output=',
    'while [ "$#" -gt 1 ]; do case "$1" in --output) output="$2"; shift ;; esac; shift; done',
    'case "$1" in',
    '  https://github.com/Spshulem/openAGI/releases/download/v1.2.3/OpenAGI-1.2.3.dmg) : > "$output" ;;',
    '  http://127.0.0.1:43210/health) exit 0 ;;',
    "  'http://127.0.0.1:43210/health?client=g2') printf '%s\\n%s' \"$TEST_HEALTH\" \"$TEST_HTTP_CODE\" ;;",
    '  *) exit 22 ;;',
    'esac'
  ].join("\n"));
  const run = (health, status = "200") => spawnSync("sh", [installer, "install", "--mode", "mac", "--version", "v1.2.3",
    "--launch", "desktop", "--install-dir", apps], {
    env: { ...env, OPENAGI_DATA_DIR: path.join(home, ".openagi"), PATH: bin + ":" + env.PATH,
      TEST_COMMANDS: log, TEST_HEALTH: health, TEST_HTTP_CODE: status }, encoding: "utf8", cwd: home
  });
  const rejected = run('{"ok":true,"service":"other"}');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /not a healthy OpenAGI daemon/);
  assert.ok(!fs.existsSync(log) || !fs.readFileSync(log, "utf8").includes("open " + apps));
  const health = JSON.stringify({ service: "openagi", pairing: "even_g2", role: "main" }, null, 2);
  assert.equal(run(health, "503").status, 1);
  const admitted = run(health);
  assert.equal(admitted.status, 0, admitted.stderr + admitted.stdout);
  assert.ok(fs.readFileSync(log, "utf8").includes("open " + path.join(apps, "OpenAGI.app")));
});
