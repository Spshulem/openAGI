import fs from "node:fs";
import path from "node:path";
import { createDurableRuntime, createHostedInterface } from "./index.js";
import { checkBindSafety } from "./auth.js";
import { hardenDataDir, loadEnvFile } from "./file-utils.js";
import { installDaemonLogRotation } from "./daemon-log.js";
import { logOperationalEvent } from "./operational-log.js";
import { resolveDataDir, _resetDataDirCache } from "./data-dir.js";
import { installMobileSpawnGuard, isMobileProfile } from "./mobile-profile.js";
import { advertiseServer, phoneDiscoveryOrigin } from "./server-discovery.js";
import { hostname } from "node:os";
import { readNodeConfig } from "./cli-client.js";

// Read a single var from an env file WITHOUT importing the rest of its keys.
function peekEnvVar(file, key) {
  try {
    for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const i = line.indexOf("=");
      if (i <= 0 || line.slice(0, i).trim() !== key) continue;
      let v = line.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  } catch { /* no file */ }
  return null;
}

// Resolve the data dir and load env files in the correct precedence, exactly
// as the hosted-server example does. Shared so the CLI (`openagi serve`), the
// example, and any other entry point boot identically.
//
// A cwd .env may set OPENAGI_DATA_DIR, which must be known BEFORE the data dir
// is resolved (resolveDataDir memoizes). We must NOT bulk-load the cwd .env
// first: its blank sample entries (OPENAI_API_KEY=, …) would shadow the real
// values in the canonical <dataDir>/.env, since loadEnvFile is first-wins. So:
// peek only OPENAGI_DATA_DIR, resolve, load the canonical file (authoritative),
// then let the cwd .env fill any remaining gaps.
export function loadBootEnv() {
  const cwdDataDir = peekEnvVar(".env", "OPENAGI_DATA_DIR");
  if (cwdDataDir && !process.env.OPENAGI_DATA_DIR) process.env.OPENAGI_DATA_DIR = cwdDataDir;
  _resetDataDirCache();
  const dataDir = resolveDataDir();
  const shadowed = new Set();
  const files = new Set([path.resolve(dataDir, ".env"), path.resolve(".env")]);
  for (const file of files) loadEnvFile(file, { onShadowed: (key) => shadowed.add(key) });
  installDaemonLogRotation(dataDir);
  logOperationalEvent("daemon-boot");
  for (const envKey of shadowed) {
    logOperationalEvent("env-override-ignored", { envKey, reason: "parent-or-earlier-env" }, "warn");
  }
  return dataDir;
}

// A misconfigured, unreachable, or reauth-needed MCP server rejects
// asynchronously during connect — a 401 (expired/invalid token), an OAuth
// callback timeout, a DNS failure. Those are recoverable: the server just needs
// to be reconnected or re-authed, and it already records its own lastError +
// surfaces "needs auth" via status/SSE. But Node 15+ TERMINATES the process on
// any unhandled rejection, so without a top-level guard one stray MCP error
// takes down the whole agent — and the supervisor restarts it straight into the
// same failure (a crash loop). Log and keep running instead. Installed once,
// before the runtime/MCP connects, so it covers every daemon launch (the CLI,
// this example, systemd, the Mac DaemonController) identically.
let crashGuardsInstalled = false;

// Node explicitly warns that normal operation after an uncaught synchronous
// exception is unsafe: application state may already be corrupted. Keeping the
// event loop alive can be worse than a crash — a repeating callback can throw
// forever while the process still owns its port, making liveness checks hang
// and preventing launchd/systemd from replacing it. Keep this handler small,
// synchronous, and independently testable. In production it writes one bounded
// line without asking V8 to format a potentially huge/recursive stack, then
// exits non-zero so the existing supervisor can recover the daemon.
export function createFatalUncaughtExceptionHandler({ write, exit } = {}) {
  const writeLine = write ?? ((line) => {
    try { fs.writeSync(2, line); } catch { /* stderr may already be unavailable */ }
  });
  const exitNow = exit ?? ((code) => process.exit(code));
  let exiting = false;

  return (error) => {
    if (exiting) return exitNow(1);
    exiting = true;

    let name = "Error";
    let message = "unknown synchronous failure";
    try {
      if (typeof error?.name === "string" && error.name.trim()) name = error.name.trim().slice(0, 80);
      if (typeof error?.message === "string" && error.message.trim()) message = error.message.trim();
      else if (error != null) message = String(error);
    } catch { /* hostile Error accessors must not trap the fatal handler */ }
    name = name.replace(/[\r\n\t]+/g, " ");
    message = message.replace(/[\r\n\t]+/g, " ").slice(0, 1_000);

    try {
      writeLine(`[openagi] fatal uncaught exception (exiting for recovery): ${name}: ${message}\n`);
    } finally {
      exitNow(1);
    }
  };
}

export function installCrashGuards() {
  if (crashGuardsInstalled) return;
  crashGuardsInstalled = true;
  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error(`[openagi] unhandled rejection ${livenessNote()}: ${err.stack || err.message}`);
  });
  if (isMobileProfile()) {
    // Inside iOS/Android NodeMobile, calling process.exit(1) silently kills
    // the entire native app process with no crash report. Log boundedly instead.
    process.on("uncaughtException", createFatalUncaughtExceptionHandler({
      write: (line) => {
        try { fs.writeSync(2, line.replace("exiting for recovery", "host kept alive")); } catch { /* ignore */ }
      },
      exit: () => {}
    }));
    return;
  }
  // Unlike a recoverable integration rejection, an uncaught synchronous
  // exception is fatal. Exit once and let launchd/systemd replace the process;
  // retaining a possibly corrupted event loop can leave a port-owning zombie.
  process.on("uncaughtException", createFatalUncaughtExceptionHandler());
}

// ─── Startup failures must be non-zero ────────────────────────────────────
//
// "Kept alive" is only true once there is something alive to keep. Before the
// interface is listening these guards were a trap: a corrupt snapshot threw out
// of the runtime constructor, the guard logged it, nothing was left on the event
// loop, and the process exited 0. launchd's KeepAlive{SuccessfulExit=false}
// reads exit 0 as "it meant to stop" and never restarts — a silently, and
// permanently, dead assistant. `openagi serve` reached the same place by a
// different road: main() catches, returns 1, and then skips process.exit for
// the serve command.
//
// So instead of trying to intercept every route out, we assert the invariant at
// the only place they all converge: if the process is exiting and the server
// never came up, the exit code is wrong and we correct it. The supervisor then
// restarts, which is the right answer for a transient fault and a visible,
// throttled crash-loop for a permanent one — either beats dying quietly.
let bootPhase = "idle"; // idle → starting → running
let startupExitGuardInstalled = false;

function livenessNote() {
  return bootPhase === "starting" ? "(during startup — fatal)" : "(kept alive)";
}

function armStartupExitGuard() {
  bootPhase = "starting";
  if (isMobileProfile()) return;
  if (startupExitGuardInstalled) return;
  startupExitGuardInstalled = true;
  process.on("exit", (code) => {
    if (bootPhase === "running" || code !== 0) return;
    console.error(
      "[openagi] FATAL: the server never finished starting — exiting 1 so launchd/systemd " +
      "restarts it. (Exit 0 here would be read as a clean, intentional stop and the daemon " +
      "would stay dead until the next login.)"
    );
    process.exitCode = 1;
  });
}

// ─── A dev server dies with whoever started it ────────────────────────────
//
// An agent or terminal that ran the server and then went away left it
// reparented to init, running the fleet scan for days. launchd and systemd
// start it under pid 1 already, so only a parent that changes is a death.
// The Mac app wants the same: its daemon must not outlive it.
// OPENAGI_SURVIVE_PARENT=1 keeps a deliberately backgrounded server.
// Pass the parent read before startup: one that exits mid-boot would
// otherwise look like pid 1 and switch the watch off.
export function watchParent(onOrphan, { intervalMs = 15_000, getPpid = () => process.ppid, parent = getPpid(), env = process.env } = {}) {
  if (env.OPENAGI_SURVIVE_PARENT === "1" || parent <= 1) return () => {};
  const timer = setInterval(() => {
    if (getPpid() === parent) return;
    clearInterval(timer);
    onOrphan();
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Boot env + start the hosted interface. Returns the listen address.
// host/port fall back to HOST/PORT env then sane defaults; callers (the CLI)
// can override.
//
// Binding to a non-loopback address is safe ONLY when OPENAGI_AUTH_TOKEN is
// set. It is not otherwise: checkAuth() treats an unset token as "auth
// disabled" and serves everything. The Docker image sets HOST=0.0.0.0 and the
// Linux installer used to set no token, which is precisely that hole — so this
// is enforced here, fatally, rather than warned about.
export async function startServer({ host, port } = {}) {
  const parent = process.ppid;
  installCrashGuards();
  armStartupExitGuard();
  const dataDir = loadBootEnv();
  // Screen OCR, message-derived content, transcripts, memory and scheduled
  // prompts all live here, and every install created before this shipped has
  // 0755 directories and 0644 SQLite databases on disk. Tighten in place on
  // each boot — best-effort, mode bits only, idempotent. See hardenDataDir().
  hardenDataDir(dataDir);
  const resolvedHost = host ?? process.env.HOST ?? "127.0.0.1";
  const resolvedPort = Number.parseInt(String(port ?? process.env.PORT ?? "43210"), 10);

  // FAIL CLOSED. process.exit rather than throw, deliberately. A throw here
  // takes a long way round: installCrashGuards() swallows it as an unhandled
  // rejection, `openagi serve` catches it and then skips process.exit for the
  // serve command, and it is only the startup exit guard above that finally
  // corrects the code — printing a "restarts it" message that is wrong for
  // this fault, since restarting a misconfigured bind just repeats it. This is
  // a configuration refusal, not a crash: say so once and stop.
  const safety = checkBindSafety({ host: resolvedHost, token: process.env.OPENAGI_AUTH_TOKEN });
  if (!safety.ok) {
    console.error(safety.message);
    process.exit(1);
  }

  // Phone daemon: refuse every child_process launch with a clear error.
  if (isMobileProfile()) installMobileSpawnGuard();
  const runtime = createDurableRuntime({ dataDir, seedSupervisorSkills: true });
  const app = createHostedInterface(runtime, { host: resolvedHost, port: resolvedPort });
  const address = await app.listen();
  const lanOrigin = !["127.0.0.1", "localhost", "::1"].includes(resolvedHost)
    ? `http://${hostname().replace(/\.local$/, "")}.local:${address.port}` : null;
  const stopDiscovery = !isMobileProfile() && process.env.OPENAGI_DISCOVERY !== "0"
    ? advertiseServer({ url: await phoneDiscoveryOrigin(readNodeConfig(dataDir)?.remote ?? process.env.OPENAGI_PUBLIC_URL ?? lanOrigin) })
    : () => {};
  logOperationalEvent("daemon-ready");
  let shuttingDown = false;
  const originalClose = app.close.bind(app);
  const onSignal = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopDiscovery();
    logOperationalEvent("daemon-stopping", { reason: signal });
    const force = setTimeout(() => process.exit(1), 5_000);
    originalClose()
      .then(() => { clearTimeout(force); process.exit(0); })
      .catch(() => { clearTimeout(force); process.exit(1); });
  };
  const onTerm = () => onSignal("SIGTERM");
  const onInt = () => onSignal("SIGINT");
  if (!isMobileProfile()) {
    process.once("SIGTERM", onTerm);
    process.once("SIGINT", onInt);
  }
  const stopParentWatch = isMobileProfile() ? () => {} : watchParent(() => onSignal("parent-exit"), { parent });
  app.close = async () => {
    stopDiscovery();
    stopParentWatch();
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInt);
    return await originalClose();
  };
  bootPhase = "running"; // boot survived; from here on an exit 0 is a real one
  return { app, runtime, address, dataDir, host: resolvedHost, port: resolvedPort };
}
