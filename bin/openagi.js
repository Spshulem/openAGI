#!/usr/bin/env node
// OpenAGI CLI. Run the daemon headless on a remote main over SSH and
// make it the MAIN that holds every integration; point other devices at it as
// thin "nodes" with `--remote` / `openagi pair`.
//
//   openagi serve [--host H] [--port P]   run the daemon (the main brain)
//   openagi chat [message]                send a message (interactive if none)
//   openagi status                        health + provider + task counts
//   openagi doctor                        diagnose setup/connection, print fixes
//   openagi setup                         print the dashboard/setup URL + token
//   openagi provider [use <claude-cli|codex-cli>]  check / verify+select a CLI sign-in provider
//   OPENAGI_REMOTE_TOKEN=… openagi pair [--worker-only] <url>  pair to an HTTPS remote main
//   openagi unpair                        forget the saved remote main
//   openagi tick                          fire a scheduler tick
//
// Global flags: --remote <url>  --token <token>  --json
// Target resolution: --remote flag > OPENAGI_REMOTE env > saved pairing > local.

import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "../src/data-dir.js";
import {
  resolveTarget, resolveUpdateTarget, CliClient, runDoctor, writeNodeConfig, normalizeBase,
  authorizeWorkerProxy, reconnectWorker, readNodeConfig, revokeAndClearNodeConfig, restartLocalDaemon, createRefreshingNodeClientProvider,
  readProviderState, useCliProvider, usesMacAppListener
} from "../src/cli-client.js";
import { pinnedRemoteOrigin } from "../src/node-control.js";
import { buildPairingUrl, assertPhoneReachable } from "../src/pair-phone.js";

const RESET = "\x1b[0m", DIM = "\x1b[2m", BOLD = "\x1b[1m", GREEN = "\x1b[32m", RED = "\x1b[31m", YELLOW = "\x1b[33m";
const tty = process.stdout.isTTY;
const c = (code, s) => (tty ? code + s + RESET : s);
const runtimeRoot = fileURLToPath(new URL("../", import.meta.url));
const importSources = ["paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor"];

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--live") flags.live = true;
    else if (a === "--use-proxy") flags.useProxy = argv[++i] ?? "";
    else if (a === "--remote") flags.remote = argv[++i];
    else if (a === "--token") flags.token = argv[++i];
    else if (a === "--host") flags.host = argv[++i];
    else if (a === "--port") flags.port = argv[++i] ?? "";
    else if (a === "--platform") flags.platform = argv[++i];
    else if (a === "--url") flags.url = argv[++i];
    else if (a === "--allow") flags.allow = argv[++i];
    else if (a === "--allow-chat") flags.allowChat = argv[++i];
    else if (a === "--check") flags.check = true;
    else if (a === "--no-archived") flags["no-archived"] = true;
    else if (a === "--from") flags.from = argv[++i];
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--open") flags.open = true;
    else if (a === "--apply") flags.apply = true;
    else if (a === "--sources") flags.sources = argv[++i] ?? "";
    else if (a === "--force") flags.force = true;
    else if (a === "--replace") flags.replace = true;
    else if (a === "--worker-only") flags.workerOnly = true;
    else if (a === "--respond") flags.respond = argv[++i];
    else if (a === "--capture") flags.capture = argv[++i];
    else if (a === "--trigger") flags.trigger = argv[++i];
    else if (a === "--days") flags.days = argv[++i];
    else if (a === "--limit") flags.limit = argv[++i];
    else if (a === "--wait") flags.wait = argv[++i];
    else if (a === "-h" || a === "--help") flags.help = true;
    else positional.push(a);
  }
  return { flags, positional };
}

function makeClient(flags) {
  if (flags.port !== undefined) process.env.PORT = lifecyclePort(flags);
  const target = resolveTarget({ remote: flags.remote, token: flags.token });
  return { client: new CliClient(target), target };
}

function workspaceClient(flags, { workerInventory = false } = {}) {
  const { target, client } = makeClient(flags);
  if (target.source !== "node.json" || !target.nodeId) return { client, source: target.source, origin: target.url };
  // Leave the upstream grant on the desktop daemon. It already proxies
  // fleet queries to the paired hub and enforces the caller's access.
  const pairing = readNodeConfig();
  if (pairing?.workerOnly === true) {
    if (!workerInventory || !pairing.workerOnlyEnforced) throw new Error("Worker-only pairing. Use the main’s owner client for chat settings and coding history.");
    const local = resolveUpdateTarget();
    if (!local.token) throw new Error("Local worker authentication is unavailable.");
    return { client: new CliClient(local), worker: true, source: "local worker inventory", origin: local.url };
  }
  if (!pairing?.ownerProxyToken) throw new Error("The paired device lacks workspace access. Check openagi reconnect on this device.");
  const local = resolveUpdateTarget();
  if (!local.token) throw new Error("Local owner authentication is unavailable.");
  return { client: new CliClient(local), source: "paired main via local daemon", origin: target.url };
}

async function cmdServe(flags, onReady) {
  const { startServer } = await import("../src/boot.js");
  const { address, host } = await startServer({ host: flags.host, port: flags.port });
  console.log(c(GREEN, `OpenAGI main listening at ${address.url}`));
  if (host === "127.0.0.1") {
    console.log(c(DIM, "Bound to localhost. Remote nodes require an HTTPS endpoint (or an explicitly configured encrypted tunnel)."));
  } else {
    console.log(c(YELLOW, "Non-loopback HTTP must stay behind an authenticated HTTPS reverse proxy or encrypted tunnel before pairing nodes."));
  }
  onReady?.();
  // Keep the process alive; the server holds the event loop open.
}

function cmdInstall(action, args) {
  if (process.platform === "win32") {
    console.error("Use the Windows ZIP at https://github.com/Spshulem/openAGI/releases/latest. Stop the old launcher before replacing the runtime folder.");
    return 1;
  }
  const result = spawnSync("sh", [path.join(runtimeRoot, "scripts/install.sh"), action, ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? (result.signal === "SIGINT" ? 130 : 1);
}

// These commands visit the local instance even on a paired machine. Read
// only the port from the state file; never load unrelated credentials or a
// checkout's .env to build a URL.
function lifecyclePort(flags) {
  let configured;
  if (flags.port === undefined && process.env.PORT === undefined && !usesMacAppListener(resolveDataDir())) {
    try {
      const line = readFileSync(path.join(resolveDataDir(), ".env"), "utf8")
        .split(/\r?\n/).find(raw => /^\s*PORT\s*=/.test(raw));
      configured = line?.slice(line.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("Could not read the local state configuration.");
    }
  }
  const raw = flags.port ?? process.env.PORT ?? configured ?? "43210";
  if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new Error("Port must be a number from 1 to 65535.");
  }
  return String(Number(raw));
}

async function assertLocalPortFree(port) {
  await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", () => reject(new Error(
      `Could not use local port ${port}. Open http://127.0.0.1:${port}/fleet or stop the service that owns the port.`
    )));
    probe.listen({ host: "127.0.0.1", port: Number(port), exclusive: true }, () => probe.close(resolve));
  });
}

async function openSupervisor(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
  const browser = spawn(command, [url], { stdio: "ignore", windowsHide: true });
  return await new Promise(resolve => {
    browser.once("spawn", () => { browser.unref(); resolve(0); });
    browser.once("error", () => {
      console.error(`Could not open the browser. Visit ${url}.`);
      resolve(1);
    });
  });
}

async function cmdLaunch(positional, flags) {
  if (positional.length !== 1 || !["web", "desktop"].includes(positional[0]) ||
      Object.keys(flags).some(key => !["port", "open"].includes(key))) {
    throw new Error("Usage: openagi launch web [--port PORT] [--open] | openagi launch desktop");
  }
  if (positional[0] === "desktop") {
    if (process.platform !== "darwin") throw new Error("The native desktop app is available on macOS. Use openagi launch web here.");
    if (flags.port !== undefined || flags.open) throw new Error("The Mac app uses its own settings and port 43210.");
    await assertLocalPortFree("43210");
    const result = spawnSync("open", ["-b", "app.openagi.daemon"], { stdio: "inherit" });
    if (result.error || result.status !== 0) throw new Error("Could not open the installed OpenAGI Mac app.");
    console.log("Supervisor: http://127.0.0.1:43210/fleet");
    return 0;
  }
  const port = lifecyclePort(flags);
  await assertLocalPortFree(port);
  process.env.OPENAGI_DATA_DIR = resolveDataDir();
  process.chdir(runtimeRoot);
  await cmdServe({ host: "127.0.0.1", port }, () => {
    const url = `http://127.0.0.1:${port}/fleet`;
    console.log(`Supervisor: ${url}`);
    if (flags.open) void openSupervisor(url);
  });
}

function cmdSupervise(positional, flags) {
  if (positional.length || Object.keys(flags).some(key => !["port", "open"].includes(key))) {
    throw new Error("Usage: openagi supervise [--port PORT] [--open]");
  }
  process.env.PORT = lifecyclePort(flags);
  const url = resolveUpdateTarget().url + "/fleet";
  console.log(url);
  return flags.open ? openSupervisor(url) : 0;
}

async function cmdChat(positional, flags) {
  const { client, target } = makeClient(flags);
  const msg = positional.join(" ").trim();
  if (msg) {
    const res = await client.chat(msg);
    if (flags.json) { console.log(JSON.stringify(res.json ?? { error: res.error ?? res.status }, null, 2)); return res.ok ? 0 : 1; }
    if (!res.ok) { console.error(c(RED, `✗ ${res.error ?? "HTTP " + res.status}`)); return 1; }
    console.log(res.json?.reply ?? "(no reply)");
    return 0;
  }
  // Interactive REPL.
  console.log(c(DIM, `chatting with ${target.remote ? "main" : "local daemon"} at ${target.url} — Ctrl-D to exit`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: c(BOLD, "you ▸ ") });
  rl.prompt();
  for await (const line of rl) {
    const text = line.trim();
    if (!text) { rl.prompt(); continue; }
    const res = await client.chat(text);
    if (!res.ok) console.error(c(RED, `✗ ${res.error ?? "HTTP " + res.status}`));
    else console.log(c(GREEN, "openagi ▸ ") + (res.json?.reply ?? "(no reply)"));
    rl.prompt();
  }
  console.log();
  return 0;
}

async function cmdStatus(flags) {
  const { client, target } = makeClient(flags);
  const res = await client.health();
  if (flags.json) { console.log(JSON.stringify(res.json ?? { error: res.error ?? res.status }, null, 2)); return res.ok ? 0 : 1; }
  if (!res.ok) {
    console.error(c(RED, `✗ ${target.url} — ${res.status === 401 ? "unauthorized (bad/missing token)" : res.error ?? "HTTP " + res.status}`));
    return 1;
  }
  const h = res.json ?? {};
  const ah = h.status?.agentHost ?? {};
  const mem = h.status?.memory ?? {};
  console.log(`${c(GREEN, "●")} ${target.remote ? "main" : "local"} ${c(DIM, target.url)}`);
  if (target.workerOnly) {
    console.log(`  pairing:    ${target.workerOnlyEnforced === false
      ? c(YELLOW, "worker-only, but this main does not enforce it (update the main, then unpair and pair again)")
      : c(GREEN, "worker-only")} ${c(DIM, "— node credential only; use the main's dashboard")}`);
  }
  if (h.access === "node-scoped") {
    console.log(`  credential: ${c(GREEN, "paired node accepted")}`);
    console.log(`  main detail: ${c(DIM, "hidden from node-scoped credentials")}`);
  } else {
    console.log(`  provider:   ${ah.providerConfigured ? c(GREEN, ah.provider) : c(YELLOW, "not configured")}`);
    console.log(`  setup:      ${h.firstRun ? c(YELLOW, "incomplete (run `openagi setup`)") : c(GREEN, "complete")}`);
    console.log(`  memory:     short ${mem.short ?? 0} · medium ${mem.medium ?? 0} · long ${mem.long ?? 0}`);
  }
  const tasks = await client.tasks();
  if (tasks.ok) {
    const s = tasks.json?.stats?.user ?? {};
    console.log(`  user tasks: ${s.pending ?? 0} pending · ${s.total ?? 0} total`);
  }
  try {
    const workspace = workspaceClient(flags, { workerInventory: true });
    if (workspace.worker) console.log("  Fleet scope: local worker inventory");
    const [fleet, work] = await Promise.all([
      workspace.client.request("GET", "/fleet/api/state"),
      workspace.client.request("GET", "/fleet/api/active-work?limit=1")
    ]);
    if (fleet.ok && fleet.json?.mode) {
      const data = fleet.json;
      console.log(`  Supervisor: ${data.enabled ? data.mode : "disabled"} · last scan ${data.lastTickAt ?? "unknown"}`);
    } else console.log("  Supervisor: unavailable");
    if (work.ok && work.json?.counts) {
      const counts = work.json.counts;
      console.log(`  tracked:    ${counts.totalTracked} · ${counts.blocked} blocked · ${counts.orphanPrs} PRs without an owner`);
    }
  } catch { console.log("  Supervisor: workspace access unavailable"); }
  return 0;
}

async function cmdDoctor(flags) {
  const { client } = makeClient(flags);
  const result = await runDoctor(client);
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return result.ok ? 0 : 1; }
  for (const check of result.checks) {
    const mark = check.ok ? c(GREEN, "✓") : c(RED, "✗");
    console.log(`${mark} ${c(BOLD, check.name)}  ${check.detail}`);
    if (!check.ok && check.fix) console.log(`    ${c(YELLOW, "→ " + check.fix)}`);
  }
  console.log(result.ok ? c(GREEN, "\nAll checks passed.") : c(YELLOW, "\nSome checks need attention (see → above)."));
  return result.ok ? 0 : 1;
}

async function cmdSetup(flags) {
  // Headless boxes can't open a browser; print the URL + token so the user can
  // open it from any device on the network.
  const { client, target } = makeClient(flags);
  const res = await client.health();
  const setupUrl = `${target.url}/setup`;
  if (!res.ok && res.status === 0 && !target.remote) {
    console.log(c(YELLOW, "The local daemon isn't running. Start it first: ") + c(BOLD, "openagi serve"));
    console.log(c(DIM, `Then open ${setupUrl} in a browser.`));
    return 1;
  }
  console.log(`Open the setup wizard: ${c(BOLD, setupUrl)}`);
  if (target.nodeId) console.log(c(DIM, "This paired node retains only a scoped credential; open the setup URL with the main's admin login."));
  // The token is an owner credential. Show it to a person at a terminal, but
  // never write it into a pipe, log file or coding-agent transcript.
  else if (target.token && tty) console.log(c(DIM, `Auth token (for the login prompt / nodes): ${target.token}`));
  else if (target.token) console.log("Auth token: hidden because output is not a terminal. Run `openagi setup` yourself in a terminal to show it.");
  else console.log(c(DIM, "No auth token known here — the wizard will generate one on first run."));
  return 0;
}

async function cmdProvider(positional, flags) {
  const [sub, choice] = positional;
  const { client } = makeClient(flags);
  if (!sub || sub === "status") {
    const state = await readProviderState(client);
    if (flags.json) { console.log(JSON.stringify(state, null, 2)); return state.ok ? 0 : 1; }
    if (!state.ok) {
      console.error(c(RED, `✗ ${state.error}`));
      if (state.fix) console.error(c(YELLOW, `  → ${state.fix}`));
      return 1;
    }
    console.log(`active:     ${state.configured ? c(GREEN, state.active) : c(YELLOW, "none (no working model yet)")}${state.model ? c(DIM, ` · ${state.model}`) : ""}`);
    console.log(`preference: ${state.preference}`);
    for (const [id, p] of Object.entries(state.cli)) {
      console.log(`${id.padEnd(11)} ${p.found ? c(GREEN, "CLI found for the daemon's user") + c(DIM, ` — sign-in not checked; \`${p.signIn}\`, then \`openagi provider use ${id}\` verifies it`) : c(DIM, `not found — install ${p.label}, then run \`${p.signIn}\` yourself`)}`);
    }
    return 0;
  }
  if (sub !== "use") {
    console.error(c(RED, "usage: openagi provider [status] | openagi provider use <claude-cli|codex-cli> [--replace]"));
    return 1;
  }
  const result = await useCliProvider(client, String(choice ?? "").toLowerCase(), { replace: Boolean(flags.replace) });
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return result.ok ? 0 : 1; }
  if (!result.ok) {
    console.error(c(RED, `✗ ${result.step}: ${result.error}`));
    if (result.fix) console.error(c(YELLOW, `  → ${result.fix}`));
    return 1;
  }
  console.log(c(GREEN, `✓ ${result.provider} answered a real test prompt and is now the active provider`) + (result.model ? c(DIM, ` (${result.model})`) : ""));
  return 0;
}

async function cmdPair(positional, flags) {
  const url = positional[0];
  if (!url) { console.error(c(RED, "usage: OPENAGI_REMOTE_TOKEN=… openagi pair [--worker-only] <main-url>")); return 1; }
  if (flags.token) {
    console.error(c(RED, "refusing a pairing credential on the command line; set OPENAGI_REMOTE_TOKEN in the environment instead"));
    return 1;
  }
  const dataDir = resolveDataDir();
  const remote = normalizeBase(url);
  const allowInsecureRemote = process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY === "1"
    || String(process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY ?? "").toLowerCase() === "true";
  try {
    pinnedRemoteOrigin(remote, { allowInsecureRemote });
  } catch (error) {
    console.error(c(RED, `✗ ${error.message}`));
    return 1;
  }
  const existing = readNodeConfig(dataDir);
  let existingRemote = null;
  if (existing?.remote) {
    try { existingRemote = pinnedRemoteOrigin(normalizeBase(existing.remote), { allowInsecureRemote }); }
    catch {
      console.error(c(RED, "✗ the saved pairing is invalid; run `openagi unpair --force` before pairing again."));
      return 1;
    }
    if (existingRemote !== remote) {
      console.error(c(RED, "✗ this device is already paired with a different main; run `openagi unpair` first."));
      return 1;
    }
  }
  // Worker-only is chosen when a pairing is created. Neither direction is
  // converted in place: the main would keep (or never get) the owner grant.
  const workerOnly = flags.workerOnly === true;
  if (existing?.remote && existing.workerOnly === true && !workerOnly) {
    console.error(c(RED, "✗ this device is paired worker-only, so it never holds owner access on the main."));
    console.error(c(DIM, "To give it owner access, run `openagi unpair`, then pair again without --worker-only."));
    return 1;
  }
  if (existing?.remote && existing.workerOnly !== true && workerOnly) {
    console.error(c(RED, "✗ this device already has a full pairing with that main; it is not converted in place."));
    console.error(c(DIM, "Run `openagi unpair` first (it revokes the current credentials on the main), then `openagi pair --worker-only`."));
    return 1;
  }
  if (workerOnly) return await pairWorkerOnly({ dataDir, remote, existing });
  const alreadyConfirmed = existingRemote === remote && existing?.nodeEnrollmentConfirmed === true;
  // Older workers have only the operational token. An explicit owner
  // credential can authorize the new workspace proxy without replacing
  // their stable node id or weakening the existing worker credential.
  const authorizeProxy = alreadyConfirmed && !existing?.ownerProxyToken && Boolean(process.env.OPENAGI_REMOTE_TOKEN);
  const pairingToken = alreadyConfirmed && !authorizeProxy
    ? null
    : (process.env.OPENAGI_REMOTE_TOKEN ?? (existingRemote === remote ? existing?.token : null) ?? null);
  if (authorizeProxy) {
    const result = await authorizeWorkerProxy({ dataDir, remote, token: pairingToken, allowInsecureRemote });
    if (!result.ok) {
      console.error(c(RED, `✗ main refused workspace authorization (${result.status || "unreachable"}); your existing worker pairing is still active.`));
      return 1;
    }
  }
  const file = writeNodeConfig({ remote, token: alreadyConfirmed ? null : pairingToken }, dataDir);
  console.log(c(GREEN, alreadyConfirmed && !authorizeProxy ? `✓ pairing with ${remote} is already confirmed` : `✓ pairing saved for ${remote}`));
  if (!await activateSavedPairing(dataDir, file)) return 1;
  if (!alreadyConfirmed && !pairingToken) console.log(c(YELLOW, MISSING_PAIRING_SECRET));
  return 0;
}

const MISSING_PAIRING_SECRET = "No OPENAGI_REMOTE_TOKEN was set. An authenticated main cannot enroll this node until it is provided for the first handshake.";

// The saved secret is used once, by the local daemon, to enroll without an
// owner-proxy credential; the daemon erases it when main confirms.
async function pairWorkerOnly({ dataDir, remote, existing }) {
  const alreadyConfirmed = existing?.nodeEnrollmentConfirmed === true;
  const pairingToken = alreadyConfirmed ? null : (process.env.OPENAGI_REMOTE_TOKEN ?? existing?.token ?? null);
  const file = writeNodeConfig({ remote, token: pairingToken, workerOnly: true }, dataDir);
  console.log(c(GREEN, alreadyConfirmed ? `✓ worker-only pairing with ${remote} is already confirmed` : `✓ worker-only pairing saved for ${remote}`));
  console.log(c(DIM, "This device holds only its node credential: it runs work the main sends it and has no owner access there."));
  if (!await activateSavedPairing(dataDir, file)) return 1;
  if (!alreadyConfirmed && !pairingToken) console.log(c(YELLOW, MISSING_PAIRING_SECRET));
  return 0;
}

async function activateSavedPairing(dataDir, file) {
  const local = await restartLocalDaemon({ dataDir });
  if (local.restarted) {
    console.log(c(DIM, `saved to ${file}; the local daemon accepted a restart request to activate the pairing.`));
    console.log(c(DIM, "A supervised installation starts again automatically; otherwise start OpenAGI again."));
    return true;
  }
  if (local.running === false) {
    console.log(c(DIM, `saved to ${file}; the local daemon is not running and will load the pairing on its next start.`));
    return true;
  }
  console.error(c(RED, "✗ pairing was saved, but the running local daemon could not be restarted."));
  console.error(c(DIM, "Restart OpenAGI before relying on the new pairing."));
  return false;
}

async function cmdPairPhone(flags) {
  const platform = flags.platform ?? "ios";
  if (platform !== "ios" && platform !== "android") {
    console.error(c(RED, "usage: openagi pair-phone --platform ios|android [--url https://host:port]"));
    return 1;
  }
  const target = resolveUpdateTarget({ token: flags.token });
  const local = normalizeBase(flags.url ?? process.env.OPENAGI_URL ?? target.url);
  const headers = { "content-type": "application/json" };
  const ownerToken = target.token;
  if (ownerToken) headers.authorization = `Bearer ${ownerToken}`;
  let issued;
  try {
    const res = await fetch(`${local}/nodes/enrollment-code`, {
      method: "POST", headers, body: JSON.stringify({ platform: "mobile" })
    });
    if (!res.ok) {
      console.error(c(RED, `x the daemon refused to issue a code (${res.status})`));
      if (res.status === 401) console.error(c(DIM, "  The saved local owner credential was rejected. Open this daemon's setup page to check its authentication."));
      if (res.status === 409) console.error(c(DIM, "  This machine is a worker. Run openagi pair-phone --platform " + platform + " on your main OpenAGI server, or use its phone-pairing page. A worker pairing does not authorize issuing new phone codes."));
      return 1;
    }
    issued = await res.json();
  } catch (error) {
    console.error(c(RED, `x could not reach OpenAGI at ${local}: ${error.message}`));
    return 1;
  }
  // The phone must be told an address IT can reach, which is rarely the one
  // the CLI just used. OPENAGI_PUBLIC_URL is that address when it is set.
  const reachableCandidate = issued.publicUrl || flags.url || local;
  let origin;
  let pairingUrl;
  try {
    origin = assertPhoneReachable(reachableCandidate);
    pairingUrl = buildPairingUrl({ baseUrl: origin, code: issued.code, platform });
  } catch (error) {
    console.error(c(RED, `x ${error.message}`));
    console.error(c(DIM, "  pass the phone-reachable address explicitly: openagi pair-phone --url http://<tailnet-host>:43210"));
    return 1;
  }
  console.log("");
  console.log(`  In the OpenAGI app on your ${platform === "ios" ? "iPhone" : "Android phone"}, tap Pair and enter:`);
  console.log("");
  console.log(`    server: ${c(GREEN, origin)}`);
  console.log(`    code:   ${c(GREEN, issued.code)}`);
  console.log("");
  console.log(c(DIM, "  or open this link on the phone instead of typing anything:"));
  console.log(`    ${c(DIM, pairingUrl)}`);
  console.log("");
  console.log(c(DIM, `  single use, expires ${issued.expiresAt}`));
  return 0;
}

async function cmdReconnect(flags) {
  const waitMs = flags.wait === undefined ? undefined : Math.max(1_000, Number(flags.wait) * 1_000);
  const result = await reconnectWorker({
    dataDir: resolveDataDir(),
    allowInsecureRemote: process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY === "1"
      || String(process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY ?? "").toLowerCase() === "true",
    waitMs
  });
  if (flags.json) {
    const safe = { ...result, request: result.request ? { ...result.request, ownerProxyToken: undefined } : result.request };
    console.log(JSON.stringify(safe, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    console.error(c(result.code === "approval_pending" ? YELLOW : RED, `✗ ${result.message}`));
    if (result.requestId) console.error(c(DIM, `  request: ${result.requestId}`));
    if (result.code === "not-paired") console.error(c(DIM, "  This preserves the existing phone pairing; use the normal secure main pairing once to establish the node credential."));
    return 1;
  }
  console.log(c(GREEN, "✓ owner approval received; scoped reconnect credential saved."));
  console.log(c(DIM, `  request: ${result.requestId}`));
  if (result.local?.restarted) console.log(c(DIM, "  local daemon accepted a supervised restart."));
  else if (result.local?.running === false) console.log(c(DIM, "  local daemon is not running; it will load the saved credential on next start."));
  else if (result.local && !result.local.applied) console.log(c(YELLOW, "  restart is still required before the running daemon can use the new authorization."));
  return 0;
}

async function cmdUnpair(flags) {
  const allowInsecureRemote = process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY === "1"
    || String(process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY ?? "").toLowerCase() === "true";
  const result = await revokeAndClearNodeConfig({
    dataDir: resolveDataDir(),
    force: flags.force === true,
    allowInsecureRemote,
    restartLocal: true
  });
  if (result.removed) {
    console.log(c(GREEN, result.revoked
      ? "✓ node credential revoked and local pairing removed."
      : "✓ local pairing removed; commands target the local daemon again."));
    if (result.forced) {
      console.log(c(YELLOW, "Remote revocation was not confirmed. Remove the node from the main when it is reachable."));
    }
    if (result.local?.restarted) {
      console.log(c(DIM, "The local daemon accepted a restart request to apply the change."));
      console.log(c(DIM, "A supervised installation starts again automatically; otherwise start OpenAGI again."));
    } else if (result.local?.running === false) {
      console.log(c(DIM, "The local daemon is not running and will load the unpaired state on its next start."));
    } else if (result.local && !result.local.applied) {
      console.error(c(RED, "✗ the old remote credential was revoked, but the running local daemon could not be restarted."));
      console.error(c(DIM, "Restart OpenAGI before relying on local-only routing."));
      return 1;
    }
    return 0;
  }
  if (result.reason === "not-paired") {
    console.log(c(DIM, "no pairing was set."));
    return 0;
  }
  if (result.reason === "local-daemon-restart-required") {
    console.error(c(RED, "✗ the running local daemon could not be restarted safely, so the local pairing was kept."));
    console.error(c(DIM, "Fix or restart the local daemon, then run `openagi unpair` again."));
    return 1;
  }
  console.error(c(RED, "✗ remote credential revocation was not confirmed; the local pairing was kept so this can be retried."));
  console.error(c(DIM, "Retry when the main is reachable, or use `openagi unpair --force` to forget only the local pairing."));
  return 1;
}

async function cmdMigrate(positional, flags) {
  const { detectSource, defaultSourceDir, extract, applyMigration } = await import("../src/migrate.js");
  const { resolveDataDir } = await import("../src/data-dir.js");
  let source = positional[0];
  if (!source) {
    source = detectSource();
    if (!source) { console.error(c(RED, "couldn't detect an OpenClaw or Hermes install — pass `openagi migrate <openclaw|hermes> --from <dir>`")); return 1; }
    console.log(c(DIM, `detected: ${source}`));
  }
  const dir = flags.from ?? defaultSourceDir(source);
  let extracted;
  try { extracted = extract(source, dir); }
  catch (error) { console.error(c(RED, `✗ ${error.message}`)); return 1; }

  console.log(`${c(BOLD, `Migrate ${source}`)} from ${c(DIM, dir)}`);
  console.log(`  agent name:  ${extracted.agentName ? c(GREEN, extracted.agentName) : c(YELLOW, "(none found)")}`);
  console.log(`  persona:     ${extracted.persona ? c(GREEN, "yes") : c(YELLOW, "none")}`);
  console.log(`  memories:    ${extracted.memories.length}`);
  console.log(`  telegram:    ${extracted.telegram.length ? c(GREEN, extracted.telegram.map((t) => t.label).join(", ")) : "none"}`);
  for (const n of extracted.notes) console.log(c(DIM, `  note: ${n}`));

  if (flags.dryRun || flags.check) { console.log(c(YELLOW, "\n(dry run — nothing applied. Re-run without --dry-run to migrate.)")); return 0; }

  const { client, target } = makeClient(flags);
  const health = await client.health();
  if (!health.ok) { console.error(c(RED, `✗ OpenAGI main unreachable at ${target.url} — start it (\`openagi serve\`) or pass --remote`)); return 1; }

  const result = await applyMigration({ extracted, dataDir: resolveDataDir(), client });
  console.log(c(GREEN, `\n✓ migrated: ${result.importedMemories}/${extracted.memories.length} memories imported`)
    + (result.persona ? c(GREEN, ", persona written") : "")
    + (extracted.telegram.length ? c(GREEN, ", telegram configured") : ""));
  console.log(c(DIM, "Restart the main to apply the persona + telegram (`openagi update`, or restart the service)."));
  if (extracted.telegram.length) console.log(c(YELLOW, "If OpenClaw/Hermes is still running, stop it first — Telegram allows only one poller per bot token."));
  return 0;
}

async function cmdPurgeOutcomes(flags) {
  const { purgePoisonedOutcomes } = await import("../src/migrate.js");
  const dryRun = flags.dryRun === true || flags.check === true || process.env.OPENAGI_MIGRATE_DRY_RUN === "1";
  const result = purgePoisonedOutcomes({ dryRun });
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  if (result.dryRun) console.log(c(YELLOW, "\n(dry run - nothing changed. Stop the daemon, then re-run without --dry-run to purge.)"));
  else if (result.removed > 0) console.log(c(GREEN, `✓ purged ${result.removed} poisoned outcomes (backup: ${result.backupPath})`) + c(DIM, "\nRestart the daemon so it reloads the cleaned snapshot."));
  else console.log(c(GREEN, "✓ nothing to purge."));
  return 0;
}

async function cmdImessageServer(flags) {
  const { createImessageServer } = await import("../src/integrations/imessage-server.js");
  const token = flags.token ?? process.env.OPENAGI_IMESSAGE_NODE_TOKEN ?? null;
  if (!token) { console.error(c(RED, "a token is required — pass --token <secret> (the main uses the same as OPENAGI_IMESSAGE_NODE_TOKEN)")); return 1; }
  const port = Number(flags.port ?? process.env.OPENAGI_IMESSAGE_PORT ?? 43298);
  const host = flags.host ?? "0.0.0.0";
  const server = createImessageServer({ token });
  await new Promise((resolve) => server.listen(port, host, resolve));
  console.log(c(GREEN, `iMessage node service on http://${host}:${port}`));
  console.log(c(DIM, `On the main, set OPENAGI_IMESSAGE_NODE=http://<this-host>:${port} and OPENAGI_IMESSAGE_NODE_TOKEN=<the token>, then restart — the agent gets a search_imessages tool.`));
  console.log(c(DIM, "Requires Full Disk Access (read chat.db) for this process. Ctrl-C to stop."));
  await new Promise(() => {}); // run until killed
}

async function cmdComputerServer(flags) {
  const { createComputerServer } = await import("../src/integrations/computer-server.js");
  if (flags.token) {
    console.error(c(RED, "refusing a computer-server token on the command line — set OPENAGI_COMPUTER_NODE_TOKEN in the process environment instead"));
    return 1;
  }
  const token = process.env.OPENAGI_COMPUTER_NODE_TOKEN ?? null;
  if (!token) { console.error(c(RED, "OPENAGI_COMPUTER_NODE_TOKEN is required")); return 1; }
  const port = Number(flags.port ?? process.env.OPENAGI_COMPUTER_NODE_PORT ?? 43299);
  const host = flags.host ?? "127.0.0.1";
  const server = createComputerServer({ token });
  await new Promise((resolve) => server.listen(port, host, resolve));
  console.log(c(GREEN, `computer-use node service on http://${host}:${port}`));
  console.log(c(DIM, "Loopback is the safe default. Paired OpenAGI nodes use the authenticated outbound relay and do not need this legacy server."));
  console.log(c(DIM, "Requires a live display plus Screen Recording, Accessibility, and OPENAGI_COMPUTER_HELPER pointing to the signed helper bundled with the distributed app. Ctrl-C to stop."));
  await new Promise(() => {}); // run until killed
}

async function cmdImessageSearch(positional, flags) {
  const { searchMessages } = await import("../src/integrations/imessage-bridge.js");
  const query = positional.join(" ").trim();
  let rows;
  try {
    rows = await searchMessages(undefined, { query, handle: flags.from, days: flags.days ? Number(flags.days) : null, limit: flags.limit ? Number(flags.limit) : 30 });
  } catch (error) {
    console.error(c(RED, `✗ ${/too large|cantopen|unable to open/i.test(error.message) ? "can't read chat.db — grant Full Disk Access to this process" : error.message}`));
    return 1;
  }
  if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
  if (!rows.length) { console.log(c(DIM, "no matching messages")); return 0; }
  for (const m of rows) {
    const who = m.fromMe ? c(GREEN, "me →") : c(BOLD, `${m.handle} →`);
    const when = m.date ? c(DIM, m.date.slice(0, 16).replace("T", " ")) : "";
    console.log(`${when} ${who} ${m.text.replace(/\s+/g, " ").slice(0, 200)}`);
  }
  return 0;
}

async function cmdImessageBridge(flags) {
  const clientProvider = createRefreshingNodeClientProvider({
    remote: flags.remote,
    token: flags.token,
    dataDir: resolveDataDir(),
    allowInsecureRemote: process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY === "1"
      || String(process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY ?? "").toLowerCase() === "true",
    // Once enrollment is confirmed, remove broader credential references
    // owned by this long-running CLI process. The saved node token is resolved
    // afresh for every request and is never printed.
    onScopedCredential: () => {
      flags.token = undefined;
      delete process.env.OPENAGI_REMOTE_TOKEN;
    }
  });
  // Probe in a short-lived frame so the initial client (which may still carry
  // the one-time pairing credential) is eligible for collection immediately.
  const probe = await (async () => {
    const client = clientProvider();
    return {
      health: await client.health(),
      url: client.target.url,
      remote: client.target.remote
    };
  })();
  if (!probe.remote && !flags.remote) {
    console.log(c(DIM, "Bridging to the LOCAL daemon. For the main+nodes setup, `openagi pair <main>` first or pass --remote."));
  }
  // Verify the main is reachable before we start polling chat.db.
  if (!probe.health.ok) { console.error(c(RED, `✗ main unreachable at ${probe.url} — ${probe.health.error ?? "HTTP " + probe.health.status}`)); return 1; }

  const { IMessageBridge } = await import("../src/integrations/imessage-bridge.js");
  const allowFrom = flags.allow ? String(flags.allow).split(",").map((s) => s.trim()).filter(Boolean) : [];
  const allowChats = flags.allowChat ? String(flags.allowChat).split(",").map((s) => s.trim()).filter(Boolean) : [];
  const respondMode = flags.respond ?? (allowFrom.length || allowChats.length ? "allow" : "all");
  const captureMode = flags.capture ?? "none";
  const bridge = new IMessageBridge({
    clientProvider, allowFrom, allowChats, respondMode, captureMode, trigger: flags.trigger,
    onEvent: (e) => {
      if (e.kind === "relayed") console.log(c(GREEN, "↔ relayed one iMessage"));
      else if (e.kind === "captured") console.log(c(DIM, "· saved one iMessage to memory"));
      else if (e.detailCode) console.error(c(YELLOW, `! ${e.kind}: ${e.detailCode}`));
    }
  });
  console.log(c(GREEN, `iMessage bridge → main at ${probe.url}`));
  const respondDesc = respondMode === "all" ? "everyone" : respondMode === "allow" ? `the ${allowFrom.length + allowChats.length} allowlisted conversation(s)` : respondMode === "trigger" ? "messages containing the configured trigger" : "no one (capture-only)";
  console.log(c(DIM, `Reply to: ${respondDesc}.${captureMode !== "none" ? ` Save to memory: ${captureMode}.` : ""} Ctrl-C to stop.`));
  if (allowChats.length) console.log(c(DIM, `${allowChats.length} group chat(s) can invoke the trigger.`));
  console.log(c(DIM, "Requires: Full Disk Access (read chat.db) + Automation→Messages (send) for this process."));
  bridge.start(); // default 10s, read-only-safe
  await new Promise(() => {}); // run until killed
}

async function cmdUpdate(positional, flags) {
  const target = resolveUpdateTarget({ remote: flags.remote, token: flags.token });
  const client = new CliClient(target);
  const checkOnly = positional.includes("--check") || flags.check;
  // GET = dry check, POST = apply + restart. The daemon owns the git checkout.
  const res = checkOnly ? await client.request("GET", "/control/update") : await client.request("POST", "/control/update");
  if (flags.json) { console.log(JSON.stringify(res.json ?? { error: res.error ?? res.status }, null, 2)); return res.ok ? 0 : 1; }
  if (!res.ok) { console.error(c(RED, `✗ ${res.error ?? "HTTP " + res.status}`)); return 1; }
  const r = res.json ?? {};
  if (checkOnly) {
    if (r.ok === false) {
      console.error(c(RED, `✗ ${r.reason ?? "update check failed"}`));
      return 1;
    }
    if (r.updateAvailable) {
      const detail = r.mode === "release-archive"
        ? "release archive"
        : `${r.behind} commit${r.behind === 1 ? "" : "s"} behind on ${r.branch}`;
      console.log(c(YELLOW, `↑ update available: ${r.current} → ${r.latest} (${detail})`));
    } else {
      console.log(c(GREEN, `✓ up to date (${r.current} on ${r.branch ?? "?"})`) + (r.reason ? c(DIM, ` — ${r.reason}`) : ""));
    }
    return 0;
  }
  if (r.updated) {
    console.log(c(GREEN, `✓ updated ${r.from} → ${r.to}`) + (r.depsChanged ? c(DIM, " (deps updated)") : ""));
    if (r.restartRequired) {
      console.log(c(YELLOW, `restart required: ${target.remote ? "main" : "the daemon"} is still running the old version; stop and start OpenAGI again to use it.`));
    } else {
      console.log(c(DIM, `${target.remote ? "main" : "daemon"} is restarting with the new code…`));
    }
  } else if (r.ok === false) {
    console.error(c(RED, `✗ ${r.reason ?? "update failed"}`));
    return 1;
  } else {
    console.log(c(GREEN, `✓ ${r.reason ?? "nothing to do"}`));
  }
  return 0;
}

async function cmdTick(flags) {
  const { client } = makeClient(flags);
  const res = await client.tick();
  if (flags.json) { console.log(JSON.stringify(res.json ?? { error: res.error }, null, 2)); return res.ok ? 0 : 1; }
  console.log(res.ok ? c(GREEN, "✓ tick fired") : c(RED, `✗ ${res.error ?? "HTTP " + res.status}`));
  return res.ok ? 0 : 1;
}

// Show the model tiering plan: base model + which jobs run on cheaper tiers,
// with recommendations for what to set. Reads the same env the daemon uses.
async function cmdModels(flags) {
  if (flags.live || flags.useProxy !== undefined) {
    const { loadBootEnv } = await import("../src/boot.js");
    loadBootEnv();
    const { client, origin, worker } = workspaceClient(flags, { workerInventory: flags.useProxy === undefined });
    const { liveModels } = await import("../src/cli-client.js");
    const report = await liveModels(client, flags.useProxy, { worker });
    if (flags.json) console.log(JSON.stringify({ origin, ...report }));
    else {
      console.log(origin + " · " + report.active.provider + " · " + (report.active.model || "default"));
      for (const { provider, source, models, issue } of report.catalogs) {
        console.log(provider + " (" + source + "): " + (issue || models.join(", ") || "no advertised models"));
      }
    }
    return 0;
  }
  const { loadBootEnv } = await import("../src/boot.js");
  loadBootEnv();
  const { createModelProvider, renderModelPlan } = await import("../src/index.js");
  const provider = createModelProvider();
  if (!provider.router) {
    console.log(c(DIM, "No LLM provider configured (deterministic mode). Set OPENAI_API_KEY or ANTHROPIC_API_KEY to enable tiering."));
    return 0;
  }
  const providerName = provider.constructor.name === "AnthropicProvider" ? "anthropic" : "openai";
  if (flags.json) {
    console.log(JSON.stringify({ provider: providerName, models: provider.router.tierModels(), tasks: provider.router.describe() }, null, 2));
    return 0;
  }
  console.log(renderModelPlan(provider.router, { provider: providerName }));
  return 0;
}

function printHelp() {
  console.log(`${c(BOLD, "openagi")} — proactive local agent · CLI

${c(BOLD, "Run the main (the brain — holds all integrations):")}
  openagi install [--dry-run]  install a verified Linux bundle or Mac app
  openagi upgrade [--dry-run]  replace this user's managed installation
  openagi launch web [--open]  run the local daemon and optionally open /fleet
  openagi launch desktop       open the installed native Mac app
  openagi supervise [--open]   show or open /fleet on the local daemon
  openagi serve [--host HOST] [--port 43210]

${c(BOLD, "Use it (local, or a remote main):")}
  openagi chat [message]      send a message; interactive REPL if no message
  openagi status              health, provider, memory, task counts
  openagi sessions [query] [--limit N] [--json]
                              list Supervisor sessions, newest first
  openagi coding list [query] [--limit N] [--json]
                              list imported and native coding chats
  openagi doctor              diagnose setup/connection and print fixes
  openagi setup               print the dashboard/setup URL + token
  openagi provider            which model is active; is Claude Code / Codex
                              found where the daemon can use it
  openagi provider use claude-cli|codex-cli [--replace]
                              run one real test prompt, then select it
  openagi update [--check]    fast-forward + restart (or just check); set
                              OPENAGI_AUTO_UPDATE=1 for a daily auto-update;
                              defaults to this device even when it is paired
  openagi migrate <openclaw|hermes> [--from D] [--dry-run]
                              import another agent's persona, memory + telegram
  openagi coding import [--sources codex,claude] [--apply]
                              preview local history; apply copies it to OpenAGI
  openagi purge-outcomes [--dry-run]
                              drop poisoned Jun 7-16 old-format outcome rows
                              from the snapshot (backs up first)
  openagi tick                fire a scheduler tick
  openagi models              show the model tiering plan + savings tips
  openagi models --live       list the serving hub's current models
  openagi models --use-proxy ID  set and verify an advertised pool model

${c(BOLD, "Turn this device into a node of a remote main:")}
  OPENAGI_REMOTE_TOKEN=… openagi pair <https-main-url>
                                         enroll once, then retain only a
                                         revocable node-scoped credential
  OPENAGI_REMOTE_TOKEN=… openagi pair --worker-only <https-main-url>
                                         same, but never hold owner access on
                                         the main: the node only runs work the
                                         main sends it (coding/fleet hosts)
  openagi pair-phone --platform ios|android   pair a phone as a mobile node
  openagi reconnect [--wait SECONDS]     request owner approval to reconnect this node
  openagi unpair [--force]               revoke its scoped credential, then forget it
  openagi imessage-bridge [opts]         (macOS) relay incoming iMessages to the
                                         main and text its replies back. Opts:
                                         --respond all|allow|trigger|none
                                         --allow h1,h2   (sender allowlist)
                                         --allow-chat c1,c2  (group chats where
                                                          anyone can invoke)
                                         --trigger word  (reply only on a word)
                                         --capture none|allow|all  (→ memory)
  openagi imessage-search <query>        (macOS) search iMessage history
                                         [--from h] [--days N] [--limit N]
  openagi imessage-server --token T      (macOS) serve iMessage search to a
                                         remote main (gives it search_imessages)
  openagi computer-server                (macOS) legacy explicit endpoint;
                                         reads OPENAGI_COMPUTER_NODE_TOKEN and
                                         binds to loopback unless --host is set

${c(BOLD, "Global flags:")} --remote <url>  --token <token>  --json

${c(DIM, "Target precedence: --remote > OPENAGI_REMOTE env > saved pairing > local daemon.")}
${c(DIM, "Update exception: `openagi update` targets this device; pass --remote explicitly to update another main.")}`);
}

async function cmdSessions(positional, flags, coding = false) {
  if (positional.some(arg => arg.startsWith("-")) ||
      Object.keys(flags).some(k => !["limit", "port", "json", "remote", "token"].includes(k))) {
    throw new Error("Use sessions [query] [--limit N] [--json].");
  }
  const limit = Object.hasOwn(flags, "limit") ? Number(flags.limit) : flags.json ? Infinity : 40;
  if (Object.hasOwn(flags, "limit") && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error("Expected a positive --limit.");
  const query = positional.join(" ").trim();
  if (query.length > 200) throw new Error("Use up to 200 characters to filter sessions.");
  const { client, source, origin } = workspaceClient(flags, { workerInventory: !coding });
  const { listSessions } = await import("../src/cli-sessions.js");
  const result = await listSessions(client, { coding, query, limit });
  if (flags.json) console.log(JSON.stringify({ origin, source, ...result }));
  else {
    console.log(`${result.sessions.length} of ${result.total}${result.capped ? "+" : ""} ${coding ? "coding chats" : "fleet sessions"} · ${source} · ${origin}`);
    for (const row of result.sessions) {
      console.log([row.key, row.status, row.provider, row.repo, row.title].filter(Boolean).join("  "));
    }
    if (result.total > result.sessions.length) console.log("Use --limit N or --json for more results.");
    if (result.capped) console.log("The coding endpoint returned its 1,000 chat limit. Use Supervisor sessions for the wider inventory.");
    if (!result.total) console.log(query ? "No matching sessions." : "This source returned no sessions. Check the daemon and pairing above.");
  }
  return 0;
}

async function cmdCoding(positional, flags) {
  const sub = positional[0];
  if (sub === "list" || sub === "sessions") return cmdSessions(positional.slice(1), flags, true);
  if (sub === "import") {
    if (positional.length !== 1 || (flags.apply && flags.dryRun) ||
        Object.keys(flags).some(key => !["port", "json", "sources", "dryRun", "apply"].includes(key))) {
      throw new Error("Usage: openagi coding import [--sources SOURCE,SOURCE] [--dry-run | --apply]");
    }
    const sources = flags.sources === undefined ? importSources : flags.sources.split(",").map(source => source.trim().toLowerCase());
    if (sources.some(source => !importSources.includes(source))) {
      throw new Error(`Select sources from: ${importSources.join(", ")}.`);
    }
    process.env.PORT = lifecyclePort(flags);
    const target = resolveUpdateTarget();
    const client = new CliClient(target, { timeoutMs: flags.apply ? 300_000 : 60_000 });
    const result = await client.request("POST", "/coding/api/import/" + (flags.apply ? "run" : "preview"),
      { sources: [...new Set(sources)], hostNodeId: "local" });
    const report = flags.apply ? result.json?.job : result.json?.preview;
    if (!result.ok || !report?.counts || (flags.apply && report.status !== "completed")) {
      console.error(result.status === 401 ? "The local daemon requires its dashboard login; check OPENAGI_DATA_DIR."
        : result.status === 0 ? "Could not reach the local daemon or the import timed out. Check the dashboard before retrying."
          : `The local coding import did not complete (HTTP ${result.status}).`);
      return 1;
    }
    // Avoid printing source paths, titles, IDs, or transcript snippets.
    const keys = ["newChats", "updatedChats", "dedupedAliases", "historyOnly", "eventsAppended"];
    const counts = Object.fromEntries(keys.filter(key => Number.isSafeInteger(report.counts[key]))
      .map(key => [key, report.counts[key]]));
    if (flags.json) console.log(JSON.stringify({ mode: flags.apply ? "import" : "preview", counts }));
    else {
      console.log(`${flags.apply ? "Imported" : "Preview"}: ${counts.newChats ?? 0} new and ${counts.updatedChats ?? 0} existing chat(s).`);
      if (!flags.apply) console.log("To import the same selection, repeat with --apply.");
    }
    return 0;
  }
  if (sub === "export") {
    const outDir = positional[1] || flags.out || flags.dir;
    if (!outDir) {
      console.error(c(RED, "usage: openagi coding export <outDir> [--no-archived]"));
      return 1;
    }
    const { loadBootEnv } = await import("../src/boot.js");
    const dataDir = loadBootEnv();
    const { CodingStore } = await import("../src/coding/store.js");
    const { exportCodingBundle } = await import("../src/coding/export.js");
    const store = new CodingStore({ dataDir });
    try {
      const res = exportCodingBundle({
        store,
        outDir,
        includeArchived: !flags["no-archived"],
        redact: true
      });
      console.log(c(GREEN, `Exported ${res.manifest.counts.chats} coding chat(s) to ${res.outDir}`));
      return 0;
    } finally {
      await store.close();
    }
  }
  console.error(c(RED, "usage: openagi coding export <outDir> | openagi coding import [--sources SOURCE,SOURCE] [--apply]"));
  return 1;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "install" || cmd === "upgrade") {
    try { return cmdInstall(cmd, rest); }
    catch (error) { console.error(c(RED, `error: ${error.message}`)); return 1; }
  }
  const { flags, positional } = parseArgs(rest);
  if (!cmd || flags.help || cmd === "help") { printHelp(); return cmd ? 0 : 1; }
  try {
    switch (cmd) {
      case "serve": return await cmdServe(flags);
      case "launch": return await cmdLaunch(positional, flags);
      case "supervise": return cmdSupervise(positional, flags);
      case "chat": return await cmdChat(positional, flags);
      case "status": return await cmdStatus(flags);
      case "sessions": return await cmdSessions(positional[0] === "list" ? positional.slice(1) : positional, flags);
      case "doctor": return await cmdDoctor(flags);
      case "setup": return await cmdSetup(flags);
      case "provider": return await cmdProvider(positional, flags);
      case "pair": return await cmdPair(positional, flags);
      case "pair-phone": return await cmdPairPhone(flags);
      case "reconnect": return await cmdReconnect(flags);
      case "unpair": return await cmdUnpair(flags);
      case "update": return await cmdUpdate(positional, flags);
      case "migrate": return await cmdMigrate(positional, flags);
      case "purge-outcomes": return await cmdPurgeOutcomes(flags);
      case "imessage-bridge": return await cmdImessageBridge(flags);
      case "imessage-search": return await cmdImessageSearch(positional, flags);
      case "imessage-server": return await cmdImessageServer(flags);
      case "computer-server": return await cmdComputerServer(flags);
      case "tick": return await cmdTick(flags);
      case "models": return await cmdModels(flags);
      case "coding": return await cmdCoding(positional, flags);
      default:
        console.error(c(RED, `unknown command: ${cmd}`));
        printHelp();
        return 1;
    }
  } catch (error) {
    console.error(c(RED, `error: ${error.message}`));
    return 1;
  }
}

main().then((code) => {
  // process.exit() truncates large piped inventories before stdout drains.
  if (typeof code === "number" && process.argv[2] !== "serve") process.exitCode = code;
});
