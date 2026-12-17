import fs from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { isIP } from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolveDataDir } from "./data-dir.js";
import { pinnedRemoteOrigin } from "./node-control.js";
import { writeJsonAtomic } from "./file-utils.js";
import { inferProviderFamilyFromModel, isPrivateProxyUrl } from "./fleet/proxy-health.js";

// Client used by the `openagi` CLI to talk to a daemon — either the LOCAL one
// (default) or a REMOTE "main" hub that holds all the integrations. A device
// running only the CLI in remote
// mode is a "node": it sends messages/observations to the main and renders
// replies, without configuring any integrations of its own.
//
// Target resolution precedence (first wins):
//   1. explicit { remote, token } (CLI --remote / --token flags)
//   2. env OPENAGI_REMOTE / OPENAGI_REMOTE_TOKEN
//   3. <dataDir>/node.json  { "remote": "...", "token": "..." }  (saved pairing)
//   4. local default: http://127.0.0.1:<PORT|43210> with OPENAGI_AUTH_TOKEN

const DEFAULT_LOCAL_PORT = () => Number.parseInt(process.env.PORT ?? "43210", 10);

export function nodeConfigPath(dataDir = resolveDataDir()) {
  return path.join(dataDir, "node.json");
}

export function readNodeConfig(dataDir = resolveDataDir()) {
  try {
    return JSON.parse(fs.readFileSync(nodeConfigPath(dataDir), "utf8"));
  } catch {
    return null;
  }
}

// workerOnly: this pairing never holds owner authority on the main (see
// docs/MAIN-AND-NODES.md). It belongs to one main, is kept across rewrites
// for that main, and is written only when set, so other pairings keep their
// exact shape. workerOnlyEnforced records whether that main confirmed it.
export function writeNodeConfig({ remote, token, nodeToken = undefined, nodeEnrollmentConfirmed = undefined,
  ownerProxyToken = undefined, workerOnly = undefined, workerOnlyEnforced = undefined }, dataDir = resolveDataDir()) {
  const file = nodeConfigPath(dataDir);
  const existing = readNodeConfig(dataDir);
  const sameRemote = sameNormalizedRemote(existing?.remote, remote);
  const nextNodeToken = nodeToken === undefined
    ? (sameRemote ? (existing?.nodeToken ?? null) : null)
    : nodeToken;
  const nextEnrollmentConfirmed = nodeEnrollmentConfirmed === undefined
    ? (sameRemote ? (existing?.nodeEnrollmentConfirmed ?? null) : null)
    : Boolean(nodeEnrollmentConfirmed);
  const nextWorkerOnly = workerOnly === undefined
    ? (sameRemote && existing?.workerOnly === true)
    : workerOnly === true;
  const nextEnforced = workerOnlyEnforced === undefined
    ? (sameRemote && typeof existing?.workerOnlyEnforced === "boolean" ? existing.workerOnlyEnforced : null)
    : Boolean(workerOnlyEnforced);
  writeJsonAtomic(file, {
    remote,
    // A confirmed node must never retain the main-wide enrollment credential,
    // including when `pair` is run again against the same main.
    token: nextEnrollmentConfirmed === true ? null : (token ?? null),
    nodeToken: nextNodeToken,
    // A worker-only pairing stores no owner-proxy credential, whatever a
    // caller passes.
    ownerProxyToken: nextWorkerOnly
      ? null
      : (ownerProxyToken === undefined ? (sameRemote ? existing?.ownerProxyToken ?? null : null) : ownerProxyToken),
    nodeEnrollmentConfirmed: nextEnrollmentConfirmed,
    ...(nextWorkerOnly ? { workerOnly: true, workerOnlyEnforced: nextEnforced } : {})
  }, 0o600);
  return file;
}

export const WORKER_ONLY_OWNER_ACCESS_MESSAGE = "This device is paired worker-only, so it never holds owner access on the main. "
  + "To give it owner access, run `openagi unpair`, then pair it again without --worker-only.";

// Upgrade owner workspace access without taking an existing operational
// enrollment offline. Main must accept before the saved grant is changed.
export async function authorizeWorkerProxy({ dataDir, remote, token, allowInsecureRemote = false, fetchImpl } = {}) {
  const existing = readNodeConfig(dataDir);
  const nodeId = readStoredNodeId(dataDir);
  if (existing?.workerOnly === true) return { ok: false, status: 0, code: "worker-only-node" };
  if (!existing?.nodeEnrollmentConfirmed || !existing.nodeToken || !nodeId || !sameNormalizedRemote(existing.remote, remote)) {
    return { ok: false, status: 0 };
  }
  const ownerProxyToken = randomBytes(32).toString("base64url");
  const client = new CliClient({ url: pinnedRemoteOrigin(remote, { allowInsecureRemote }), token }, { fetchImpl, timeoutMs: 15_000 });
  const result = await client.request("POST", "/nodes/enroll", { nodeId, nodeToken: existing.nodeToken, ownerProxyToken });
  if (!result.ok) return { ok: false, status: result.status };
  writeNodeConfig({ remote, token: null, nodeToken: existing.nodeToken, ownerProxyToken, nodeEnrollmentConfirmed: true }, dataDir);
  return { ok: true, status: result.status };
}

// Request a fresh owner-proxy grant without ever sending the main owner token
// from this node. The node proves its identity with its existing operational
// credential; an enrolled owner phone must approve the short-lived request.
// The raw proxy credential is persisted only after it is returned to this
// exact node, then the request is acknowledged so it cannot be replayed.
export async function reconnectWorker({
  dataDir = resolveDataDir(),
  allowInsecureRemote = false,
  fetchImpl = globalThis.fetch,
  pollMs = 2_000,
  waitMs = 5 * 60_000,
  restart = true
} = {}) {
  const existing = readNodeConfig(dataDir);
  const nodeId = readStoredNodeId(dataDir);
  if (existing?.workerOnly === true) {
    return { ok: false, code: "worker-only-node", message: WORKER_ONLY_OWNER_ACCESS_MESSAGE };
  }
  if (!existing?.remote || existing.nodeEnrollmentConfirmed !== true || !existing.nodeToken || !nodeId) {
    return { ok: false, code: "not-paired", message: "This device has no confirmed node pairing. Re-pair it once with the main owner to establish a scoped node credential." };
  }
  let url;
  try { url = pinnedRemoteOrigin(normalizeBase(existing.remote), { allowInsecureRemote }); }
  catch (error) { return { ok: false, code: "invalid-main", message: error.message }; }
  const client = new CliClient({ url, token: existing.nodeToken, nodeId }, { fetchImpl, timeoutMs: 15_000 });
  const created = await client.request("POST", "/nodes/reconnect/request", {});
  if (!created.ok) {
    return { ok: false, code: created.status === 0 ? "main_offline" : (created.json?.error ?? `http-${created.status}`), status: created.status, message: created.status === 0 ? "The main is unreachable; no reconnect request was created." : (created.json?.message ?? created.json?.error ?? `Main rejected the reconnect request (${created.status}).`) };
  }
  const request = created.json ?? {};
  const requestId = request.requestId;
  if (typeof requestId !== "string") return { ok: false, code: "invalid-response", message: "The main returned no reconnect request id." };
  const deadline = Math.min(Date.now() + Math.max(1_000, Number(waitMs) || 5 * 60_000), Date.parse(request.expiresAt) || Date.now() + 5 * 60_000);
  let last = request;
  while (Date.now() < deadline) {
    if (last.status === "approved" && typeof last.ownerProxyToken === "string") break;
    if (["denied", "expired", "consumed"].includes(last.status)) {
      return { ok: false, code: `request_${last.status}`, requestId, request: last, message: last.status === "denied" ? "The owner phone denied this reconnect request." : `The reconnect request is ${last.status}.` };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(250, Number(pollMs) || 2_000)));
    const status = await client.request("GET", `/nodes/reconnect/requests/${encodeURIComponent(requestId)}`);
    if (!status.ok) {
      if (status.status === 404 || status.status === 410) return { ok: false, code: "request_expired", requestId, message: "The reconnect request expired or is no longer available." };
      if (status.status === 0) return { ok: false, code: "main_offline", requestId, message: "The main became unreachable while waiting for owner approval." };
      return { ok: false, code: status.json?.error ?? `http-${status.status}`, requestId, message: status.json?.message ?? `Could not read reconnect status (${status.status}).` };
    }
    last = status.json ?? {};
  }
  if (last.status !== "approved" || typeof last.ownerProxyToken !== "string") {
    return { ok: false, code: "approval_pending", requestId, request: last, message: "Approval is still pending. Re-run `openagi reconnect` before the request expires to resume it." };
  }
  const ownerProxyToken = last.ownerProxyToken;
  writeNodeConfig({ remote: existing.remote, token: null, nodeToken: existing.nodeToken, ownerProxyToken, nodeEnrollmentConfirmed: true }, dataDir);
  const acknowledged = await client.request("POST", `/nodes/reconnect/requests/${encodeURIComponent(requestId)}/ack`, {});
  const local = restart ? await restartLocalDaemon({ dataDir, fetchImpl }) : null;
  return {
    ok: true,
    requestId,
    request: { ...last, ownerProxyToken: undefined },
    acknowledged: acknowledged.ok,
    local,
    message: acknowledged.ok ? "Owner authorization received and saved as a scoped node credential." : "Owner authorization received and saved; acknowledgement will be retried on the next reconnect."
  };
}

export function clearNodeConfig(dataDir = resolveDataDir()) {
  try { fs.rmSync(nodeConfigPath(dataDir)); return true; } catch { return false; }
}

// Normalize a host/url into a base URL. Accepts "node.example.test",
// "node.example.test:43210", "http://x", "https://x" — defaults to http and the
// daemon port when missing.
export function normalizeBase(target) {
  let t = String(target).trim();
  if (!/^https?:\/\//.test(t)) t = `http://${t}`;
  const u = new URL(t);
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    throw new Error("target must be an origin without credentials, path, query, or fragment");
  }
  if (!u.port && u.protocol === "http:") u.port = String(DEFAULT_LOCAL_PORT());
  return u.origin;
}

function sameNormalizedRemote(left, right) {
  if (!left || !right) return false;
  try { return normalizeBase(left) === normalizeBase(right); } catch { return false; }
}

export async function revokeAndClearNodeConfig({
  dataDir = resolveDataDir(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 5_000,
  force = false,
  allowInsecureRemote = false,
  restartLocal = false
} = {}) {
  const pairing = readNodeConfig(dataDir);
  if (!pairing?.remote) return { removed: false, revoked: false, reason: "not-paired" };

  let revoked = false;
  let forced = false;
  let revokeReason = null;
  if (pairing.nodeToken) {
    const nodeId = readStoredNodeId(dataDir);
    if (!nodeId) {
      if (!force) return { removed: false, revoked: false, reason: "node-identity-unavailable" };
      forced = true;
      revokeReason = "node-identity-unavailable";
    } else {
      let target;
      try {
        // Unpairing is a property of the saved enrollment. Environment and
        // one-shot CLI target overrides must never redirect its revocation.
        target = {
          url: pinnedRemoteOrigin(normalizeBase(pairing.remote), { allowInsecureRemote }),
          token: pairing.nodeToken,
          nodeId,
          source: "node.json",
          remote: true
        };
      } catch {
        if (!force) return { removed: false, revoked: false, reason: "saved-main-invalid" };
        forced = true;
        revokeReason = "saved-main-invalid";
      }
      if (target) {
        const client = new CliClient(target, { fetchImpl, timeoutMs });
        const response = await client.request("POST", "/nodes/revoke", { nodeId });
        if (!response.ok) {
          revokeReason = response.status === 0 ? "main-unreachable" : `revoke-http-${response.status}`;
          if (!force) return { removed: false, revoked: false, reason: revokeReason };
          forced = true;
        } else {
          revoked = true;
        }
      }
    }
  }

  let local = null;
  if (restartLocal) {
    local = await restartLocalDaemon({ dataDir, fetchImpl, timeoutMs });
    // If remote revocation did not succeed, keep the saved pairing whenever a
    // running daemon could not be restarted. Otherwise --force would appear to
    // unpair while the old in-memory credential continued polling the main.
    if (!local.applied && !revoked) {
      return {
        removed: false,
        revoked: false,
        forced,
        local,
        reason: "local-daemon-restart-required"
      };
    }
  }

  const removed = clearNodeConfig(dataDir);
  return {
    removed,
    revoked,
    forced,
    local,
    reason: !removed
      ? "local-config-remove-failed"
      : (local && !local.applied
          ? "local-daemon-restart-required"
          : (revoked ? "revoked" : (forced ? "forced-local-forget" : "not-enrolled"))),
    revokeReason
  };
}

export function resolveTarget({ remote, token, dataDir = resolveDataDir() } = {}) {
  // 1. explicit flag
  if (remote) {
    return { url: normalizeBase(remote), token: token ?? process.env.OPENAGI_REMOTE_TOKEN ?? null, source: "flag", remote: true };
  }
  // 2. env
  if (process.env.OPENAGI_REMOTE) {
    return { url: normalizeBase(process.env.OPENAGI_REMOTE), token: token ?? process.env.OPENAGI_REMOTE_TOKEN ?? null, source: "env", remote: true };
  }
  // 3. saved node pairing
  const cfg = readNodeConfig(dataDir);
  if (cfg?.remote) {
    const nodeId = readStoredNodeId(dataDir);
    // A scoped token is generated and persisted before enrollment so a lost
    // enrollment response can be retried. It is not valid authority until the
    // main confirms enrollment, so one-shot clients must keep using the
    // pairing credential during that short pending window.
    const scopedToken = cfg.nodeEnrollmentConfirmed === true ? cfg.nodeToken : null;
    // A worker-only pairing secret exists only for the daemon's enrollment
    // handshake; one-shot commands never borrow it.
    const workerOnly = cfg.workerOnly === true;
    return {
      url: normalizeBase(cfg.remote),
      token: token ?? scopedToken ?? (workerOnly ? null : cfg.token) ?? null,
      nodeId: token ? null : (scopedToken ? nodeId : null),
      source: "node.json",
      remote: true,
      ...(workerOnly ? { workerOnly: true, workerOnlyEnforced: cfg.workerOnlyEnforced ?? null } : {})
    };
  }
  // 4. local default. The token is usually only in <dataDir>/.env (the wizard
  // wrote it there, not into the CLI's environment) — peek it so `openagi
  // status/chat/doctor` work locally right after setup without exporting it.
  return resolveLocalTarget({ token, dataDir });
}

// Updating is intentionally different from normal CLI target resolution.
// A paired node still owns its local OpenAGI installation, so an unqualified
// `openagi update` must update that local daemon instead of forwarding a
// privileged control request to the paired main. Remote updates require an
// explicit --remote origin; OPENAGI_REMOTE and node.json never opt a machine
// into remotely updating another install.
export function resolveUpdateTarget({ remote, token, dataDir = resolveDataDir() } = {}) {
  if (remote) return resolveTarget({ remote, token, dataDir });
  return resolveLocalTarget({ token, dataDir });
}

// Pairing state is loaded once when a daemon starts. Apply a saved change by
// asking the local authenticated daemon to follow its normal supervised
// restart path. A connection failure means there is no reachable local daemon,
// so the new state will be loaded on its next start; a timeout or HTTP error is
// ambiguous and must be reported instead of claiming the state is active.
export async function restartLocalDaemon({
  dataDir = resolveDataDir(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 5_000
} = {}) {
  const target = resolveUpdateTarget({ dataDir });
  const client = new CliClient(target, { fetchImpl, timeoutMs });
  const response = await client.request("POST", "/control/restart");
  if (response.ok && response.status === 202) {
    return { applied: true, restarted: true, running: true, reason: "restarting" };
  }
  if (response.status === 0 && response.error !== "timeout") {
    return { applied: true, restarted: false, running: false, reason: "not-running" };
  }
  return {
    applied: false,
    restarted: false,
    running: response.status === 0 ? null : true,
    restartRequired: true,
    reason: response.status === 0 ? "restart-timeout" : `restart-http-${response.status}`
  };
}

// DaemonController sets HOST and PORT before boot, overriding stale state
// left by a previous remote install. Source-only Macs still use their .env.
export function usesMacAppListener(dataDir, { platform = process.platform, binary = process.execPath,
  home = homedir(), exists = fs.existsSync } = {}) {
  if (platform !== "darwin") return false;
  if (binary.endsWith(".app/Contents/Resources/node/bin/node")) return true;
  return path.resolve(dataDir) === path.join(home, ".openagi")
    && ["/Applications", path.join(home, "Applications")].some(root =>
      exists(path.join(root, "OpenAGI.app/Contents/Resources/node/bin/node")));
}

// A daemon may listen exclusively on this machine's Tailscale interface.
// Never send the local owner token to a DNS name or another computer.
function resolveLocalTarget({ token, dataDir }) {
  const configured = readLocalSettings(dataDir);
  const app = usesMacAppListener(dataDir);
  const host = app ? "127.0.0.1" : process.env.HOST || configured.HOST || "127.0.0.1";
  const port = process.env.PORT ?? (app ? "43210" : configured.PORT ?? "43210");
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Invalid local daemon port.");
  const local = ["localhost", "0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host;
  if (local !== "127.0.0.1" && local !== "::1" && (!isIP(local)
      || !Object.values(networkInterfaces()).flat().some(row => row?.address === local))) {
    throw new Error("The daemon bind address is not on this computer. Check HOST in the OpenAGI data directory.");
  }
  return {
    url: new URL(`http://${isIP(local) === 6 ? "[" + local + "]" : local}:${port}`).origin,
    token: token ?? process.env.OPENAGI_AUTH_TOKEN ?? configured.OPENAGI_AUTH_TOKEN ?? null,
    source: "local",
    remote: false
  };
}

// A long-running node service must stop using the one-time/main-wide pairing
// credential as soon as the daemon has enrolled this installation. Normal CLI
// precedence intentionally lets flags/env override node.json; that is useful
// for one-shot commands but unsafe for a relay that can live for days. This
// resolver deliberately checks the confirmed, node-scoped pairing first.
export function resolveEnrolledNodeTarget(dataDir = resolveDataDir()) {
  const cfg = readNodeConfig(dataDir);
  if (!cfg?.remote || cfg.nodeEnrollmentConfirmed !== true) return null;
  const nodeId = readStoredNodeId(dataDir);
  if (typeof cfg.nodeToken !== "string" || !cfg.nodeToken || !nodeId) {
    throw new Error("confirmed node enrollment is missing its scoped credential or identity");
  }
  return {
    url: normalizeBase(cfg.remote),
    token: cfg.nodeToken,
    nodeId,
    source: "node.json",
    remote: true
  };
}

// Produce a fresh CliClient for every operation. Once a confirmed scoped
// credential has been observed, the provider never falls back to a broader
// credential if node.json later disappears or becomes incomplete. The target
// origin is also pinned on first use so a running relay cannot silently switch
// destinations after a config rewrite.
export function createRefreshingNodeClientProvider({
  remote,
  token,
  dataDir = resolveDataDir(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 60000,
  allowInsecureRemote = false,
  onScopedCredential = () => {}
} = {}) {
  let fallbackToken = token;
  let pinnedUrl = null;
  let scopedObserved = false;
  const requestedRemote = remote ?? process.env.OPENAGI_REMOTE ?? null;
  const requestedUrl = requestedRemote
    ? pinnedRemoteOrigin(normalizeBase(requestedRemote), { allowInsecureRemote })
    : null;
  return () => {
    const scoped = resolveEnrolledNodeTarget(dataDir);
    let target;
    if (scoped) {
      target = scoped;
      const scopedUrl = pinnedRemoteOrigin(normalizeBase(scoped.url), { allowInsecureRemote });
      if (requestedUrl && requestedUrl !== scopedUrl) {
        throw new Error("the requested relay target conflicts with the confirmed saved pairing; unpair first or omit the target override");
      }
      if (!scopedObserved) {
        scopedObserved = true;
        fallbackToken = null;
        onScopedCredential();
      }
    } else {
      if (scopedObserved) {
        throw new Error("scoped node pairing is no longer available; restart after repairing the pairing");
      }
      target = resolveTarget({ remote, token: fallbackToken, dataDir });
    }
    // Bearer credentials and private message content must never traverse a
    // non-loopback plaintext connection by accident. The only opt-out is the
    // existing explicit assertion that this HTTP origin is carried inside an
    // encrypted tunnel.
    target.url = pinnedRemoteOrigin(target.url, { allowInsecureRemote });
    if (pinnedUrl === null) pinnedUrl = target.url;
    else if (target.url !== pinnedUrl) {
      throw new Error("paired main changed while the relay was running; restart the relay to use the new main");
    }
    return new CliClient(target, { fetchImpl, timeoutMs });
  };
}

function readLocalSettings(dataDir) {
  const settings = {};
  try {
    for (const raw of fs.readFileSync(path.join(dataDir, ".env"), "utf8").split(/\r?\n/)) {
      const match = /^(HOST|OPENAGI_HOST|PORT|OPENAGI_AUTH_TOKEN)\s*=(.*)$/.exec(raw.trim());
      if (match && !Object.hasOwn(settings, match[1])) settings[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
    }
  } catch { /* no env file */ }
  return settings;
}

function readStoredNodeId(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, "identity.json"), "utf8"));
    return typeof value?.nodeId === "string" ? value.nodeId : null;
  } catch { return null; }
}

export class CliClient {
  constructor(target, { fetchImpl = globalThis.fetch, timeoutMs = 60000 } = {}) {
    this.target = target;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  headers(extra = {}) {
    const h = { ...extra };
    if (this.target.token) h.authorization = `Bearer ${this.target.token}`;
    if (this.target.nodeId) h["x-openagi-node-id"] = this.target.nodeId;
    return h;
  }

  async request(method, route, body) {
    const url = this.target.url + route;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: this.headers(body !== undefined ? { "content-type": "application/json" } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "manual",
        signal: ctrl.signal
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      return { ok: res.ok, status: res.status, json, text };
    } catch (error) {
      return { ok: false, status: 0, json: null, text: "", error: error.name === "AbortError" ? "timeout" : error.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async health() {
    const response = await this.request("GET", "/health");
    // Public /health intentionally omits provider, memory, and integration
    // detail from callers that hold only a node-scoped credential. Mark that
    // limited-but-valid response so status/doctor do not misreport the main as
    // unconfigured after enrollment erased the one-time admin credential.
    if (response.ok && this.target.nodeId && !response.json?.status) {
      response.json = { ...(response.json ?? {}), access: "node-scoped" };
    }
    return response;
  }
  status() { return this.request("GET", "/health"); }
  chat(text, { from = "cli", sessionId } = {}) {
    return this.request("POST", "/message", { text, from, sessionId });
  }
  tick() { return this.request("POST", "/tick", {}); }
  tasks() { return this.request("GET", "/tasks"); }
  integrations() { return this.request("GET", "/integrations/status"); }
}

// Run the diagnostic ladder (Hermes-style `doctor`). Returns an array of
// { name, ok, detail, fix? } checks plus an overall ok. Pure aside from the
// client calls, so it's unit-testable with a stubbed client.
export async function runDoctor(client) {
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push({ name, ok, detail, fix });

  const target = client.target;
  add("target", true, `${target.remote ? "remote main" : "local daemon"} → ${target.url} (via ${target.source})`);
  if (target.workerOnly) {
    if (target.workerOnlyEnforced === false) {
      add("pairing", false, "worker-only: this node holds no owner credential, but the main does not enforce worker-only limits",
        "Update the main, then run `openagi unpair` and pair again with `openagi pair --worker-only`.");
    } else {
      add("pairing", true, target.workerOnlyEnforced === true
        ? "worker-only: node credential only (heartbeat and control work); no owner access on the main"
        : "worker-only: waiting for the local daemon to finish enrollment with the main");
    }
  }

  const health = await client.health();
  if (!health.ok) {
    if (health.status === 401) {
      add("daemon", false, "reachable but rejected the token (401)", target.remote
        ? "Pass the main's OPENAGI_AUTH_TOKEN via --token, OPENAGI_REMOTE_TOKEN, or `openagi pair`."
        : "Set OPENAGI_AUTH_TOKEN to the value in <dataDir>/.env, or run `openagi setup`.");
    } else if (health.status === 0) {
      add("daemon", false, `unreachable (${health.error ?? "no response"})`, target.remote
        ? `Is the main up and bound to your LAN? On the main: HOST=0.0.0.0 openagi serve. Check ${target.url}/health.`
        : "Start it with `openagi serve` (or check it's running under systemd/launchd).");
    } else {
      add("daemon", false, `HTTP ${health.status}`, "Check the daemon logs.");
    }
    return { ok: false, checks }; // nothing else is meaningful if the daemon is down
  }
  add("daemon", true, "reachable + authorized");

  const h = health.json ?? {};
  if (h.access === "node-scoped") {
    add("credential", true, "revocable node-scoped credential accepted; private main status is intentionally hidden");
  } else {
    if (h.firstRun) {
      add("setup", false, "first-run — setup has never completed", "Open the dashboard and finish the wizard: `openagi setup`.");
    } else {
      add("setup", true, "setup completed");
    }

    const provider = h.status?.agentHost;
    const deterministic = /deterministic/i.test(provider?.provider ?? "");
    if (provider?.providerConfigured && !deterministic) {
      add("model", true, `provider: ${provider.provider}`);
    } else {
      add("model", false,
        deterministic ? "running the deterministic fallback — no real LLM, replies are canned" : "no LLM provider configured — the agent can't reason",
        "Add a model API key via `openagi setup`.");
    }
  }

  // Task sources (best-effort — needs auth; skip quietly if it 401s).
  const integ = await client.integrations();
  if (integ.ok && Array.isArray(integ.json?.integrations)) {
    const sources = integ.json.integrations.filter((s) => ["linear", "buildbetter"].includes(s.id));
    const connected = sources.filter((s) => (s.paths ?? []).some((p) => p.kind === "api" && p.configured));
    add("task-sources", connected.length > 0,
      connected.length > 0 ? `connected: ${connected.map((s) => s.name).join(", ")}` : "no task sources connected",
      connected.length > 0 ? undefined : "Connect Linear/BuildBetter in the dashboard Integrations tab, or drop files in <dataDir>/inbox.");
  }

  return { ok: checks.every((c) => c.ok), checks };
}

// ---------------------------------------------------------------------------
// `openagi provider` — the guided-setup path for providers that sign in through
// a local CLI (Claude Code's `claude`, OpenAI's `codex`). Everything goes
// through endpoints the daemon already exposes, so the caller never handles a
// key or the dashboard token:
//   GET  /admin/provider  what the DAEMON's user can see (CLI + sign-in marker)
//   POST /setup/test      one real inference against the candidate, no save
//   POST /setup/save      persist OPENAGI_PROVIDER only after the test passed
// API-key providers stay in the browser wizard on purpose: a key typed into a
// command line lands in shell history, process listings and agent transcripts.

export const CLI_SIGN_IN_PROVIDERS = Object.freeze({
  "claude-cli": Object.freeze({ label: "Claude Code", bin: "claude", availableKey: "claudeCli", signIn: "claude auth login" }),
  "codex-cli": Object.freeze({ label: "Codex", bin: "codex", availableKey: "codexCli", signIn: "codex login" })
});

const PROVIDER_CLASS_KIND = Object.freeze({
  AnthropicProvider: "anthropic",
  ClaudeCliProvider: "claude-cli",
  OpenAIResponsesProvider: "openai",
  CodexCliProvider: "codex-cli",
  ChatGPTPlanProvider: "chatgpt",
  LocalModelProvider: "local",
  OnDeviceModelProvider: "on-device",
  DeterministicModelProvider: "none"
});

function describeHttpFailure(res, target) {
  if (res.status === 401) {
    return {
      error: "the daemon rejected this CLI's credential (401)",
      fix: target?.remote
        ? "Use the main's owner credential via `openagi pair`; never paste it into chat."
        : "Run the CLI as the same OS user as the daemon (it reads the token from that user's data directory), or set OPENAGI_DATA_DIR to the daemon's data directory."
    };
  }
  if (res.status === 0) {
    return {
      error: `daemon unreachable (${res.error ?? "no response"})`,
      fix: "Start OpenAGI (the Mac app, `systemctl start openagi`, `docker start openagi`, or `openagi serve`) and retry. Check with `openagi doctor`."
    };
  }
  return { error: `HTTP ${res.status}`, fix: "Check the daemon logs." };
}

export async function readProviderState(client) {
  const res = await client.request("GET", "/admin/provider");
  if (!res.ok) return { ok: false, ...describeHttpFailure(res, client.target) };
  const j = res.json ?? {};
  const active = PROVIDER_CLASS_KIND[j.current] ?? (j.current ? String(j.current) : "none");
  const available = j.available ?? {};
  return {
    ok: true,
    preference: String(j.preference ?? "auto").toLowerCase(),
    active,
    model: j.model ?? null,
    configured: Boolean(j.configured) && active !== "none",
    cli: Object.fromEntries(Object.entries(CLI_SIGN_IN_PROVIDERS).map(([id, p]) => [id, {
      label: p.label,
      // `found` means only "binary + a local config marker exist for the
      // daemon's user". It does NOT prove a sign-in (installing a skill
      // creates ~/.claude, a config file can exist without auth). Only the
      // real test prompt in useCliProvider verifies authentication.
      found: Boolean(available[p.availableKey]),
      signIn: p.signIn
    }]))
  };
}

// Verify, then select, a CLI sign-in provider. The /setup/test prompt is the
// only sign-in check: a found CLI may still be signed out. Refuses to replace a different
// working provider unless `replace` is set: setup must never silently swap the
// model an owner already chose.
export async function useCliProvider(client, choice, { replace = false } = {}) {
  const spec = CLI_SIGN_IN_PROVIDERS[choice];
  if (!spec) {
    return {
      ok: false, step: "choice",
      error: `\`openagi provider use\` only selects a CLI sign-in provider (${Object.keys(CLI_SIGN_IN_PROVIDERS).join(", ")}).`,
      fix: "Enter API keys (Anthropic, OpenAI) or sign in with ChatGPT in the browser setup page at /setup. Never put a key in chat or on a command line."
    };
  }
  const before = await readProviderState(client);
  if (!before.ok) return { ...before, step: "daemon" };
  if (!before.cli[choice].found) {
    return {
      ok: false, step: "cli-missing", state: before,
      error: `the OpenAGI daemon cannot find the ${spec.label} CLI`,
      fix: `In your own terminal (as the user the daemon runs as), install ${spec.label} so \`${spec.bin}\` is on PATH and run \`${spec.signIn}\`. Then rerun this command.`
    };
  }
  if (before.configured && before.active !== choice && !replace) {
    return {
      ok: false, step: "replace", state: before,
      error: `a different provider (${before.active}) is already configured`,
      fix: `Keep it, or rerun with --replace to switch to ${choice} after a successful test.`
    };
  }
  const test = await client.request("POST", "/setup/test", { setupModel: true, OPENAGI_PROVIDER: choice });
  if (!test.ok || test.json?.ok !== true) {
    const http = test.status === 0 || test.status === 401 ? describeHttpFailure(test, client.target) : null;
    return {
      ok: false, step: "test", state: before,
      error: http?.error ?? test.json?.message ?? test.json?.error ?? `HTTP ${test.status}`,
      fix: http?.fix ?? `This is usually a missing or expired sign-in. In your own terminal, as the user the daemon runs as, run \`${spec.signIn}\` (or run \`${spec.bin}\` once to see its message), then retry.`
    };
  }
  const save = await client.request("POST", "/setup/save", { setupModel: true, OPENAGI_PROVIDER: choice });
  if (!save.ok) return { ok: false, step: "save", state: before, ...describeHttpFailure(save, client.target) };
  const after = await readProviderState(client);
  if (!after.ok || after.active !== choice) {
    return {
      ok: false, step: "verify", state: after,
      error: `saved, but the daemon is still using ${after.active ?? "an unknown provider"}`,
      fix: "Restart OpenAGI, then run `openagi provider` again."
    };
  }
  return { ok: true, step: "done", provider: choice, model: test.json?.model ?? after.model, reply: String(test.json?.reply ?? "").slice(0, 200), state: after };
}

// The serving hub, not a paired worker's local .env, owns Supervisor chat.
export async function liveModels(client, selected, { worker = false } = {}) {
  if (worker) {
    if (selected !== undefined) throw new Error("Use the owner client on main to select a model.");
    const result = await client.request("GET", "/fleet/api/load-balancer?refresh=1");
    if (!result.ok || !Array.isArray(result.json?.providers)) {
      const fallback = await readWorkerProxyCatalog();
      if (fallback) return fallback;
      throw new Error("Worker pool discovery unavailable.");
    }
    return { active: { provider: "worker inventory only", model: "main default unknown" },
      catalogs: result.json.providers.map(p => ({ provider: p.id, source: "worker pool", models: p.models ?? [], issue: result.json.catalogIssue })) };
  }
  const get = async () => {
    const res = await client.request("GET", "/settings/models?catalog=1");
    if (!res.ok || !res.json?.providers || !res.json.active) {
      throw new Error("Cannot read Supervisor settings on this hub (HTTP " + res.status + "). Use an owner-authorized client.");
    }
    return res.json;
  };
  let view = await get();
  function catalogs() {
    const rows = [];
    for (const provider of ["openai", "anthropic", "codexCli", "claudeCli", "antigravityCli"]) {
      const entry = view.providers[provider];
      if (!entry || !Array.isArray(entry.models)) continue;
      const models = entry.models.map(m => typeof m === "string" ? m : m?.id).filter(id => typeof id === "string" && /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(id));
      rows.push({ provider, source: entry.source ?? "cli", models, issue: entry.issue });
    }
    return rows;
  }
  if (!catalogs().some(c => c.source === "proxy" || c.source === "api")) throw new Error("Update the serving hub to use live model discovery.");
  if (selected !== undefined) {
    const matches = catalogs().filter(c => ["openai", "anthropic"].includes(c.provider) &&
      c.source === "proxy" && !c.issue && c.models.includes(selected));
    if (matches.length !== 1) throw new Error("Expected one matching private pool model. Check openagi models --live.");
    const preference = matches[0].provider;
    if (view.preference !== preference || view.active.provider !== preference || view.active.model !== selected) {
      const saved = await client.request("POST", "/settings/models", { preference, modelSource: "proxy", [preference + "Model"]: selected });
      if (!saved.ok) throw new Error("Hub refused model selection (HTTP " + saved.status + "). Refresh the catalog.");
      view = await get();
    }
    if (view.preference !== preference || view.active.provider !== preference || view.active.model !== selected ||
        !view.active.configured || view.providers[preference]?.source !== "proxy" || !view.providers[preference].models?.includes(selected)) {
      throw new Error("Hub did not confirm the selected proxy model. Check Supervisor settings.");
    }
  }
  return { active: { provider: view.active.provider, model: view.active.model }, catalogs: catalogs() };
}

// A worker must not ask the main to change Supervisor settings, but it can
// still report the current private pool catalog. The fleet route can be busy
// during a long Paseo hydration scan, so use the same authenticated proxy
// catalog as a bounded read-only fallback. Never fall back to a public URL.
async function readWorkerProxyCatalog({ fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const candidates = [
    { url: process.env.OPENAGI_FLEET_LB_URL, key: process.env.CODEX_LB_API_KEY || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY },
    { url: process.env.OPENAI_BASE_URL, key: process.env.CODEX_LB_API_KEY || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY },
    { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_AUTH_TOKEN || process.env.CODEX_LB_API_KEY || process.env.ANTHROPIC_API_KEY }
  ];
  const candidate = candidates.find((entry) => isPrivateProxyUrl(entry.url));
  if (!candidate || typeof fetchImpl !== "function") return null;
  const base = String(candidate.url).trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const headers = { accept: "application/json" };
    if (candidate.key) headers.authorization = `Bearer ${candidate.key}`;
    const response = await fetchImpl(`${base}/v1/models`, { headers, redirect: "error", signal: controller.signal });
    if (!response.ok) return null;
    const body = await response.json();
    const raw = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    const providers = new Map();
    for (const item of raw) {
      const id = (typeof item === "string" ? item : item?.id)?.trim();
      if (!id) continue;
      const provider = inferProviderFamilyFromModel(id, item?.owned_by ?? item?.provider);
      if (!provider) continue;
      const models = providers.get(provider) ?? [];
      if (!models.includes(id)) models.push(id);
      providers.set(provider, models);
    }
    if (!providers.size) return null;
    return {
      active: { provider: "worker inventory only", model: "main default unknown" },
      catalogs: [...providers.entries()].map(([provider, models]) => ({ provider, source: "live load balancer", models }))
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
