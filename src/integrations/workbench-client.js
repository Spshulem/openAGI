// Zero-dependency Workbench (Supabase PostgREST + GoTrue) client for OpenAGI.
// Supports:
//  1) Independent auto-refreshing session file (`OPENAGI_WORKBENCH_AUTH_FILE`,
//     `$OPENAGI_DATA_DIR/workbench-auth.json`, or `~/.workbench/auth.json` from
//     `workbench-runner login`)
//  2) Email + password (`OPENAGI_WORKBENCH_EMAIL` + `OPENAGI_WORKBENCH_PASSWORD`)
//  3) Live access-token handoff synced by the local Workbench desktop plugin
//     (`$OPENAGI_DATA_DIR/workbench-live-auth.json` or `~/.workbench/live-auth.json`),
//     read-only with NEVER calling token refresh so it never competes with
//     Workbench.app's rotating single-use refresh token.
//  4) Optional service-role key + user id (`OPENAGI_WORKBENCH_SERVICE_ROLE_KEY` +
//     `OPENAGI_WORKBENCH_USER_ID`).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "../data-dir.js";
import { writeJsonAtomic } from "../file-utils.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const REFRESH_SKEW_MS = 90_000;
const SLOW_RUNNER_METHODS = new Set(["cloneRepo", "mergeSession", "openPr", "branchChanges", "linkRepo"]);
const ALLOWED_RUNNER_METHODS = new Set([
  "interrupt",
  "assignTask",
  "agents",
  "stopAll",
  "runSchedule",
  "startLead",
  "mergeSession",
  "openPr",
  "refreshPr",
  "branchChanges"
]);

// Mirror of Workbench's shared/packs defaults so OpenAGI can create items,
// validate stages, and start sessions without importing Workbench's TS bundle.
const PACK_DEFAULTS = Object.freeze({
  build: {
    name: "Build",
    nouns: { item: "Project", page: "spec" },
    pageTitle: "Spec",
    stages: ["Idea", "Spec", "Building", "Review", "Shipped"],
    itemTypes: ["feature", "bug", "chore"],
    defaultAgent: "builder",
    leadAgent: "lead",
    leadName: "Lead",
    usesGit: true,
    branchPrefix: "wb/",
    agents: [
      { id: "lead", name: "Lead" },
      { id: "builder", name: "Builder" },
      { id: "researcher", name: "Researcher" }
    ]
  },
  sales: {
    name: "Sales",
    nouns: { item: "Account", page: "brief" },
    pageTitle: "Account brief",
    stages: ["Research", "Outreach", "Active", "Won", "Lost"],
    itemTypes: ["account", "deal"],
    defaultAgent: "analyst",
    leadAgent: "lead",
    leadName: "Lead",
    usesGit: false,
    branchPrefix: null,
    agents: [
      { id: "lead", name: "Lead" },
      { id: "analyst", name: "Analyst" }
    ]
  },
  support: {
    name: "Support",
    nouns: { item: "Ticket", page: "case" },
    pageTitle: "Case",
    stages: ["New", "Investigating", "Waiting", "Resolved"],
    itemTypes: ["ticket", "bug", "question"],
    defaultAgent: "responder",
    leadAgent: "lead",
    leadName: "Lead",
    usesGit: false,
    branchPrefix: null,
    agents: [
      { id: "lead", name: "Lead" },
      { id: "responder", name: "Responder" }
    ]
  }
});

export class WorkbenchError extends Error {
  constructor(message, status = 500, details = null) {
    super(message);
    this.name = "WorkbenchError";
    this.status = status;
    this.details = details;
  }
}

export function packMeta(packId) {
  const key = String(packId ?? "build").trim().toLowerCase();
  return PACK_DEFAULTS[key] ?? PACK_DEFAULTS.build;
}

export function parseWorkbenchRef(raw) {
  const m = /^\s*([A-Za-z][A-Za-z0-9]{1,5})-(\d+)\s*$/.exec(String(raw ?? ""));
  if (!m) return null;
  return { key: m[1].toUpperCase(), item: Number(m[2]) };
}

export function formatWorkbenchRef(bench, number) {
  const key = bench?.key ? String(bench.key).toUpperCase() : null;
  return key ? `${key}-${number}` : `#${number}`;
}

export function formatAgo(iso, nowMs = Date.now()) {
  const ts = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(ts)) return "unknown";
  const sec = Math.max(0, (nowMs - ts) / 1000);
  if (sec < 90) return "just now";
  if (sec < 5400) return `${Math.round(sec / 60)}m ago`;
  if (sec < 129600) return `${Math.round(sec / 3600)}h ago`;
  return `${Math.round(sec / 86400)}d ago`;
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token ?? "").split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    return JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function jwtExpiresAtMs(token) {
  const payload = decodeJwtPayload(token);
  const exp = Number(payload?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
}

function jwtUserId(token) {
  const payload = decodeJwtPayload(token);
  return typeof payload?.sub === "string" && payload.sub.trim() ? payload.sub.trim() : null;
}

function jwtEmail(token) {
  const payload = decodeJwtPayload(token);
  return typeof payload?.email === "string" && payload.email.trim() ? payload.email.trim() : null;
}

function isValidSupabaseUrl(raw) {
  try {
    const parsed = new URL(String(raw ?? "").trim());
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function extractSupabaseSessionFromRunnerFile(raw) {
  if (!raw || typeof raw !== "object") return null;
  // Direct shape `{ access_token, refresh_token, expires_at, user }`
  if (typeof raw.access_token === "string" && raw.access_token.trim()) {
    return { key: null, session: raw };
  }
  // Supabase client storage shape `{ "sb-<ref>-auth-token": "{\"access_token\":...}" }`
  for (const [k, v] of Object.entries(raw)) {
    if (!k.includes("auth-token") && k !== "workbench.auth") continue;
    let parsed = v;
    if (typeof v === "string") {
      try { parsed = JSON.parse(v); } catch { parsed = null; }
    }
    if (parsed && typeof parsed === "object" && typeof parsed.access_token === "string" && parsed.access_token.trim()) {
      return { key: k, session: parsed };
    }
  }
  return null;
}

function extractWorkbenchServerAuthFromRunnerFile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const check = (obj, key) => {
    if (!obj || typeof obj !== "object") return null;
    if (typeof obj.access_token === "string" && obj.access_token.trim()) return null;
    if (typeof obj.token === "string" && obj.token.trim() && typeof obj.server === "string" && obj.server.trim()) {
      return { key, session: obj };
    }
    return null;
  };
  const direct = check(raw, null);
  if (direct) return direct;
  const authVal = raw["workbench.auth"];
  if (authVal !== undefined) {
    let parsed = authVal;
    if (typeof authVal === "string") {
      try { parsed = JSON.parse(authVal); } catch { parsed = null; }
    }
    const found = check(parsed, "workbench.auth");
    if (found) return found;
  }
  return null;
}

function resolveWorkbenchHome(env = process.env) {
  const explicit = String(env?.WORKBENCH_HOME ?? "").trim();
  return explicit ? path.resolve(explicit) : path.join(os.homedir(), ".workbench");
}

export class WorkbenchClient {
  constructor(options = {}) {
    this.dataDir = options.dataDir ?? resolveDataDir();
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
    this._explicitTransport = options.transport ?? null;
    this._explicitUrl = options.url ?? null;
    this._explicitAnonKey = options.anonKey ?? null;
    this._explicitAuthFile = options.authFile ?? null;
    this._explicitLiveAuthFile = options.liveAuthFile ?? null;
    this._refreshPromise = null;
    this._cachedServerMe = null;
  }

  get liveAuthPath() {
    if (this._explicitLiveAuthFile) return this._explicitLiveAuthFile;
    const fromEnv = String(this.env?.OPENAGI_WORKBENCH_LIVE_AUTH_FILE ?? "").trim();
    if (fromEnv) return path.resolve(fromEnv);
    return path.join(this.dataDir, "workbench-live-auth.json");
  }

  get _allowHostWorkbenchHome() {
    return Boolean(
      this.env?.WORKBENCH_HOME
      || !(process.env.NODE_TEST_CONTEXT || process.env.OPENAGI_TEST_ISOLATION === "1")
    );
  }

  get fallbackDesktopLiveAuthPath() {
    if (!this._allowHostWorkbenchHome) return null;
    return path.join(resolveWorkbenchHome(this.env), "live-auth.json");
  }

  get managedAuthPath() {
    return path.join(this.dataDir, "workbench-auth.json");
  }

  get runnerAuthPath() {
    if (this._explicitAuthFile) return this._explicitAuthFile;
    const fromEnv = String(this.env?.OPENAGI_WORKBENCH_AUTH_FILE ?? "").trim();
    if (fromEnv) return path.resolve(fromEnv);
    if (!this._allowHostWorkbenchHome) return path.join(this.dataDir, "workbench-runner-auth.json");
    return path.join(resolveWorkbenchHome(this.env), "auth.json");
  }

  _readLiveAuthRecord() {
    const candidates = [this.liveAuthPath, this.fallbackDesktopLiveAuthPath].filter(Boolean);
    let best = null;
    for (const file of candidates) {
      const rec = readJsonSafe(file);
      if (!rec || typeof rec.accessToken !== "string" || !rec.accessToken.trim()) continue;
      const updatedMs = Date.parse(String(rec.updatedAt ?? "")) || 0;
      if (!best || updatedMs > best.updatedMs) {
        best = { file, rec, updatedMs };
      }
    }
    return best;
  }

  _readRunnerAuthRecord() {
    for (const file of [this.runnerAuthPath, this.managedAuthPath]) {
      const raw = readJsonSafe(file);
      const found = extractSupabaseSessionFromRunnerFile(raw);
      if (found) return { file, raw, storageKey: found.key, session: found.session };
    }
    return null;
  }

  _readServerRunnerAuthRecord() {
    const records = [];
    for (const file of [this.runnerAuthPath, this.managedAuthPath]) {
      const raw = readJsonSafe(file);
      const found = extractWorkbenchServerAuthFromRunnerFile(raw);
      if (found) records.push({ file, raw, storageKey: found.key, session: found.session });
    }
    // Password sign-in writes a renewed server session to managedAuthPath.
    // Prefer that valid replacement over an older expired runner record.
    const managed = records.find((record) => record.file === this.managedAuthPath);
    const managedExp = managed?.session?.expires_at ? Date.parse(String(managed.session.expires_at)) : null;
    if (managed && (!managedExp || managedExp > this.now())) return managed;
    return records[0] ?? null;
  }

  _resolveEndpoint() {
    const runner = this._readRunnerAuthRecord();
    const serverRunner = this._readServerRunnerAuthRecord();
    const live = this._readLiveAuthRecord()?.rec;
    const explicitTransport = String(this._explicitTransport ?? this.env?.OPENAGI_WORKBENCH_TRANSPORT ?? "").trim().toLowerCase();
    const explicitServerEnvUrl = String(this.env?.OPENAGI_WORKBENCH_SERVER_URL ?? this.env?.WORKBENCH_SERVER_URL ?? "").trim() || null;
    const hasExplicitSupabaseEnv = Boolean(
      this._explicitAnonKey
      || this.env?.OPENAGI_WORKBENCH_SUPABASE_URL
      || this.env?.WORKBENCH_SUPABASE_URL
      || this.env?.VITE_SUPABASE_URL
    );

    let transport = "supabase";
    if (explicitTransport === "server" || explicitTransport === "supabase") {
      transport = explicitTransport;
    } else if (explicitServerEnvUrl || this.env?.OPENAGI_WORKBENCH_TOKEN) {
      transport = "server";
    } else if (hasExplicitSupabaseEnv) {
      transport = "supabase";
    } else if (live?.transport === "server" || (live?.url && live?.accessToken && !live?.anonKey)) {
      transport = "server";
    } else if (serverRunner && !runner) {
      transport = "server";
    }

    if (transport === "server") {
      const url = String(
        this._explicitUrl
        ?? explicitServerEnvUrl
        ?? serverRunner?.session?.server
        ?? live?.url
        ?? ""
      ).trim().replace(/\/+$/, "");
      return { transport: "server", url: url || null, anonKey: null };
    }

    const url = String(
      this._explicitUrl
      ?? this.env?.OPENAGI_WORKBENCH_SUPABASE_URL
      ?? this.env?.WORKBENCH_SUPABASE_URL
      ?? this.env?.VITE_SUPABASE_URL
      ?? runner?.raw?.url
      ?? live?.url
      ?? ""
    ).trim().replace(/\/+$/, "");
    const anonKey = String(
      this._explicitAnonKey
      ?? this.env?.OPENAGI_WORKBENCH_SUPABASE_ANON_KEY
      ?? this.env?.WORKBENCH_SUPABASE_ANON_KEY
      ?? this.env?.VITE_SUPABASE_ANON_KEY
      ?? runner?.raw?.anonKey
      ?? runner?.raw?.key
      ?? live?.anonKey
      ?? live?.key
      ?? ""
    ).trim();
    return { transport: "supabase", url: url || null, anonKey: anonKey || null };
  }

  get configured() {
    const { transport, url, anonKey } = this._resolveEndpoint();
    if (!url || !isValidSupabaseUrl(url)) return false;
    if (transport === "server") {
      if (this._readServerRunnerAuthRecord()) return true;
      if (String(this.env?.OPENAGI_WORKBENCH_TOKEN ?? "").trim()) return true;
      if (this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) return true;
      const live = this._readLiveAuthRecord()?.rec;
      if (live?.accessToken) return true;
      return false;
    }
    const serviceKey = String(this.env?.OPENAGI_WORKBENCH_SERVICE_ROLE_KEY ?? "").trim();
    const userId = String(this.env?.OPENAGI_WORKBENCH_USER_ID ?? "").trim();
    if (serviceKey && userId) return true;
    if (!anonKey) return false;
    if (this._readRunnerAuthRecord()) return true;
    if (this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) return true;
    const live = this._readLiveAuthRecord()?.rec;
    if (live?.accessToken) return true;
    return false;
  }

  status() {
    const { transport, url, anonKey } = this._resolveEndpoint();
    const serviceKey = String(this.env?.OPENAGI_WORKBENCH_SERVICE_ROLE_KEY ?? "").trim();
    const serviceUserId = String(this.env?.OPENAGI_WORKBENCH_USER_ID ?? "").trim();
    const runner = this._readRunnerAuthRecord();
    const serverRunner = this._readServerRunnerAuthRecord();
    const live = this._readLiveAuthRecord();
    const nowMs = this.now();

    let mode = null;
    let userId = null;
    let email = null;
    let expiresAt = null;
    let expired = false;

    if (transport === "server") {
      const serverTokenEnv = String(this.env?.OPENAGI_WORKBENCH_TOKEN ?? "").trim();
      if (serverRunner) {
        mode = "server-runner-session";
        userId = serverRunner.session.user_id ?? jwtUserId(serverRunner.session.token);
        email = serverRunner.session.email ?? null;
        const expMs = serverRunner.session.expires_at ? Date.parse(String(serverRunner.session.expires_at)) : null;
        expiresAt = expMs && Number.isFinite(expMs) ? new Date(expMs).toISOString() : null;
        expired = Boolean(expMs && Number.isFinite(expMs) && expMs <= nowMs);
      } else if (serverTokenEnv) {
        mode = "server-token";
        userId = this._cachedServerMe?.user?.id ?? (serviceUserId || jwtUserId(serverTokenEnv));
        email = this._cachedServerMe?.user?.email ?? null;
      } else if (this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) {
        mode = "password";
        email = String(this.env.OPENAGI_WORKBENCH_EMAIL).trim();
      } else if (live?.rec) {
        mode = "desktop-live-token";
        userId = live.rec.userId ?? jwtUserId(live.rec.accessToken);
        email = live.rec.email ?? null;
        const expMs = live.rec.expiresAt
          ? (typeof live.rec.expiresAt === "number" ? live.rec.expiresAt : Date.parse(live.rec.expiresAt))
          : jwtExpiresAtMs(live.rec.accessToken);
        expiresAt = expMs && Number.isFinite(expMs) ? new Date(expMs).toISOString() : null;
        expired = Boolean(expMs && Number.isFinite(expMs) && expMs <= nowMs);
      }
    } else if (runner) {
      mode = "runner-session";
      userId = runner.session.user?.id ?? jwtUserId(runner.session.access_token);
      email = runner.session.user?.email ?? null;
      const expMs = runner.session.expires_at
        ? Number(runner.session.expires_at) * 1000
        : jwtExpiresAtMs(runner.session.access_token);
      expiresAt = expMs ? new Date(expMs).toISOString() : null;
      expired = Boolean(expMs && expMs <= nowMs && !runner.session.refresh_token);
    } else if (this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) {
      mode = "password";
      email = String(this.env.OPENAGI_WORKBENCH_EMAIL).trim();
    } else if (live?.rec) {
      mode = "desktop-live-token";
      userId = live.rec.userId ?? jwtUserId(live.rec.accessToken);
      email = live.rec.email ?? null;
      const expMs = live.rec.expiresAt
        ? (typeof live.rec.expiresAt === "number" ? live.rec.expiresAt : Date.parse(live.rec.expiresAt))
        : jwtExpiresAtMs(live.rec.accessToken);
      expiresAt = expMs && Number.isFinite(expMs) ? new Date(expMs).toISOString() : null;
      expired = Boolean(expMs && expMs <= nowMs);
    } else if (serviceKey && serviceUserId) {
      mode = "service-role";
      userId = serviceUserId;
    }

    return {
      transport,
      configured: this.configured,
      connected: this.configured && !expired,
      mode,
      url: url ?? null,
      hasAnonKey: Boolean(anonKey),
      userId,
      email,
      expiresAt,
      expired,
      liveUpdatedAt: live?.rec?.updatedAt ?? null
    };
  }

  saveLiveAuth({ transport = null, url, anonKey, key, accessToken, userId = null, email = null, expiresAt = null } = {}) {
    const cleanUrl = String(url ?? "").trim().replace(/\/+$/, "");
    const cleanKey = String(anonKey ?? key ?? "").trim();
    const cleanToken = String(accessToken ?? "").trim();
    const cleanTransport = String(transport ?? "").trim().toLowerCase();
    const isServer = cleanTransport === "server" || (!cleanKey && Boolean(cleanUrl));
    if (!cleanUrl || !isValidSupabaseUrl(cleanUrl)) {
      throw new WorkbenchError(
        isServer
          ? "Valid HTTPS or loopback Workbench server URL is required."
          : "Valid HTTPS or loopback Workbench Supabase URL is required.",
        400
      );
    }
    if (!isServer && !cleanKey) throw new WorkbenchError("Workbench Supabase anon key is required.", 400);
    if (!cleanToken) throw new WorkbenchError("Workbench access token is required.", 400);
    const resolvedUserId = String(userId ?? "").trim() || jwtUserId(cleanToken) || null;
    if (!isServer && !resolvedUserId) throw new WorkbenchError("Could not determine Workbench user id from token.", 400);
    const expMs = expiresAt
      ? (typeof expiresAt === "number" ? (expiresAt < 1e12 ? expiresAt * 1000 : expiresAt) : Date.parse(String(expiresAt)))
      : jwtExpiresAtMs(cleanToken);
    const payload = {
      version: 1,
      transport: isServer ? "server" : "supabase",
      url: cleanUrl,
      anonKey: cleanKey || null,
      accessToken: cleanToken,
      userId: resolvedUserId,
      email: (typeof email === "string" && email.trim() ? email.trim() : null) ?? jwtEmail(cleanToken),
      expiresAt: expMs && Number.isFinite(expMs) ? new Date(expMs).toISOString() : null,
      updatedAt: new Date(this.now()).toISOString()
    };
    writeJsonAtomic(this.liveAuthPath, payload, 0o600);
    this._cachedServerMe = null;
    return this.status();
  }

  clearLiveAuth() {
    try {
      if (fs.existsSync(this.liveAuthPath)) fs.unlinkSync(this.liveAuthPath);
    } catch { /* ignore */ }
    this._cachedServerMe = null;
    return this.status();
  }

  async _fetchJson(targetUrl, { method = "GET", headers = {}, body = undefined, timeoutMs = this.timeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(targetUrl, {
        method,
        headers,
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        signal: controller.signal
      });
      const text = await res.text();
      let json = null;
      if (text) {
        try { json = JSON.parse(text); } catch { json = null; }
      }
      if (!res.ok) {
        const msg = json?.message || json?.error_description || json?.error || json?.hint || text.slice(0, 240) || `HTTP ${res.status}`;
        throw new WorkbenchError(`Workbench request failed (${res.status}): ${msg}`, res.status, json);
      }
      return { status: res.status, data: json, headers: res.headers };
    } catch (err) {
      if (err instanceof WorkbenchError) throw err;
      if (err?.name === "AbortError") throw new WorkbenchError("Workbench request timed out.", 504);
      throw new WorkbenchError(`Workbench network error: ${err?.message ?? String(err)}`, 502);
    } finally {
      clearTimeout(timer);
    }
  }

  async _refreshRunnerSession(url, anonKey, record) {
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = (async () => {
      const refreshToken = record.session?.refresh_token;
      if (!refreshToken) throw new WorkbenchError("Workbench session expired and has no refresh token.", 401);
      const { data } = await this._fetchJson(`${url}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { apikey: anonKey, "content-type": "application/json" },
        body: { refresh_token: refreshToken }
      });
      if (!data?.access_token) throw new WorkbenchError("Workbench token refresh returned no access token.", 401);
      const updatedSession = {
        ...record.session,
        ...data,
        expires_at: data.expires_at ?? (data.expires_in ? Math.floor(this.now() / 1000) + Number(data.expires_in) : undefined)
      };
      const nextFile = record.storageKey
        ? { ...(record.raw ?? {}), [record.storageKey]: JSON.stringify(updatedSession) }
        : updatedSession;
      writeJsonAtomic(record.file, nextFile, 0o600);
      return {
        url,
        apiKey: anonKey,
        accessToken: updatedSession.access_token,
        userId: updatedSession.user?.id ?? jwtUserId(updatedSession.access_token)
      };
    })().finally(() => {
      this._refreshPromise = null;
    });
    return this._refreshPromise;
  }

  async _signInWithPassword(url, anonKey, email, password) {
    const { data } = await this._fetchJson(`${url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: anonKey, "content-type": "application/json" },
      body: { email, password }
    });
    if (!data?.access_token) throw new WorkbenchError("Workbench password sign-in returned no access token.", 401);
    const session = {
      ...data,
      expires_at: data.expires_at ?? (data.expires_in ? Math.floor(this.now() / 1000) + Number(data.expires_in) : undefined)
    };
    writeJsonAtomic(this.managedAuthPath, session, 0o600);
    return {
      url,
      apiKey: anonKey,
      accessToken: session.access_token,
      userId: session.user?.id ?? jwtUserId(session.access_token)
    };
  }

  async _fetchServerMe(url, token) {
    if (this._cachedServerMe && this._cachedServerMe.url === url && this._cachedServerMe.token === token) {
      return this._cachedServerMe.user;
    }
    const { data } = await this._fetchJson(`${url}/auth/me`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" }
    });
    const user = data?.user ?? null;
    if (!user?.id) {
      throw new WorkbenchError("Workbench /auth/me did not return a user id.", 401);
    }
    this._cachedServerMe = { url, token, user };
    return user;
  }

  async _signInToServer(url, email, password) {
    const { data } = await this._fetchJson(`${url}/auth/signin`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: { email, password }
    });
    if (!data?.token || !data?.user?.id) {
      throw new WorkbenchError("Workbench server password sign-in returned no token.", 401);
    }
    const stored = {
      "workbench.auth": JSON.stringify({
        token: data.token,
        user_id: data.user.id,
        email: data.user.email ?? email,
        expires_at: data.expires_at ?? null,
        server: url
      })
    };
    writeJsonAtomic(this.managedAuthPath, stored, 0o600);
    return {
      transport: "server",
      url,
      apiKey: null,
      accessToken: data.token,
      userId: data.user.id
    };
  }

  async resolveAuth({ forceRefresh = false } = {}) {
    const { transport, url, anonKey } = this._resolveEndpoint();
    if (!url || !isValidSupabaseUrl(url)) {
      throw new WorkbenchError("Workbench is not configured yet. Open Workbench with the OpenAGI plugin enabled, or run `workbench-runner login` and set OPENAGI_WORKBENCH_SERVER_URL or OPENAGI_WORKBENCH_SUPABASE_URL.", 503);
    }

    const nowMs = this.now();
    if (transport === "server") {
      const serverRunner = this._readServerRunnerAuthRecord();
      if (serverRunner) {
        const expMs = serverRunner.session.expires_at ? Date.parse(String(serverRunner.session.expires_at)) : null;
        if (expMs && Number.isFinite(expMs) && expMs <= nowMs) {
          if (this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) {
            return await this._signInToServer(
              url,
              String(this.env.OPENAGI_WORKBENCH_EMAIL).trim(),
              String(this.env.OPENAGI_WORKBENCH_PASSWORD)
            );
          }
          throw new WorkbenchError("Workbench runner session expired. Run `workbench-runner login` again.", 401);
        }
        const tok = serverRunner.session.token;
        let uid = serverRunner.session.user_id ?? jwtUserId(tok) ?? null;
        if (!uid) uid = (await this._fetchServerMe(url, tok)).id;
        return { transport: "server", url, apiKey: null, accessToken: tok, userId: uid };
      }

      const envToken = String(this.env?.OPENAGI_WORKBENCH_TOKEN ?? "").trim();
      if (envToken) {
        let uid = String(this.env?.OPENAGI_WORKBENCH_USER_ID ?? "").trim() || jwtUserId(envToken) || null;
        if (!uid) uid = (await this._fetchServerMe(url, envToken)).id;
        return { transport: "server", url, apiKey: null, accessToken: envToken, userId: uid };
      }

      if (this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) {
        return await this._signInToServer(
          url,
          String(this.env.OPENAGI_WORKBENCH_EMAIL).trim(),
          String(this.env.OPENAGI_WORKBENCH_PASSWORD)
        );
      }

      const live = this._readLiveAuthRecord()?.rec;
      if (live?.accessToken) {
        const expMs = live.expiresAt
          ? (typeof live.expiresAt === "number" ? live.expiresAt : Date.parse(live.expiresAt))
          : jwtExpiresAtMs(live.accessToken);
        if (expMs && Number.isFinite(expMs) && expMs <= nowMs) {
          throw new WorkbenchError("Workbench desktop session token expired. Open or focus Workbench to sync a fresh token, or run `workbench-runner login`.", 401);
        }
        let uid = live.userId ?? jwtUserId(live.accessToken) ?? null;
        if (!uid) uid = (await this._fetchServerMe(url, live.accessToken)).id;
        return { transport: "server", url, apiKey: null, accessToken: live.accessToken, userId: uid };
      }

      throw new WorkbenchError("Workbench server is not authenticated yet. Run `workbench-runner login` or pass OPENAGI_WORKBENCH_TOKEN.", 503);
    }

    // 1. Independent auto-refreshing runner/managed session file.
    const runner = anonKey ? this._readRunnerAuthRecord() : null;
    if (runner) {
      const expMs = runner.session.expires_at
        ? Number(runner.session.expires_at) * 1000
        : jwtExpiresAtMs(runner.session.access_token);
      const needsRefresh = forceRefresh || (expMs && expMs - nowMs < REFRESH_SKEW_MS);
      if (needsRefresh && runner.session.refresh_token) {
        return await this._refreshRunnerSession(url, anonKey, runner);
      }
      return {
        transport: "supabase",
        url,
        apiKey: anonKey,
        accessToken: runner.session.access_token,
        userId: runner.session.user?.id ?? jwtUserId(runner.session.access_token)
      };
    }

    // 2. Password sign-in (cached to managedAuthPath after first login).
    if (anonKey && this.env?.OPENAGI_WORKBENCH_EMAIL && this.env?.OPENAGI_WORKBENCH_PASSWORD) {
      const res = await this._signInWithPassword(
        url,
        anonKey,
        String(this.env.OPENAGI_WORKBENCH_EMAIL).trim(),
        String(this.env.OPENAGI_WORKBENCH_PASSWORD)
      );
      return { transport: "supabase", ...res };
    }

    // 3. Live desktop token synced by Workbench.app (never calls refresh!).
    const live = this._readLiveAuthRecord()?.rec;
    if (anonKey && live?.accessToken) {
      const expMs = live.expiresAt
        ? (typeof live.expiresAt === "number" ? live.expiresAt : Date.parse(live.expiresAt))
        : jwtExpiresAtMs(live.accessToken);
      if (expMs && expMs <= nowMs) {
        throw new WorkbenchError("Workbench desktop session token expired. Open or focus Workbench to sync a fresh token, or run `workbench-runner login` for 24/7 headless access.", 401);
      }
      return {
        transport: "supabase",
        url,
        apiKey: anonKey,
        accessToken: live.accessToken,
        userId: live.userId ?? jwtUserId(live.accessToken)
      };
    }

    // 4. Optional service role key + explicit user id.
    const serviceKey = String(this.env?.OPENAGI_WORKBENCH_SERVICE_ROLE_KEY ?? "").trim();
    const serviceUserId = String(this.env?.OPENAGI_WORKBENCH_USER_ID ?? "").trim();
    if (serviceKey && serviceUserId) {
      return { transport: "supabase", url, apiKey: serviceKey, accessToken: serviceKey, userId: serviceUserId };
    }

    throw new WorkbenchError("Workbench is not authenticated yet. Open Workbench with the OpenAGI Supervisor plugin enabled (it syncs auth automatically) or configure `~/.workbench/auth.json`.", 503);
  }

  get _isServerTransport() {
    return this._resolveEndpoint().transport === "server";
  }

  async serverReq(pathname, { method = "GET", query = {}, body = undefined, timeoutMs = this.timeoutMs, workspace = null } = {}) {
    const auth = await this.resolveAuth();
    const cleanPath = String(pathname ?? "").startsWith("/") ? String(pathname) : `/${pathname}`;
    const target = new URL(cleanPath, `${auth.url}/`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) target.searchParams.set(k, String(v));
    }
    const headers = {
      authorization: `Bearer ${auth.accessToken}`,
      accept: "application/json"
    };
    const ws = String(workspace ?? "").trim();
    if (ws) headers["x-workbench-workspace"] = ws;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this._fetchJson(target.toString(), { method, headers, body, timeoutMs });
    return { data: res.data, headers: res.headers, userId: auth.userId };
  }

  async listWorkspaces() {
    if (!this._isServerTransport) return [];
    const { data } = await this.serverReq("/workspaces");
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.workspaces)) return data.workspaces;
    return [];
  }

  async rest(tableOrRpc, { method = "GET", query = {}, body = undefined, prefer = null, single = false, rpc = false, timeoutMs = this.timeoutMs } = {}) {
    const execute = async (forceRefresh) => {
      const auth = await this.resolveAuth({ forceRefresh });
      const basePath = rpc ? `/rest/v1/rpc/${encodeURIComponent(tableOrRpc)}` : `/rest/v1/${tableOrRpc}`;
      const target = new URL(basePath, `${auth.url}/`);
      for (const [k, v] of Object.entries(query ?? {})) {
        if (v !== undefined && v !== null) target.searchParams.set(k, String(v));
      }
      const headers = {
        apikey: auth.apiKey,
        authorization: `Bearer ${auth.accessToken}`,
        accept: single ? "application/vnd.pgrst.object+json" : "application/json"
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (prefer) headers.prefer = prefer;
      else if (method === "POST" || method === "PATCH") headers.prefer = "return=representation";
      return { auth, res: await this._fetchJson(target.toString(), { method, headers, body, timeoutMs }) };
    };
    try {
      const { auth, res } = await execute(false);
      return { data: res.data, headers: res.headers, userId: auth.userId };
    } catch (err) {
      if (err instanceof WorkbenchError && err.status === 401 && this._readRunnerAuthRecord()?.session?.refresh_token) {
        const { auth, res } = await execute(true);
        return { data: res.data, headers: res.headers, userId: auth.userId };
      }
      throw err;
    }
  }

  // ---------- Directory & Resolution ----------

  async loadDirectory({ workspace = null } = {}) {
    const [benchesRes, profilesRes] = this._isServerTransport
      ? await Promise.all([
          this.serverReq("/benches", { workspace }),
          this.serverReq("/profiles", { workspace })
        ])
      : await Promise.all([
          this.rest("benches", { query: { select: "*", archived_at: "is.null", order: "position.asc" } }),
          this.rest("profiles", { query: { select: "*" } })
        ]);
    const benches = Array.isArray(benchesRes.data) ? benchesRes.data : [];
    const people = Array.isArray(profilesRes.data) ? profilesRes.data : [];
    const peopleById = new Map(people.map((p) => [p.id, p]));
    const benchesById = new Map(benches.map((b) => [b.id, b]));
    return {
      userId: benchesRes.userId,
      benches,
      people,
      bench: (id) => benchesById.get(id) ?? null,
      person: (id) => peopleById.get(id) ?? null,
      name: (id) => (id ? (peopleById.get(id)?.name ?? "someone") : "someone")
    };
  }

  findBench(dir, query) {
    if (!query) return undefined;
    const q = String(query).trim().toLowerCase();
    if (!q) return undefined;
    return dir.benches.find((b) =>
      String(b.slug ?? "").toLowerCase() === q
      || String(b.name ?? "").toLowerCase() === q
      || String(b.key ?? "").toLowerCase() === q
    ) ?? null;
  }

  findPerson(dir, query) {
    const q = String(query ?? "").trim().toLowerCase();
    if (!q) return null;
    return dir.people.find((p) => String(p.name ?? "").toLowerCase() === q)
      ?? dir.people.find((p) => String(p.name ?? "").toLowerCase().split(/\s+/)[0] === q)
      ?? dir.people.find((p) => String(p.name ?? "").toLowerCase().includes(q))
      ?? null;
  }

  async resolveItem(dir, { itemId = null, ref = null, bench = null, number = null, title = null } = {}) {
    if (this._isServerTransport) {
      if (itemId) {
        try {
          const { data: row } = await this.serverReq(`/items/${encodeURIComponent(itemId)}`);
          if (row) return row;
        } catch (err) {
          if (err instanceof WorkbenchError && err.status === 404) {
            throw new WorkbenchError(`No Workbench item with id ${itemId}.`, 404);
          }
          throw err;
        }
        throw new WorkbenchError(`No Workbench item with id ${itemId}.`, 404);
      }
      const parsedRef = [ref, title, bench].map((x) => (x ? parseWorkbenchRef(x) : null)).find(Boolean);
      if (parsedRef) {
        const b = dir.benches.find((x) => String(x.key ?? "").toUpperCase() === parsedRef.key);
        if (!b) {
          throw new WorkbenchError(`No bench with key ${parsedRef.key}. Available: ${dir.benches.map((x) => x.key).join(", ")}`, 404);
        }
        const { data } = await this.serverReq("/items", { query: { bench_id: b.id, number: parsedRef.item } });
        const row = (Array.isArray(data) ? data : []).find((i) => i.bench_id === b.id && Number(i.number) === parsedRef.item);
        if (!row) throw new WorkbenchError(`No item ${formatWorkbenchRef(b, parsedRef.item)}.`, 404);
        return row;
      }
      const b = this.findBench(dir, bench);
      if (b === null) {
        throw new WorkbenchError(`No bench "${bench}". Available: ${dir.benches.map((x) => `${x.name} (${x.key})`).join(", ")}`, 404);
      }
      if (!(number != null && Number.isInteger(Number(number))) && !title) {
        throw new WorkbenchError("Specify an item ref (e.g. BLD-14), itemId, bench+number, or title.", 400);
      }
      const { data } = await this.serverReq("/items", {
        query: {
          ...(b ? { bench_id: b.id } : {}),
          ...(number != null && Number.isInteger(Number(number)) ? { number: Number(number) } : {})
        }
      });
      const needle = title ? String(title).trim().toLowerCase() : null;
      const rows = (Array.isArray(data) ? data : [])
        .filter((i) => {
          if (b && i.bench_id !== b.id) return false;
          if (number != null && Number.isInteger(Number(number)) && Number(i.number) !== Number(number)) return false;
          if (needle && !String(i.title ?? "").toLowerCase().includes(needle)) return false;
          return true;
        })
        .slice(0, 6);
      if (!rows.length) throw new WorkbenchError("No matching Workbench item found.", 404);
      if (rows.length > 1) {
        const list = rows.map((i) => `${formatWorkbenchRef(dir.bench(i.bench_id), i.number)} "${i.title}"`).join("; ");
        throw new WorkbenchError(`Multiple items match — specify one: ${list}`, 409);
      }
      return rows[0];
    }
    if (itemId) {
      const { data } = await this.rest("items", { query: { select: "*", id: `eq.${itemId}`, limit: 1 } });
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new WorkbenchError(`No Workbench item with id ${itemId}.`, 404);
      return row;
    }
    const parsedRef = [ref, title, bench].map((x) => (x ? parseWorkbenchRef(x) : null)).find(Boolean);
    if (parsedRef) {
      const b = dir.benches.find((x) => String(x.key ?? "").toUpperCase() === parsedRef.key);
      if (!b) {
        throw new WorkbenchError(`No bench with key ${parsedRef.key}. Available: ${dir.benches.map((x) => x.key).join(", ")}`, 404);
      }
      const { data } = await this.rest("items", {
        query: { select: "*", bench_id: `eq.${b.id}`, number: `eq.${parsedRef.item}`, limit: 1 }
      });
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new WorkbenchError(`No item ${formatWorkbenchRef(b, parsedRef.item)}.`, 404);
      return row;
    }
    const b = this.findBench(dir, bench);
    if (b === null) {
      throw new WorkbenchError(`No bench "${bench}". Available: ${dir.benches.map((x) => `${x.name} (${x.key})`).join(", ")}`, 404);
    }
    const query = { select: "*", order: "updated_at.desc", limit: 6 };
    if (b) query.bench_id = `eq.${b.id}`;
    if (number != null && Number.isInteger(Number(number))) query.number = `eq.${Number(number)}`;
    else if (title) query.title = `ilike.*${String(title).trim()}*`;
    else throw new WorkbenchError("Specify an item ref (e.g. BLD-14), itemId, bench+number, or title.", 400);
    const { data } = await this.rest("items", { query });
    const rows = Array.isArray(data) ? data : [];
    if (!rows.length) throw new WorkbenchError("No matching Workbench item found.", 404);
    if (rows.length > 1) {
      const list = rows.map((i) => `${formatWorkbenchRef(dir.bench(i.bench_id), i.number)} "${i.title}"`).join("; ");
      throw new WorkbenchError(`Multiple items match — specify one: ${list}`, 409);
    }
    return rows[0];
  }

  // ---------- Reads ----------

  async overview() {
    const dir = await this.loadDirectory();
    const [itemsRes, liveSessionsRes, inboxRes, runnersRes] = this._isServerTransport
      ? await Promise.all([
          this.serverReq("/items"),
          this.serverReq("/sessions/query", {
            method: "POST",
            body: { scope: "item", statuses: ["working", "waiting", "error"], limit: 60 }
          }),
          this.serverReq("/inbox", { query: { with_done: false, limit: 50 } }),
          this.serverReq("/runners", { query: { user_id: dir.userId, limit: 5 } }).catch(() => ({ data: [] }))
        ])
      : await Promise.all([
          this.rest("items", { query: { select: "*", order: "updated_at.desc", limit: 200 } }),
          this.rest("sessions", { query: { select: "*", scope: "eq.item", status: "in.(working,waiting,error)", order: "updated_at.desc", limit: 60 } }),
          this.rest("inbox_items", { query: { select: "*", user_id: `eq.${dir.userId}`, status: "eq.open", order: "created_at.desc", limit: 50 } }),
          this.rest("runners", { query: { select: "id,name,platform,version,started_at,last_seen,paused,active", user_id: `eq.${dir.userId}`, order: "last_seen.desc", limit: 5 } }).catch(() => ({ data: [] }))
        ]);
    const items = Array.isArray(itemsRes.data) ? itemsRes.data : [];
    const itemsById = new Map(items.map((i) => [i.id, i]));
    const liveSessions = Array.isArray(liveSessionsRes.data) ? liveSessionsRes.data : [];
    const openDecisions = Array.isArray(inboxRes.data) ? inboxRes.data : [];
    const runners = Array.isArray(runnersRes.data) ? runnersRes.data : [];
    const nowMs = this.now();

    return {
      userId: dir.userId,
      userName: dir.name(dir.userId),
      benches: dir.benches.map((b) => {
        const pack = packMeta(b.pack);
        const mine = items.filter((i) => i.bench_id === b.id);
        const byStage = {};
        for (const it of mine) byStage[it.stage] = (byStage[it.stage] ?? 0) + 1;
        return {
          id: b.id,
          slug: b.slug,
          key: b.key,
          name: b.name,
          pack: b.pack,
          repoUrl: b.repo_url ?? null,
          totalItems: mine.length,
          byStage,
          stages: pack.stages
        };
      }),
      activeSessions: liveSessions.map((s) => {
        const it = itemsById.get(s.item_id) ?? null;
        const b = it ? dir.bench(it.bench_id) : null;
        return {
          key: `workbench:${s.id}`,
          sessionId: s.id,
          title: s.title,
          status: s.status,
          agentRole: s.agent_role,
          owner: dir.name(s.owner_id),
          isMine: s.owner_id === dir.userId,
          itemRef: it ? formatWorkbenchRef(b, it.number) : null,
          itemTitle: it?.title ?? null,
          bench: b?.name ?? null,
          branch: s.branch ?? null,
          statusNote: s.status_note ?? null,
          updatedAt: s.updated_at,
          updatedAgo: formatAgo(s.updated_at, nowMs)
        };
      }),
      openDecisionsCount: openDecisions.length,
      openDecisions: openDecisions.slice(0, 15).map((d) => {
        const it = itemsById.get(d.item_id) ?? null;
        const b = it ? dir.bench(it.bench_id) : null;
        return {
          id: d.id,
          kind: d.kind,
          title: d.title,
          sessionId: d.session_id ?? null,
          threadKey: d.session_id ? `workbench:${d.session_id}` : null,
          itemRef: it ? formatWorkbenchRef(b, it.number) : null,
          itemTitle: it?.title ?? null,
          options: (d.body?.options ?? []).map((o) => o?.label).filter(Boolean),
          context: typeof d.body?.context === "string" ? d.body.context.slice(0, 300) : null,
          createdAt: d.created_at
        };
      }),
      runners: runners.map((r) => ({
        ...r,
        online: Date.parse(r.last_seen ?? "") > nowMs - 60_000
      }))
    };
  }

  async listItems({ bench = null, stage = null, owner = null, query = null, initiative = null, limit = 30 } = {}) {
    const dir = await this.loadDirectory();
    const b = this.findBench(dir, bench);
    if (b === null) {
      throw new WorkbenchError(`No bench "${bench}". Available: ${dir.benches.map((x) => `${x.name} (${x.key})`).join(", ")}`, 404);
    }
    const maxLimit = Math.min(100, Math.max(1, Number(limit) || 30));
    let rows;
    if (this._isServerTransport) {
      const ownerPerson = owner ? this.findPerson(dir, owner) : null;
      if (owner && !ownerPerson) throw new WorkbenchError(`No person named "${owner}".`, 404);
      const { data } = await this.serverReq("/items", { query: b ? { bench_id: b.id } : {} });
      const stageNeedle = stage ? String(stage).trim().toLowerCase() : null;
      const qNeedle = query ? String(query).trim().toLowerCase() : null;
      rows = (Array.isArray(data) ? data : [])
        .filter((i) => {
          if (b && i.bench_id !== b.id) return false;
          if (stageNeedle && String(i.stage ?? "").toLowerCase() !== stageNeedle) return false;
          if (ownerPerson && i.owner_id !== ownerPerson.id) return false;
          if (qNeedle && !String(i.title ?? "").toLowerCase().includes(qNeedle)) return false;
          return true;
        })
        .sort((a, c) => String(c.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))
        .slice(0, maxLimit);
    } else {
      const q = { select: "*", order: "updated_at.desc", limit: maxLimit };
      if (b) q.bench_id = `eq.${b.id}`;
      if (stage) q.stage = `ilike.${String(stage).trim()}`;
      if (query) q.title = `ilike.*${String(query).trim()}*`;
      if (owner) {
        const p = this.findPerson(dir, owner);
        if (!p) throw new WorkbenchError(`No person named "${owner}".`, 404);
        q.owner_id = `eq.${p.id}`;
      }
      if (initiative) {
        const { data: inits } = await this.rest("initiatives", {
          query: { select: "id,name,bench_id", archived_at: "is.null" }
        });
        const needle = String(initiative).trim().toLowerCase();
        const match = (inits ?? []).find((x) => String(x.name ?? "").toLowerCase() === needle)
          ?? (inits ?? []).find((x) => String(x.name ?? "").toLowerCase().includes(needle));
        if (!match) throw new WorkbenchError(`No initiative matching "${initiative}".`, 404);
        q.initiative_id = `eq.${match.id}`;
      }
      const { data } = await this.rest("items", { query: q });
      rows = Array.isArray(data) ? data : [];
    }
    const nowMs = this.now();
    return {
      count: rows.length,
      items: rows.map((i) => {
        const bx = dir.bench(i.bench_id);
        return {
          id: i.id,
          ref: formatWorkbenchRef(bx, i.number),
          number: i.number,
          bench: bx?.name ?? null,
          benchSlug: bx?.slug ?? null,
          benchKey: bx?.key ?? null,
          title: i.title,
          type: i.type,
          stage: i.stage,
          owner: dir.name(i.owner_id),
          branch: i.branch ?? null,
          repoUrl: i.repo_url ?? bx?.repo_url ?? null,
          leadSessionId: i.lead_session_id ?? null,
          updatedAt: i.updated_at,
          updatedAgo: formatAgo(i.updated_at, nowMs)
        };
      })
    };
  }

  async getItem(target = {}) {
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, target);
    const bench = dir.bench(item.bench_id);
    const pack = packMeta(bench?.pack);
    const [membersRes, sessionsRes, artifactsRes, tasksRes, eventsRes] = this._isServerTransport
      ? await Promise.all([
          this.serverReq(`/items/${encodeURIComponent(item.id)}/members`).catch(() => ({ data: [] })),
          this.serverReq("/sessions/query", { method: "POST", body: { item_id: item.id, limit: 20 } }),
          this.serverReq(`/items/${encodeURIComponent(item.id)}/artifacts`).catch(() => ({ data: [] })),
          Promise.resolve({ data: [] }),
          this.serverReq("/events", { query: { item_id: item.id, filter: "all", limit: 20 } }).catch(() => ({ data: [] }))
        ])
      : await Promise.all([
          this.rest("item_members", { query: { select: "*", item_id: `eq.${item.id}` } }),
          this.rest("sessions", { query: { select: "*", item_id: `eq.${item.id}`, order: "updated_at.desc", limit: 20 } }),
          this.rest("artifacts", { query: { select: "*", item_id: `eq.${item.id}` } }),
          this.rest("tasks", { query: { select: "*", item_id: `eq.${item.id}`, order: "number.asc", limit: 80 } }).catch(() => ({ data: [] })),
          this.rest("events", { query: { select: "*", item_id: `eq.${item.id}`, order: "created_at.desc", limit: 20 } })
        ]);
    const artifacts = Array.isArray(artifactsRes.data) ? artifactsRes.data : [];
    const mainPage = artifacts.find((a) => a.is_main) ?? null;
    const bodyMd = String(mainPage?.body_md ?? "");
    return {
      id: item.id,
      ref: formatWorkbenchRef(bench, item.number),
      number: item.number,
      bench: bench?.name ?? null,
      benchSlug: bench?.slug ?? null,
      title: item.title,
      type: item.type,
      stage: item.stage,
      stages: pack.stages,
      owner: dir.name(item.owner_id),
      branch: item.branch ?? null,
      repoUrl: item.repo_url ?? bench?.repo_url ?? null,
      leadSessionId: item.lead_session_id ?? null,
      members: (membersRes.data ?? []).map((m) => ({ name: dir.name(m.user_id), userId: m.user_id, role: m.role })),
      sessions: (sessionsRes.data ?? []).map((s) => ({
        key: `workbench:${s.id}`,
        sessionId: s.id,
        title: s.title,
        agentRole: s.agent_role,
        status: s.status,
        owner: dir.name(s.owner_id),
        isMine: s.owner_id === dir.userId,
        branch: s.branch ?? null,
        ahead: s.ahead ?? 0,
        dirty: s.dirty ?? 0,
        statusNote: s.status_note ?? null,
        draftChanged: s.draft_changed ?? [],
        updatedAt: s.updated_at
      })),
      artifacts: artifacts.filter((a) => !a.is_main).map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        status: a.status ?? null,
        url: a.url ?? null,
        version: a.version
      })),
      tasks: (tasksRes.data ?? []).map((t) => ({
        id: t.id,
        number: t.number,
        ref: `T${t.number}`,
        text: t.text,
        status: t.status,
        agent: t.agent ?? null,
        assignee: t.assignee_id ? dir.name(t.assignee_id) : null,
        sessionId: t.session_id ?? null
      })),
      page: mainPage ? {
        id: mainPage.id,
        title: mainPage.title,
        version: mainPage.version,
        updatedAt: mainPage.updated_at,
        body: bodyMd.length > 8000 ? `${bodyMd.slice(0, 8000)}\n… (${bodyMd.length - 8000} more chars)` : bodyMd
      } : null,
      recentEvents: (eventsRes.data ?? []).map((e) => ({
        id: e.id,
        kind: e.kind,
        actor: e.actor_type === "user" ? dir.name(e.actor_id) : e.actor_type,
        summary: e.summary,
        createdAt: e.created_at
      }))
    };
  }

  async listSessions({ bench = null, itemId = null, status = null, onlyMine = false, limit = 60, workspace = null } = {}) {
    const dir = await this.loadDirectory({ workspace });
    const maxLimit = Math.min(200, Math.max(1, Number(limit) || 60));
    let sessions = [];
    let items = [];
    let prArtifacts = [];
    if (this._isServerTransport) {
      const q = { scope: "item", limit: maxLimit };
      if (itemId) q.item_id = itemId;
      if (status) q.statuses = Array.isArray(status) ? status.map((s) => String(s).trim()) : [String(status).trim()];
      if (onlyMine) q.owner_id = dir.userId;
      const { data: sessionsRaw } = await this.serverReq("/sessions/query", { method: "POST", body: q, workspace });
      sessions = Array.isArray(sessionsRaw) ? sessionsRaw : [];
      if (sessions.length) {
        const itemIds = [...new Set(sessions.map((s) => s.item_id).filter(Boolean))];
        const [itemsRes, ...prLists] = await Promise.all([
          this.serverReq("/items", { workspace }).catch(() => ({ data: [] })),
          ...itemIds.slice(0, 30).map((id) =>
            this.serverReq(`/items/${encodeURIComponent(id)}/artifacts`, { query: { kind: "git.pr" }, workspace })
              .then((r) => (Array.isArray(r.data) ? r.data : []))
              .catch(() => [])
          )
        ]);
        items = Array.isArray(itemsRes.data) ? itemsRes.data : [];
        prArtifacts = prLists.flat();
      }
    } else {
      const q = {
        select: "*",
        scope: "eq.item",
        order: "updated_at.desc",
        limit: maxLimit
      };
      if (itemId) q.item_id = `eq.${itemId}`;
      if (status) q.status = `eq.${String(status).trim()}`;
      if (onlyMine) q.owner_id = `eq.${dir.userId}`;
      const { data: sessionsRaw } = await this.rest("sessions", { query: q });
      sessions = Array.isArray(sessionsRaw) ? sessionsRaw : [];
      const itemIds = [...new Set(sessions.map((s) => s.item_id).filter(Boolean))];
      if (itemIds.length) {
        const inClause = `in.(${itemIds.join(",")})`;
        const [itemsRes, prRes] = await Promise.all([
          this.rest("items", { query: { select: "*", id: inClause } }),
          this.rest("artifacts", { query: { select: "id,item_id,kind,title,status,url,meta", item_id: inClause, kind: "eq.git.pr" } }).catch(() => ({ data: [] }))
        ]);
        items = Array.isArray(itemsRes.data) ? itemsRes.data : [];
        prArtifacts = Array.isArray(prRes.data) ? prRes.data : [];
      }
    }
    const itemsById = new Map(items.map((i) => [i.id, i]));
    const prByItem = new Map();
    for (const a of prArtifacts) {
      if (!prByItem.has(a.item_id)) prByItem.set(a.item_id, a);
    }
    const benchFilter = this.findBench(dir, bench);
    const filtered = benchFilter
      ? sessions.filter((s) => itemsById.get(s.item_id)?.bench_id === benchFilter.id)
      : sessions;
    return {
      userId: dir.userId,
      dir,
      itemsById,
      prByItem,
      sessions: filtered
    };
  }

  async readSession(sessionId, { limit = 30, workspace = null } = {}) {
    const cleanId = String(sessionId ?? "").replace(/^workbench:/, "").trim();
    if (!cleanId) throw new WorkbenchError("Session id is required.", 400);
    const dir = await this.loadDirectory({ workspace });
    const maxLimit = Math.min(80, Math.max(1, Number(limit) || 30));
    let session = null;
    let item = null;
    let rows = [];
    let jobsList = [];
    let openInboxRows = [];

    if (this._isServerTransport) {
      const [sessionRes, messagesRes, inboxRes] = await Promise.all([
        this.serverReq(`/sessions/${encodeURIComponent(cleanId)}`, { workspace }).catch((err) => {
          if (err instanceof WorkbenchError && err.status === 404) return { data: null };
          throw err;
        }),
        this.serverReq(`/sessions/${encodeURIComponent(cleanId)}/messages`, {
          query: {
            kinds: "text,plan,card,page_edit,git,approval,decision,notice",
            limit: maxLimit
          },
          workspace
        }).catch(() => ({ data: { messages: [] } })),
        this.serverReq("/inbox", { query: { with_done: false, limit: 20 }, workspace }).catch(() => ({ data: [] }))
      ]);
      session = sessionRes.data;
      if (!session) throw new WorkbenchError(`Workbench session "${cleanId}" not found.`, 404);
      if (session.item_id) {
        item = (await this.serverReq(`/items/${encodeURIComponent(session.item_id)}`, { workspace }).catch(() => ({ data: null }))).data;
      }
      // workbench-server returns messages oldest-first already.
      rows = Array.isArray(messagesRes.data?.messages) ? messagesRes.data.messages : [];
      openInboxRows = (Array.isArray(inboxRes.data) ? inboxRes.data : []).filter((d) => d.session_id === session.id);
    } else {
      const [sessionRes, messagesRes, jobsRes, inboxRes] = await Promise.all([
        this.rest("sessions", { query: { select: "*", id: `eq.${cleanId}`, limit: 1 } }),
        this.rest("messages", {
          query: {
            select: "*",
            session_id: `eq.${cleanId}`,
            kind: "in.(text,plan,card,page_edit,git,approval,decision,notice)",
            order: "created_at.desc",
            limit: maxLimit
          }
        }),
        this.rest("jobs", { query: { select: "*", session_id: `eq.${cleanId}`, order: "started_at.desc", limit: 10 } }).catch(() => ({ data: [] })),
        this.rest("inbox_items", { query: { select: "*", session_id: `eq.${cleanId}`, status: "eq.open", order: "created_at.desc", limit: 10 } }).catch(() => ({ data: [] }))
      ]);
      session = Array.isArray(sessionRes.data) ? sessionRes.data[0] : sessionRes.data;
      if (!session) throw new WorkbenchError(`Workbench session "${cleanId}" not found.`, 404);
      if (session.item_id) {
        const itemRes = await this.rest("items", { query: { select: "*", id: `eq.${session.item_id}`, limit: 1 } }).catch(() => ({ data: [] }));
        item = Array.isArray(itemRes.data) ? itemRes.data[0] : itemRes.data;
      }
      rows = (Array.isArray(messagesRes.data) ? messagesRes.data : []).slice().reverse();
      jobsList = jobsRes.data ?? [];
      openInboxRows = inboxRes.data ?? [];
    }
    const bench = item ? dir.bench(item.bench_id) : null;
    const messages = rows.map((m) => {
      const b = m.body && typeof m.body === "object" ? m.body : {};
      let text = "";
      if (m.kind === "plan" && Array.isArray(b.steps)) {
        text = `Plan: ${b.steps.map((st) => `[${st.status}] ${st.text}`).join("; ")}`;
      } else if (m.kind === "page_edit") {
        text = `Edited "${b.section ?? "page"}": ${b.why ?? ""}`;
      } else if (m.kind === "card" || m.kind === "approval" || m.kind === "decision") {
        text = String(b.title ?? b.question ?? b.summary ?? b.text ?? m.kind);
      } else if (m.kind === "git") {
        text = String(b.message ?? b.action ?? "git event");
      } else {
        text = String(b.text ?? b.message ?? "");
      }
      return {
        id: m.id,
        role: m.author_type === "agent" ? "assistant" : m.author_type === "system" ? "system" : "user",
        author: m.author_type === "agent" ? "Agent" : m.author_type === "system" ? "System" : dir.name(m.author_id),
        kind: m.kind,
        delivered: m.delivered,
        text: text.slice(0, 3000),
        at: m.created_at
      };
    });
    return {
      key: `workbench:${session.id}`,
      sessionId: session.id,
      title: session.title,
      status: session.status,
      agentRole: session.agent_role,
      owner: dir.name(session.owner_id),
      isMine: session.owner_id === dir.userId,
      bench: bench?.name ?? null,
      benchSlug: bench?.slug ?? null,
      itemRef: item ? formatWorkbenchRef(bench, item.number) : null,
      itemTitle: item?.title ?? null,
      itemId: item?.id ?? null,
      branch: session.branch ?? null,
      ahead: session.ahead ?? 0,
      dirty: session.dirty ?? 0,
      statusNote: session.status_note ?? null,
      draftChanged: session.draft_changed ?? [],
      waitingOn: session.waiting_on ?? null,
      updatedAt: session.updated_at,
      openDecisions: openInboxRows.map((d) => ({
        id: d.id,
        kind: d.kind,
        title: d.title,
        options: (d.body?.options ?? []).map((o) => o?.label).filter(Boolean),
        context: d.body?.context ?? null
      })),
      jobs: jobsList.map((j) => ({
        id: j.id,
        label: j.label,
        command: j.command,
        status: j.status,
        exitCode: j.exit_code,
        tail: String(j.tail ?? "").slice(-800)
      })),
      messages
    };
  }

  async listDecisions({ includeDone = false, limit = 30 } = {}) {
    const dir = await this.loadDirectory();
    const maxLimit = Math.min(60, Math.max(1, Number(limit) || 30));
    let rows = [];
    let itemsById = new Map();
    if (this._isServerTransport) {
      const { data } = await this.serverReq("/inbox", {
        query: { with_done: Boolean(includeDone), limit: maxLimit }
      });
      rows = Array.isArray(data) ? data : [];
      if (rows.some((r) => r.item_id)) {
        const { data: items } = await this.serverReq("/items").catch(() => ({ data: [] }));
        itemsById = new Map((Array.isArray(items) ? items : []).map((i) => [i.id, i]));
      }
    } else {
      const q = {
        select: "*",
        user_id: `eq.${dir.userId}`,
        order: "created_at.desc",
        limit: maxLimit
      };
      if (!includeDone) q.status = "eq.open";
      const { data } = await this.rest("inbox_items", { query: q });
      rows = Array.isArray(data) ? data : [];
      const itemIds = [...new Set(rows.map((r) => r.item_id).filter(Boolean))];
      if (itemIds.length) {
        const { data: items } = await this.rest("items", { query: { select: "*", id: `in.(${itemIds.join(",")})` } });
        itemsById = new Map((items ?? []).map((i) => [i.id, i]));
      }
    }
    return {
      count: rows.length,
      decisions: rows.map((r) => {
        const it = itemsById.get(r.item_id) ?? null;
        const b = it ? dir.bench(it.bench_id) : null;
        return {
          id: r.id,
          kind: r.kind,
          status: r.status,
          title: r.title,
          choice: r.body?.choice ?? null,
          context: typeof r.body?.context === "string" ? r.body.context.slice(0, 600) : null,
          options: (r.body?.options ?? []).map((o) => ({ label: o?.label, ...(o?.cost ? { cost: o.cost } : {}) })).filter((o) => o.label),
          sessionId: r.session_id ?? null,
          threadKey: r.session_id ? `workbench:${r.session_id}` : null,
          itemRef: it ? formatWorkbenchRef(b, it.number) : null,
          itemTitle: it?.title ?? null,
          bench: b?.name ?? null,
          createdAt: r.created_at
        };
      })
    };
  }

  async readTimeline(target = {}, { limit = 40 } = {}) {
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, target);
    const bench = dir.bench(item.bench_id);
    const maxLimit = Math.min(80, Math.max(5, Number(limit) || 40));
    const { data } = this._isServerTransport
      ? await this.serverReq("/events", {
          query: { item_id: item.id, filter: "all", limit: maxLimit }
        })
      : await this.rest("events", {
          query: {
            select: "*",
            item_id: `eq.${item.id}`,
            order: "created_at.desc",
            limit: maxLimit
          }
        });
    const rows = (Array.isArray(data) ? data : []).slice().reverse();
    return {
      itemId: item.id,
      itemRef: formatWorkbenchRef(bench, item.number),
      title: item.title,
      events: rows.map((e) => ({
        id: e.id,
        parentId: e.parent_id ?? null,
        kind: e.kind,
        actor: e.actor_type === "user" ? dir.name(e.actor_id) : e.actor_type,
        sessionId: e.session_id ?? null,
        text: e.payload?.text ?? e.summary ?? "",
        ask: Boolean(e.payload?.ask),
        pinned: Boolean(e.payload?.pinned),
        createdAt: e.created_at
      }))
    };
  }

  async listTasks(target = {}) {
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, target);
    const bench = dir.bench(item.bench_id);
    if (this._isServerTransport) {
      return {
        itemId: item.id,
        itemRef: formatWorkbenchRef(bench, item.number),
        title: item.title,
        lists: [],
        tasks: []
      };
    }
    const [listsRes, tasksRes] = await Promise.all([
      this.rest("artifacts", { query: { select: "id,title", item_id: `eq.${item.id}`, kind: "eq.tasks" } }).catch(() => ({ data: [] })),
      this.rest("tasks", { query: { select: "*", item_id: `eq.${item.id}`, order: "number.asc", limit: 150 } })
    ]);
    const listTitleById = new Map((listsRes.data ?? []).map((l) => [l.id, l.title]));
    return {
      itemId: item.id,
      itemRef: formatWorkbenchRef(bench, item.number),
      title: item.title,
      lists: (listsRes.data ?? []).map((l) => ({ id: l.id, title: l.title })),
      tasks: (tasksRes.data ?? []).map((t) => ({
        id: t.id,
        number: t.number,
        ref: `T${t.number}`,
        list: listTitleById.get(t.list_id) ?? null,
        text: t.text,
        description: t.description ?? null,
        status: t.status,
        agent: t.agent ?? null,
        assignee: t.assignee_id ? dir.name(t.assignee_id) : null,
        sessionId: t.session_id ?? null,
        threadKey: t.session_id ? `workbench:${t.session_id}` : null
      }))
    };
  }

  async listInitiatives({ bench = null } = {}) {
    if (this._isServerTransport) {
      return { count: 0, initiatives: [] };
    }
    const dir = await this.loadDirectory();
    const b = this.findBench(dir, bench);
    if (b === null) throw new WorkbenchError(`No bench "${bench}".`, 404);
    const q = { select: "*", archived_at: "is.null", order: "position.asc" };
    if (b) q.bench_id = `eq.${b.id}`;
    const { data } = await this.rest("initiatives", { query: q });
    const list = Array.isArray(data) ? data : [];
    let items = [];
    if (list.length) {
      const { data: its } = await this.rest("items", {
        query: { select: "*", initiative_id: `in.(${list.map((x) => x.id).join(",")})` }
      });
      items = Array.isArray(its) ? its : [];
    }
    return {
      count: list.length,
      initiatives: list.map((init) => {
        const bx = dir.bench(init.bench_id);
        const pack = packMeta(bx?.pack);
        const mine = items.filter((i) => i.initiative_id === init.id);
        const doneStage = pack.stages[pack.stages.length - 1];
        return {
          id: init.id,
          name: init.name,
          goal: init.goal ?? null,
          bench: bx?.name ?? null,
          doneCount: mine.filter((i) => i.stage === doneStage).length,
          totalCount: mine.length,
          items: mine.map((i) => ({
            id: i.id,
            ref: formatWorkbenchRef(bx, i.number),
            title: i.title,
            stage: i.stage
          }))
        };
      })
    };
  }

  async listSchedules({ bench = null } = {}) {
    if (this._isServerTransport) {
      return { count: 0, schedules: [] };
    }
    const dir = await this.loadDirectory();
    const b = this.findBench(dir, bench);
    if (b === null) throw new WorkbenchError(`No bench "${bench}".`, 404);
    const q = { select: "*", order: "updated_at.desc", limit: 60 };
    if (b) q.bench_id = `eq.${b.id}`;
    const { data } = await this.rest("schedules", { query: q });
    return {
      count: (data ?? []).length,
      schedules: (data ?? []).map((s) => ({
        id: s.id,
        title: s.title,
        bench: dir.bench(s.bench_id)?.name ?? null,
        itemId: s.item_id ?? null,
        owner: dir.name(s.owner_id),
        everyMinutes: s.every_minutes,
        enabled: Boolean(s.enabled),
        nextRunAt: s.next_run_at,
        lastRunAt: s.last_run_at,
        lastSessionId: s.last_session_id ?? null,
        prompt: String(s.prompt ?? "").slice(0, 300)
      }))
    };
  }

  async listRunners() {
    const auth = await this.resolveAuth();
    const { data } = this._isServerTransport
      ? await this.serverReq("/runners", { query: { user_id: auth.userId, limit: 10 } })
      : await this.rest("runners", {
          query: { select: "id,name,platform,version,started_at,last_seen,paused,active", user_id: `eq.${auth.userId}`, order: "last_seen.desc", limit: 10 }
        });
    const nowMs = this.now();
    return {
      runners: (data ?? []).map((r) => ({
        ...r,
        online: Date.parse(r.last_seen ?? "") > nowMs - 60_000
      }))
    };
  }

  // ---------- Actions ----------

  async sendMessage(sessionId, text, { via = "openagi-supervisor", confirmDelivery = true, confirmMs = 4500, workspace = null } = {}) {
    const cleanId = String(sessionId ?? "").replace(/^workbench:/, "").trim();
    const cleanText = String(text ?? "").trim();
    if (!cleanId) throw new WorkbenchError("Session id is required.", 400);
    if (!cleanText) throw new WorkbenchError("Message text cannot be empty.", 400);
    const dir = await this.loadDirectory({ workspace });
    let session = null;
    let msg = null;
    if (this._isServerTransport) {
      const sRes = await this.serverReq(`/sessions/${encodeURIComponent(cleanId)}`, { workspace }).catch((err) => {
        if (err instanceof WorkbenchError && err.status === 404) return { data: null };
        throw err;
      });
      session = sRes.data;
    } else {
      const { data: rows } = await this.rest("sessions", { query: { select: "*", id: `eq.${cleanId}`, limit: 1 } });
      session = Array.isArray(rows) ? rows[0] : rows;
    }
    if (!session || session.scope !== "item") {
      throw new WorkbenchError(`Workbench session "${cleanId}" not found.`, 404);
    }
    if (session.owner_id !== dir.userId) {
      throw new WorkbenchError(`That Workbench session belongs to ${dir.name(session.owner_id)}; only the session owner can message it.`, 403);
    }
    if (this._isServerTransport) {
      const { data: inserted } = await this.serverReq(`/sessions/${encodeURIComponent(session.id)}/messages`, {
        method: "POST",
        workspace,
        body: {
          author_type: "user",
          author_id: dir.userId,
          kind: "text",
          body: { text: cleanText, via },
          delivered: false
        }
      });
      msg = inserted;
    } else {
      const { data: inserted } = await this.rest("messages", {
        method: "POST",
        body: {
          session_id: session.id,
          author_type: "user",
          author_id: dir.userId,
          kind: "text",
          body: { text: cleanText, via },
          delivered: false
        }
      });
      msg = Array.isArray(inserted) ? inserted[0] : inserted;
    }
    let delivered = Boolean(msg?.delivered);
    let sessionStatus = session.status;
    if (confirmDelivery && msg?.id && confirmMs > 0) {
      const deadline = Date.now() + confirmMs;
      while (Date.now() < deadline && !delivered) {
        await new Promise((r) => setTimeout(r, 450));
        const [mRow, sRow] = this._isServerTransport
          ? await Promise.all([
              this.serverReq(`/messages/${encodeURIComponent(msg.id)}`, { workspace }).then((r) => r.data).catch(() => null),
              this.serverReq(`/sessions/${encodeURIComponent(session.id)}`, { workspace }).then((r) => r.data).catch(() => null)
            ])
          : await Promise.all([
              this.rest("messages", { query: { select: "id,delivered", id: `eq.${msg.id}`, limit: 1 } })
                .then((r) => (Array.isArray(r.data) ? r.data[0] : r.data))
                .catch(() => null),
              this.rest("sessions", { query: { select: "id,status", id: `eq.${session.id}`, limit: 1 } })
                .then((r) => (Array.isArray(r.data) ? r.data[0] : r.data))
                .catch(() => null)
            ]);
        if (mRow?.delivered) delivered = true;
        if (sRow?.status) sessionStatus = sRow.status;
        if (delivered || sessionStatus === "working") break;
      }
    }
    return {
      ok: true,
      key: `workbench:${session.id}`,
      sessionId: session.id,
      sessionTitle: session.title,
      messageId: msg?.id ?? null,
      delivered,
      sessionStatus,
      detail: delivered
        ? `Delivered to Workbench session "${session.title}" (runner picked it up).`
        : `Queued on Workbench session "${session.title}" (runs on your Workbench app or remote runner).`
    };
  }

  async startSession({ itemId = null, ref = null, bench = null, number = null, title = null, message = "", agent = null, sessionTitle = null } = {}) {
    const cleanMessage = String(message ?? "").trim();
    if (!cleanMessage) throw new WorkbenchError("Provide an opening message/brief for the Workbench session.", 400);
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, { itemId, ref, bench, number, title });
    const b = dir.bench(item.bench_id);
    const pack = packMeta(b?.pack);
    const chosen = agent
      ? pack.agents.find((a) => a.name.toLowerCase() === String(agent).trim().toLowerCase() || a.id === String(agent).trim().toLowerCase())
      : pack.agents.find((a) => a.id === pack.defaultAgent) ?? pack.agents[0];
    if (!chosen) {
      throw new WorkbenchError(`Unknown Workbench agent "${agent}". Available: ${pack.agents.map((a) => a.name).join(", ")}`, 400);
    }
    let page = null;
    if (this._isServerTransport) {
      const { data: arts } = await this.serverReq(`/items/${encodeURIComponent(item.id)}/artifacts`).catch(() => ({ data: [] }));
      page = (Array.isArray(arts) ? arts : []).find((a) => a.is_main) ?? null;
    } else {
      const { data: pages } = await this.rest("artifacts", {
        query: { select: "id,version", item_id: `eq.${item.id}`, is_main: "eq.true", limit: 1 }
      });
      page = Array.isArray(pages) ? pages[0] : pages;
    }
    const me = dir.person(dir.userId);
    const handle = String(me?.github_login ?? me?.name ?? "me").toLowerCase().replace(/[^a-z0-9]+/g, "-") || "me";
    const short = Math.random().toString(36).slice(2, 6);
    const sessionPayload = {
      item_id: item.id,
      owner_id: dir.userId,
      agent_role: chosen.id,
      title: String(sessionTitle ?? "").trim() || "Untitled",
      target_artifact_id: page?.id ?? null,
      base_page_version: page?.version ?? null,
      branch: item.branch ? `${item.branch}--${handle}-${short}` : null
    };
    const { data: created } = this._isServerTransport
      ? await this.serverReq("/sessions", { method: "POST", body: sessionPayload })
      : await this.rest("sessions", { method: "POST", body: sessionPayload });
    const session = Array.isArray(created) ? created[0] : created;
    if (!session?.id) throw new WorkbenchError("Failed to create Workbench session.", 500);
    const sent = await this.sendMessage(session.id, cleanMessage, { confirmDelivery: true, confirmMs: 3000 });
    return {
      ok: true,
      key: `workbench:${session.id}`,
      sessionId: session.id,
      agent: chosen.name,
      itemRef: formatWorkbenchRef(b, item.number),
      itemTitle: item.title,
      branch: session.branch ?? null,
      delivered: sent.delivered,
      detail: `Started ${chosen.name} session on ${formatWorkbenchRef(b, item.number)} "${item.title}" [workbench:${session.id}].`
    };
  }

  async answerDecision({ id, choice, workspace = null }) {
    const cleanId = String(id ?? "").trim();
    const cleanChoice = String(choice ?? "").trim();
    if (!cleanId) throw new WorkbenchError("Decision inbox id is required.", 400);
    const auth = await this.resolveAuth();
    let row = null;
    if (this._isServerTransport) {
      const { data } = await this.serverReq(`/inbox/${encodeURIComponent(cleanId)}`, { workspace }).catch((err) => {
        if (err instanceof WorkbenchError && err.status === 404) return { data: null };
        throw err;
      });
      row = data;
    } else {
      const { data: rows } = await this.rest("inbox_items", {
        query: { select: "*", id: `eq.${cleanId}`, user_id: `eq.${auth.userId}`, limit: 1 }
      });
      row = Array.isArray(rows) ? rows[0] : rows;
    }
    if (!row) throw new WorkbenchError(`No decision "${cleanId}" in your Workbench inbox.`, 404);
    if (row.status !== "open") {
      return { ok: true, alreadyAnswered: true, id: row.id, title: row.title, choice: row.body?.choice ?? "done" };
    }
    const options = (row.body?.options ?? []).map((o) => (typeof o === "string" ? o : o?.label)).filter(Boolean);
    const pick = options.length
      ? (options.find((o) => o === cleanChoice) ?? options.find((o) => o.toLowerCase() === cleanChoice.toLowerCase()))
      : (cleanChoice || "done");
    if (options.length && !pick) {
      throw new WorkbenchError(`Choice "${cleanChoice}" does not match offered options: ${options.join(" | ")}`, 400);
    }
    if (this._isServerTransport) {
      await this.serverReq(`/inbox/${encodeURIComponent(row.id)}/resolve`, {
        method: "POST",
        workspace,
        body: { choice: pick ?? cleanChoice }
      });
    } else {
      await this.rest("inbox_items", {
        method: "PATCH",
        query: { id: `eq.${row.id}` },
        body: { status: "done", body: { ...(row.body ?? {}), choice: pick ?? cleanChoice } }
      });
    }
    return {
      ok: true,
      id: row.id,
      title: row.title,
      choice: pick ?? cleanChoice,
      sessionId: row.session_id ?? null,
      detail: `Answered Workbench decision "${row.title}": ${pick ?? cleanChoice}.`
    };
  }

  async postTimeline({ itemId = null, ref = null, bench = null, number = null, title = null, text, replyTo = null, ask = false } = {}) {
    const cleanText = String(text ?? "").trim();
    if (cleanText.length < 2) throw new WorkbenchError("Timeline message text is required.", 400);
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, { itemId, ref, bench, number, title });
    const b = dir.bench(item.bench_id);
    const eventBody = {
      item_id: item.id,
      parent_id: replyTo || null,
      actor_type: "user",
      actor_id: dir.userId,
      kind: replyTo ? "reply" : "post",
      summary: cleanText,
      payload: { text: cleanText, ask: Boolean(ask) && !replyTo, mentions: [] }
    };
    const { data } = this._isServerTransport
      ? await this.serverReq("/events", { method: "POST", body: eventBody })
      : await this.rest("events", { method: "POST", body: eventBody });
    const created = Array.isArray(data) ? data[0] : data;
    return {
      ok: true,
      eventId: created?.id ?? null,
      itemRef: formatWorkbenchRef(b, item.number),
      detail: `${replyTo ? "Replied" : "Posted"} on ${formatWorkbenchRef(b, item.number)} "${item.title}".`
    };
  }

  async createItem({ bench, title, type = null, owner = null, startLead = true } = {}) {
    const cleanTitle = String(title ?? "").trim();
    if (!cleanTitle) throw new WorkbenchError("Project/item title is required.", 400);
    const dir = await this.loadDirectory();
    const b = this.findBench(dir, bench);
    if (!b) throw new WorkbenchError(`No bench "${bench}". Available: ${dir.benches.map((x) => `${x.name} (${x.key})`).join(", ")}`, 404);
    const pack = packMeta(b.pack);
    const resolvedType = type
      ? pack.itemTypes.find((x) => x.toLowerCase() === String(type).trim().toLowerCase())
      : pack.itemTypes[0];
    if (!resolvedType) throw new WorkbenchError(`Invalid type "${type}". Allowed: ${pack.itemTypes.join(", ")}`, 400);
    const who = owner ? this.findPerson(dir, owner) : dir.person(dir.userId);
    if (!who) throw new WorkbenchError(`No person named "${owner}".`, 404);
    let item = null;
    if (this._isServerTransport) {
      const { data } = await this.serverReq("/items", {
        method: "POST",
        body: {
          bench_id: b.id,
          title: cleanTitle,
          type: resolvedType,
          stage: pack.stages[0],
          owner_id: who.id,
          page_title: pack.pageTitle,
          page_body: `# ${cleanTitle}\n\n## Summary\n\n`,
          branch_prefix: pack.usesGit ? pack.branchPrefix : null
        }
      });
      item = data;
    } else {
      const { data } = await this.rest("create_item", {
        method: "POST",
        rpc: true,
        body: {
          p_bench: b.id,
          p_title: cleanTitle,
          p_type: resolvedType,
          p_stage: pack.stages[0],
          p_owner: who.id,
          p_page_title: pack.pageTitle,
          p_page_body: `# ${cleanTitle}\n\n## Summary\n\n`,
          p_branch_prefix: pack.usesGit ? pack.branchPrefix : null
        }
      });
      item = data;
    }
    let leadSessionId = null;
    if (startLead && item?.id) {
      try {
        const res = await this.callRunner("startLead", [item.id], { timeoutMs: 20_000 });
        leadSessionId = res?.sessionId ?? null;
      } catch { /* remote runner optional; desktop app can start lead */ }
    }
    return {
      ok: true,
      itemId: item?.id ?? null,
      ref: item ? formatWorkbenchRef(b, item.number) : null,
      bench: b.name,
      title: cleanTitle,
      stage: item?.stage ?? pack.stages[0],
      leadSessionId
    };
  }

  async moveStage({ itemId = null, ref = null, bench = null, number = null, title = null, stage } = {}) {
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, { itemId, ref, bench, number, title });
    const b = dir.bench(item.bench_id);
    const pack = packMeta(b?.pack);
    const targetStage = pack.stages.find((s) => s.toLowerCase() === String(stage ?? "").trim().toLowerCase());
    if (!targetStage) throw new WorkbenchError(`Invalid stage "${stage}". Stages: ${pack.stages.join(" → ")}`, 400);
    if (targetStage === item.stage) {
      return { ok: true, itemRef: formatWorkbenchRef(b, item.number), stage: targetStage, unchanged: true };
    }
    if (this._isServerTransport) {
      await this.serverReq(`/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: { stage: targetStage }
      });
    } else {
      const { data } = await this.rest("items", {
        method: "PATCH",
        query: { id: `eq.${item.id}` },
        body: { stage: targetStage }
      });
      if (!Array.isArray(data) || !data.length) throw new WorkbenchError("Permission denied updating this item.", 403);
    }
    return {
      ok: true,
      itemRef: formatWorkbenchRef(b, item.number),
      fromStage: item.stage,
      stage: targetStage
    };
  }

  async manageTask({ action, itemId = null, ref = null, bench = null, number = null, title = null, taskId = null, taskNumber = null, text = null, description = null, status = null, agent = null, listTitle = null, comment = null } = {}) {
    if (this._isServerTransport) {
      throw new WorkbenchError("Task mutations use the tickets/tasks plugin on workbench-server.", 501);
    }
    const dir = await this.loadDirectory();
    const item = await this.resolveItem(dir, { itemId, ref, bench, number, title });
    const b = dir.bench(item.bench_id);
    if (action === "create") {
      const cleanText = String(text ?? "").trim();
      if (!cleanText) throw new WorkbenchError("Task text is required.", 400);
      const { data: lists } = await this.rest("artifacts", {
        query: { select: "id,title", item_id: `eq.${item.id}`, kind: "eq.tasks" }
      });
      let targetList = (lists ?? []).find((l) => listTitle && l.title.toLowerCase() === String(listTitle).trim().toLowerCase()) ?? (lists ?? [])[0];
      if (!targetList) {
        const { data: createdList } = await this.rest("artifacts", {
          method: "POST",
          body: { item_id: item.id, kind: "tasks", title: String(listTitle ?? "").trim() || "Tasks", is_main: false }
        });
        targetList = Array.isArray(createdList) ? createdList[0] : createdList;
      }
      const { data: existing } = await this.rest("tasks", {
        query: { select: "number,position", item_id: `eq.${item.id}`, order: "number.desc", limit: 1 }
      });
      const nextNum = ((existing ?? [])[0]?.number ?? 0) + 1;
      const nextPos = ((existing ?? [])[0]?.position ?? 0) + 1;
      const { data: created } = await this.rest("tasks", {
        method: "POST",
        body: {
          item_id: item.id,
          list_id: targetList.id,
          number: nextNum,
          position: nextPos,
          text: cleanText,
          description: description ? String(description).trim() : null,
          status: status || "todo",
          agent: agent ? String(agent).trim() : null,
          created_by: dir.userId
        }
      });
      const task = Array.isArray(created) ? created[0] : created;
      return { ok: true, action: "create", itemRef: formatWorkbenchRef(b, item.number), taskId: task?.id, taskRef: `T${task?.number ?? nextNum}`, text: cleanText };
    }

    // Locate existing task by taskId or taskNumber
    const tQuery = { select: "*", item_id: `eq.${item.id}`, limit: 1 };
    if (taskId) tQuery.id = `eq.${taskId}`;
    else if (taskNumber != null) tQuery.number = `eq.${Number(String(taskNumber).replace(/^T/i, ""))}`;
    else throw new WorkbenchError("Provide taskId or taskNumber.", 400);
    const { data: foundTasks } = await this.rest("tasks", { query: tQuery });
    const task = Array.isArray(foundTasks) ? foundTasks[0] : foundTasks;
    if (!task) throw new WorkbenchError("Task not found on this Workbench item.", 404);

    if (action === "assign") {
      const res = await this.callRunner("assignTask", [task.id, agent ?? null], { timeoutMs: 30_000 });
      return { ok: Boolean(res?.ok ?? true), action: "assign", taskId: task.id, taskRef: `T${task.number}`, result: res };
    }
    if (action === "comment") {
      const bodyText = String(comment ?? text ?? "").trim();
      if (!bodyText) throw new WorkbenchError("Comment text is required.", 400);
      await this.rest("task_activity", {
        method: "POST",
        body: {
          task_id: task.id,
          item_id: item.id,
          actor_type: "user",
          actor_id: dir.userId,
          kind: "comment",
          body: { text: bodyText }
        }
      });
      return { ok: true, action: "comment", taskId: task.id, taskRef: `T${task.number}` };
    }
    // Default: update fields
    const patch = {};
    if (text != null) patch.text = String(text).trim();
    if (description != null) patch.description = String(description).trim();
    if (status != null) {
      patch.status = String(status).trim().toLowerCase();
      if (patch.status === "done") patch.done_at = new Date(this.now()).toISOString();
    }
    if (agent !== undefined) patch.agent = agent;
    if (!Object.keys(patch).length) throw new WorkbenchError("Provide at least one field to update.", 400);
    await this.rest("tasks", { method: "PATCH", query: { id: `eq.${task.id}` }, body: patch });
    return { ok: true, action: "update", taskId: task.id, taskRef: `T${task.number}`, patch };
  }

  async manageInitiative({ action, bench = null, name = null, goal = null, itemId = null, ref = null, number = null, title = null, initiative = null } = {}) {
    if (this._isServerTransport) {
      throw new WorkbenchError("Initiatives use the initiatives plugin on workbench-server.", 501);
    }
    const dir = await this.loadDirectory();
    if (action === "create") {
      const b = this.findBench(dir, bench);
      if (!b) throw new WorkbenchError(`No bench "${bench}".`, 404);
      const cleanName = String(name ?? "").trim();
      if (cleanName.length < 2) throw new WorkbenchError("Initiative name is required.", 400);
      const { data } = await this.rest("initiatives", {
        method: "POST",
        body: { bench_id: b.id, name: cleanName, goal: goal ? String(goal).trim() : null, owner_id: dir.userId }
      });
      const created = Array.isArray(data) ? data[0] : data;
      return { ok: true, action: "create", id: created?.id ?? null, name: cleanName, bench: b.name };
    }
    const item = await this.resolveItem(dir, { itemId, ref, bench, number, title });
    const b = dir.bench(item.bench_id);
    const targetInit = String(initiative ?? name ?? "").trim();
    let initId = null;
    if (targetInit && targetInit.toLowerCase() !== "none") {
      const { data: all } = await this.rest("initiatives", {
        query: { select: "id,name", bench_id: `eq.${item.bench_id}`, archived_at: "is.null" }
      });
      const hit = (all ?? []).find((x) => x.name.toLowerCase() === targetInit.toLowerCase())
        ?? (all ?? []).find((x) => x.name.toLowerCase().includes(targetInit.toLowerCase()));
      if (!hit) throw new WorkbenchError(`No initiative "${targetInit}" on ${b?.name ?? "this bench"}.`, 404);
      initId = hit.id;
    }
    await this.rest("items", { method: "PATCH", query: { id: `eq.${item.id}` }, body: { initiative_id: initId } });
    return { ok: true, action: "assign", itemRef: formatWorkbenchRef(b, item.number), initiative: initId ? targetInit : null };
  }

  async manageBench({ action, bench = null, name = null, key = null, icon = null, template = "build", repoUrl = null } = {}) {
    const dir = await this.loadDirectory();
    if (action === "create") {
      const cleanName = String(name ?? "").trim();
      const cleanKey = String(key ?? "").trim().toUpperCase();
      if (!cleanName || !/^[A-Z][A-Z0-9]{1,5}$/.test(cleanKey)) {
        throw new WorkbenchError("Bench name and key (2-6 alphanumeric chars starting with a letter) are required.", 400);
      }
      const { data } = this._isServerTransport
        ? await this.serverReq("/benches", {
            method: "POST",
            body: {
              name: cleanName,
              key: cleanKey,
              icon: icon || "Hammer",
              pack: template || "build",
              repo_url: repoUrl ?? null
            }
          })
        : await this.rest("create_bench", {
            method: "POST",
            rpc: true,
            body: {
              p_name: cleanName,
              p_key: cleanKey,
              p_icon: icon || "Hammer",
              p_pack: template || "build",
              p_repo_url: repoUrl ?? null
            }
          });
      return { ok: true, action: "create", bench: data };
    }
    const existing = this.findBench(dir, bench);
    if (!existing) throw new WorkbenchError(`No bench "${bench}".`, 404);
    if (this._isServerTransport) {
      await this.serverReq(`/benches/${encodeURIComponent(existing.id)}`, {
        method: "PATCH",
        body: {
          name: name ?? null,
          key: key ? String(key).trim().toUpperCase() : null,
          icon: icon ?? null,
          repo_url: repoUrl ?? null
        }
      });
    } else {
      await this.rest("update_bench", {
        method: "POST",
        rpc: true,
        body: {
          p_bench: existing.id,
          p_name: name ?? null,
          p_key: key ? String(key).trim().toUpperCase() : null,
          p_icon: icon ?? null,
          p_repo_url: repoUrl ?? null
        }
      });
    }
    return { ok: true, action: "update", bench: name ?? existing.name };
  }

  async callRunner(method, args = [], { timeoutMs = null } = {}) {
    if (!ALLOWED_RUNNER_METHODS.has(method)) {
      throw new WorkbenchError(`Unsupported Workbench runner method "${method}".`, 400);
    }
    const auth = await this.resolveAuth();
    const { data: inserted } = this._isServerTransport
      ? await this.serverReq("/runner-requests", {
          method: "POST",
          body: { user_id: auth.userId, method, args: Array.isArray(args) ? args : [] }
        })
      : await this.rest("runner_requests", {
          method: "POST",
          body: { user_id: auth.userId, method, args: Array.isArray(args) ? args : [] }
        });
    const reqRow = Array.isArray(inserted) ? inserted[0] : inserted;
    if (!reqRow?.id) throw new WorkbenchError("Failed to enqueue Workbench runner request.", 500);
    const maxWait = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : (SLOW_RUNNER_METHODS.has(method) ? 180_000 : 45_000);
    const deadline = Date.now() + maxWait;
    let waitMs = 150;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, waitMs));
      waitMs = Math.min(Math.round(waitMs * 1.5), 1000);
      const { data: rows } = this._isServerTransport
        ? await this.serverReq(`/runner-requests/${encodeURIComponent(reqRow.id)}`)
        : await this.rest("runner_requests", {
            query: { select: "status,result,error", id: `eq.${reqRow.id}`, limit: 1 }
          });
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (row?.status === "done" || row?.status === "error") {
        if (this._isServerTransport) {
          await this.serverReq(`/runner-requests/${encodeURIComponent(reqRow.id)}`, { method: "DELETE" }).catch(() => {});
        } else {
          await this.rest("runner_requests", { method: "DELETE", query: { id: `eq.${reqRow.id}` } }).catch(() => {});
        }
        if (row.status === "error") throw new WorkbenchError(row.error || `Runner method "${method}" failed.`, 500);
        return row.result;
      }
    }
    if (this._isServerTransport) {
      await this.serverReq(`/runner-requests/${encodeURIComponent(reqRow.id)}`, { method: "DELETE" }).catch(() => {});
    } else {
      await this.rest("runner_requests", {
        method: "DELETE",
        query: { id: `eq.${reqRow.id}`, status: "eq.pending" }
      }).catch(() => {});
    }
    throw new WorkbenchError(`Workbench runner did not answer "${method}" in time. Make sure Workbench.app or workbench-runner is online.`, 504);
  }
}
