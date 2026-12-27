// Live Load Balancer Quota & Token-Burn Status collector for GET /fleet/api/load-balancer.
// Strictly read-only, non-blocking, cached, and zero-secrets: ONLY allowlisted
// metadata fields are ever read from auth files or settings, and user prompts
// are redacted and length-clamped before returning.

import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { clampText, redactSecrets, toIso } from "./contracts.js";
import { clearProxyHealthCache, getCoolingProviders, getProviderCooldown, isPrivateProxyUrl, probeProxyAvailableProviders, proxyCacheKey } from "./proxy-health.js";

const execFileAsync = promisify(execFile);

const FULL_CACHE_TTL_MS = 15_000;
const CONSUMERS_CACHE_TTL_MS = 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;

const MAX_CLAUDE_FILES = 120;
const MAX_CODEX_FILES = 60;
const CODEX_SLICE_BYTES = 32 * 1024;
const YIELD_EVERY_FILES = 10;
const TITLE_MAX_CHARS = 90;
const TOP_CONSUMERS_LIMIT = 10;
const PS_TIMEOUT_MS = 1_500;

const PROVIDER_META = Object.freeze([
  Object.freeze({ id: "claude", label: "Claude" }),
  Object.freeze({ id: "codex", label: "Codex" }),
  Object.freeze({ id: "antigravity", label: "Antigravity" })
]);

// Config files that may sit alongside auth JSONs under ~/.config/cliproxy-native
// and must NEVER be treated as provider auth accounts.
const IGNORED_CONFIG_FILES = new Set([
  "client.json",
  "guard.json",
  "config.json",
  "settings.json",
  "package.json",
  "codex-models.json"
]);

const NON_OWNER_CLAUDE_ORIGINS = new Set(["task-notification", "peer"]);
const NON_OWNER_CLAUDE_TURNS = new Set(["task_notification", "peer", "system", "scheduled"]);
const CODEX_WRAPPER_TAGS = [
  "environment_context",
  "in-app-browser-context",
  "user_instructions",
  "user_shell_command",
  "turn_aborted",
  "subagent_notification",
  "INSTRUCTIONS"
];

const fullStatusCache = new Map();
const exhaustedProvidersCache = new Map();
const topConsumersCache = new Map();
const topConsumersInFlight = new Map();
const sessionFileMetricsCache = new Map();
const SESSION_FILE_CACHE_MAX = 400;

export function clearLoadBalancerStatusCache() {
  fullStatusCache.clear();
  exhaustedProvidersCache.clear();
  topConsumersCache.clear();
  sessionFileMetricsCache.clear();
  clearProxyHealthCache();
}

// Fast (~1-2ms, cached 15s, zero-process, zero-network) check of local
// cliproxy-native account + quota-guard state. Returns provider IDs (e.g.
// ["claude"]) that have configured accounts (`totalAccounts > 0`) and ZERO
// active/unheld accounts (`activeAccounts === 0`), so autonomous failover
// never spawns or switches onto an already-exhausted provider.
export async function readExhaustedLoadBalancerProviders({
  homeDir = os.homedir(),
  now = Date.now(),
  forceRefresh = false
} = {}) {
  const cached = exhaustedProvidersCache.get(homeDir);
  if (!forceRefresh && cached && now >= cached.at && (now - cached.at) < FULL_CACHE_TTL_MS) {
    return [...new Set([...cached.value, ...getCoolingProviders(now)])];
  }
  const [authById, quotaGuard] = await Promise.all([
    readCliproxyAuthMetadata(homeDir),
    readQuotaGuardState(homeDir)
  ]);
  const qgAccounts = isPlainObject(quotaGuard?.accounts) ? quotaGuard.accounts : {};
  const qgHolds = isPlainObject(quotaGuard?.owned_holds) ? quotaGuard.owned_holds : {};
  const accountIds = new Set([...authById.keys(), ...Object.keys(qgAccounts)]);
  if (accountIds.size === 0) {
    for (const id of Object.keys(qgHolds)) accountIds.add(id);
  }
  const accountsByProvider = { claude: [], codex: [], antigravity: [] };
  for (const id of accountIds) {
    const record = buildAccountRecord(
      id,
      authById.get(id) ?? null,
      qgAccounts[id] ?? null,
      qgHolds[id] ?? null,
      now
    );
    if (record && accountsByProvider[record.provider]) {
      accountsByProvider[record.provider].push(record);
    }
  }
  const exhausted = [];
  for (const { id } of PROVIDER_META) {
    const accounts = accountsByProvider[id] ?? [];
    if (accounts.length > 0 && accounts.every((a) => a.status !== "active" || a.disabled)) {
      exhausted.push(id);
    }
  }
  exhaustedProvidersCache.set(homeDir, { at: now, value: exhausted });
  return [...new Set([...exhausted, ...getCoolingProviders(now)])];
}

function applyProviderCooldowns(providers, now) {
  return providers.map((p) => {
    const cd = getProviderCooldown(p.id, now);
    if (!cd) return p;
    const cooldownUntil = new Date(cd.until).toISOString();
    const existingMs = Date.parse(p.nextResetAt ?? "");
    const nextResetAt = Number.isFinite(existingMs) && existingMs > now && existingMs < cd.until
      ? p.nextResetAt
      : cooldownUntil;
    const status = p.status === "healthy" || p.status === "unknown" ? "degraded" : p.status;
    return {
      ...p,
      status,
      nextResetAt,
      coolingDown: true,
      cooldownUntil
    };
  });
}

function getCachedSessionMetrics(filePath, size, mtimeMs) {
  const entry = sessionFileMetricsCache.get(filePath);
  if (entry && entry.size === size && entry.mtimeMs === mtimeMs) {
    return entry.metrics;
  }
  return undefined;
}

function setCachedSessionMetrics(filePath, size, mtimeMs, metrics) {
  if (sessionFileMetricsCache.size >= SESSION_FILE_CACHE_MAX) {
    const oldestKey = sessionFileMetricsCache.keys().next().value;
    if (oldestKey !== undefined) sessionFileMetricsCache.delete(oldestKey);
  }
  sessionFileMetricsCache.set(filePath, { size, mtimeMs, metrics });
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeProvider(raw, filename = "") {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "claude" || s === "anthropic") return "claude";
  if (s === "codex" || s === "openai" || s === "chatgpt") return "codex";
  if (s === "antigravity" || s === "gemini" || s === "google") return "antigravity";
  const fn = String(filename ?? "").trim().toLowerCase();
  if (fn.startsWith("claude-") || fn.startsWith("anthropic-")) return "claude";
  if (fn.startsWith("codex-") || fn.startsWith("openai-")) return "codex";
  if (fn.startsWith("antigravity-") || fn.startsWith("gemini-")) return "antigravity";
  return null;
}

function parseTimestampToIso(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return toIso(value);
  }
  const str = String(value).trim();
  if (!str) return null;
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const num = Number(str);
    return Number.isFinite(num) && num > 0 ? toIso(num) : null;
  }
  return toIso(str);
}

function parsePercentFromFractionOrPct(value, isFraction = true) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  const pct = isFraction ? Math.round(num * 100) : Math.round(num);
  return Math.max(0, Math.min(100, pct));
}

function windowLabelFromMinutes(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n % (24 * 60) === 0) return `${n / (24 * 60)}d`;
  if (n % 60 === 0) return `${n / 60}h`;
  return `${Math.round(n)}m`;
}

async function readJsonSafe(filePath) {
  try {
    const text = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Only accounts known to the proxy are evidence for routing and exhaustion.
async function readCliproxyAuthMetadata(homeDir) {
  const rootDir = path.join(homeDir, ".config", "cliproxy-native");
  const authDir = path.join(rootDir, "auth");
  const byId = new Map();

  for (const dir of [authDir, rootDir]) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const lower = entry.name.toLowerCase();
      if (IGNORED_CONFIG_FILES.has(lower)) continue;
      if (byId.has(entry.name)) continue;

      const raw = await readJsonSafe(path.join(dir, entry.name));
      if (!raw) continue;

      const provider = normalizeProvider(raw.type ?? raw.provider, entry.name);
      if (!provider) continue;

      // Strictly allowlisted safe metadata fields only:
      byId.set(entry.name, {
        id: entry.name,
        provider,
        email: typeof raw.email === "string" && raw.email.trim() ? raw.email.trim() : null,
        organization: typeof raw.organization_name === "string" && raw.organization_name.trim()
          ? raw.organization_name.trim()
          : (typeof raw.organization === "string" && raw.organization.trim() ? raw.organization.trim() : null),
        disabled: raw.disabled === true,
        expired: typeof raw.expired === "string" && raw.expired.trim() ? raw.expired.trim() : null,
        lastRefresh: typeof raw.last_refresh === "string" && raw.last_refresh.trim() ? raw.last_refresh.trim() : null
      });
    }
  }

  return byId;
}

const REMOTE_MGMT_TIMEOUT_MS = 4_000;

function resolveRemoteManagementKey(env) {
  for (const name of ["OPENAGI_FLEET_LB_MANAGEMENT_KEY", "CLIPROXY_MANAGEMENT_KEY"]) {
    const val = typeof env?.[name] === "string" ? env[name].trim() : "";
    if (val) return val;
  }
  return "";
}

function normalizeProxyOrigin(rawUrl) {
  const s = String(rawUrl ?? "").trim().replace(/\/+$/, "");
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return `${u.protocol}//${u.host}`;
  } catch {
    return "";
  }
}

function resolveRemoteManagementOrigin(env, baseUrl) {
  const explicit = baseUrl ?? env?.OPENAGI_FLEET_LB_URL;
  if (typeof explicit === "string" && explicit.trim()) {
    return normalizeProxyOrigin(explicit);
  }
  for (const candidate of [env?.ANTHROPIC_BASE_URL, env?.OPENAI_BASE_URL]) {
    if (isPrivateProxyUrl(candidate)) {
      return normalizeProxyOrigin(candidate);
    }
  }
  return "";
}

// Fetch strictly allowlisted safe account metadata from a remote CLIProxyAPI
// management endpoint (e.g. EC2 load balancer) when a management key is
// configured. Never retains tokens, cookies, or secrets.
async function readRemoteCliproxyAuthMetadata({ env, fetchImpl, baseUrl }) {
  const mgmtKey = resolveRemoteManagementKey(env);
  const origin = resolveRemoteManagementOrigin(env, baseUrl);
  if (!mgmtKey || !origin || typeof fetchImpl !== "function") return null;

  let res;
  try {
    res = await fetchImpl(`${origin}/v0/management/auth-files`, {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${mgmtKey}`,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(REMOTE_MGMT_TIMEOUT_MS)
    });
  } catch {
    return null;
  }
  if (!res?.ok) return null;

  let body;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  const files = Array.isArray(body) ? body : (Array.isArray(body?.files) ? body.files : (Array.isArray(body?.data) ? body.data : null));
  if (!files) return null;

  const byId = new Map();
  for (const raw of files) {
    if (!isPlainObject(raw)) continue;
    const id = String(raw.name ?? raw.id ?? "").trim();
    if (!id) continue;
    const provider = normalizeProvider(raw.provider ?? raw.type, id);
    if (!provider) continue;
    const unavailable = raw.unavailable === true || raw.status === "error" || raw.status === "quota_held";
    byId.set(id, {
      id,
      source: "remote",
      provider,
      email: typeof raw.email === "string" && raw.email.trim() ? raw.email.trim() : null,
      organization: typeof raw.organization_name === "string" && raw.organization_name.trim()
        ? raw.organization_name.trim()
        : (typeof raw.organization === "string" && raw.organization.trim()
          ? raw.organization.trim()
          : (typeof raw.account === "string" && raw.account.trim() ? raw.account.trim() : null)),
      disabled: raw.disabled === true || unavailable,
      expired: typeof raw.expired === "string" && raw.expired.trim()
        ? raw.expired.trim()
        : (typeof raw.expires_at === "string" && raw.expires_at.trim() ? raw.expires_at.trim() : null),
      lastRefresh: typeof raw.last_refresh === "string" && raw.last_refresh.trim() ? raw.last_refresh.trim() : null
    });
  }
  return byId;
}

// Local credentials are useful to display, but do not prove proxy capacity.
async function readRosterAuthMetadata(homeDir, env, { fetchImpl = null, proxyBaseUrl = null } = {}) {
  const byId = await readCliproxyAuthMetadata(homeDir);
  const remoteById = await readRemoteCliproxyAuthMetadata({ env, fetchImpl, baseUrl: proxyBaseUrl });
  if (remoteById) {
    for (const [id, meta] of remoteById.entries()) {
      byId.set(id, meta);
    }
  }
  const geminiTokenPaths = [
    path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
    path.join(homeDir, ".gemini", "oauth_creds.json")
  ];
  for (const tokenPath of geminiTokenPaths) {
    const raw = await readJsonSafe(tokenPath);
    if (!raw) continue;
    const email = typeof raw.id_token_email === "string" && raw.id_token_email.trim()
      ? raw.id_token_email.trim()
      : (typeof raw.email === "string" && raw.email.trim() ? raw.email.trim() : null);
    const tier = typeof raw.tier_display_name === "string" && raw.tier_display_name.trim()
      ? raw.tier_display_name.trim()
      : null;
    byId.set("gemini-cli-oauth", {
      id: "gemini-cli-oauth",
      provider: "antigravity",
      email,
      organization: tier,
      authMethod: "oauth",
      tier,
      disabled: false,
      expired: null,
      lastRefresh: null
    });
    break;
  }

  // Do not read or retain the key. Presence is enough to make the credential
  // visible in the status roster; usage and quota remain unknown until the
  // upstream proxy reports them.
  if (["GEMINI_API_KEY", "GOOGLE_GEMINI_API_KEY"].some((key) => typeof env?.[key] === "string" && env[key].trim())) {
    byId.set("gemini-api-key", {
      id: "gemini-api-key",
      provider: "antigravity",
      email: null,
      organization: null,
      authMethod: "api-key",
      tier: null,
      disabled: false,
      expired: null,
      lastRefresh: null
    });
  }

  return byId;
}

async function readQuotaGuardState(homeDir) {
  const filePath = path.join(homeDir, ".local", "state", "cliproxy-native", "quota-guard.json");
  return await readJsonSafe(filePath);
}

// Read ONLY env.CLAUDE_CODE_SUBAGENT_MODEL from ~/.claude/settings.json (never any tokens).
async function readClaudeSubagentModel(homeDir, env) {
  const settingsPath = path.join(homeDir, ".claude", "settings.json");
  const raw = await readJsonSafe(settingsPath);
  const fromSettings = isPlainObject(raw?.env) && typeof raw.env.CLAUDE_CODE_SUBAGENT_MODEL === "string"
    ? raw.env.CLAUDE_CODE_SUBAGENT_MODEL.trim()
    : "";
  if (fromSettings) return fromSettings;
  const fromEnv = typeof env?.CLAUDE_CODE_SUBAGENT_MODEL === "string" ? env.CLAUDE_CODE_SUBAGENT_MODEL.trim() : "";
  return fromEnv || null;
}

function buildAccountRecord(id, authMeta, qgAccount, ownedHold, now) {
  const provider = authMeta?.provider ?? normalizeProvider(qgAccount?.provider, id);
  if (!provider) return null;

  const signals = isPlainObject(qgAccount?.signals) ? qgAccount.signals : {};
  const guardHold = isPlainObject(qgAccount?.guard_hold) ? qgAccount.guard_hold : null;
  const hold = guardHold ?? (isPlainObject(ownedHold) ? ownedHold : null);
  const holdWindow = Array.isArray(hold?.windows) && isPlainObject(hold.windows[0]) ? hold.windows[0] : null;

  // Extract resetAt (prefer hold.until, then hold window until, then rate-limit reset headers).
  const resetAt = parseTimestampToIso(hold?.until)
    ?? parseTimestampToIso(holdWindow?.until)
    ?? parseTimestampToIso(signals["Anthropic-Ratelimit-Unified-7d-Reset"])
    ?? parseTimestampToIso(signals["Anthropic-Ratelimit-Unified-Reset"])
    ?? parseTimestampToIso(signals["Anthropic-Ratelimit-Unified-5h-Reset"])
    ?? parseTimestampToIso(signals["X-Codex-Primary-Reset-At"])
    ?? parseTimestampToIso(signals["X-Codex-Secondary-Reset-At"])
    ?? null;

  const resetAtMs = resetAt ? Date.parse(resetAt) : NaN;
  const hasFutureHold = Boolean(hold) && (!Number.isFinite(resetAtMs) || resetAtMs > now);

  // Extract utilizationPct, remainingPct, and window.
  let utilizationPct = null;
  let windowLabel = null;

  if (signals["Anthropic-Ratelimit-Unified-7d-Utilization"] !== undefined) {
    utilizationPct = parsePercentFromFractionOrPct(signals["Anthropic-Ratelimit-Unified-7d-Utilization"], true);
    windowLabel = "7d";
  } else if (signals["Anthropic-Ratelimit-Unified-5h-Utilization"] !== undefined) {
    utilizationPct = parsePercentFromFractionOrPct(signals["Anthropic-Ratelimit-Unified-5h-Utilization"], true);
    windowLabel = "5h";
  } else if (signals["X-Codex-Primary-Used-Percent"] !== undefined) {
    utilizationPct = parsePercentFromFractionOrPct(signals["X-Codex-Primary-Used-Percent"], false);
    windowLabel = windowLabelFromMinutes(signals["X-Codex-Primary-Window-Minutes"])
      ?? (typeof holdWindow?.window === "string" && holdWindow.window.trim() ? holdWindow.window.trim() : "7d");
  } else if (holdWindow && holdWindow.utilization !== undefined) {
    const rawUtil = Number(holdWindow.utilization);
    const isFraction = Number.isFinite(rawUtil) && rawUtil <= 1.5;
    utilizationPct = parsePercentFromFractionOrPct(rawUtil, isFraction);
    windowLabel = typeof holdWindow.window === "string" && holdWindow.window.trim() ? holdWindow.window.trim() : null;
  }

  const remainingPct = utilizationPct === null ? null : Math.max(0, 100 - utilizationPct);

  const rawOverage = signals["Anthropic-Ratelimit-Unified-Overage-Disabled-Reason"];
  const overageReason = typeof rawOverage === "string" && rawOverage.trim() ? rawOverage.trim() : null;

  const disabled = Boolean(authMeta?.disabled || qgAccount?.disabled === true || hasFutureHold);

  let status = "active";
  const explicitStatus = typeof qgAccount?.status === "string" ? qgAccount.status.trim().toLowerCase() : "";
  if (explicitStatus === "reauth_required" || qgAccount?.reauth_required === true) {
    status = "reauth_required";
  } else if (explicitStatus === "paused") {
    status = "paused";
  } else if (hasFutureHold || (disabled && (Boolean(guardHold) || (utilizationPct !== null && utilizationPct >= 100)))) {
    status = "quota_held";
  } else if (disabled) {
    status = "disabled";
  }

  return {
    id,
    email: authMeta?.email ?? (typeof qgAccount?.email === "string" && qgAccount.email.trim() ? qgAccount.email.trim() : null),
    organization: authMeta?.organization ?? null,
    provider,
    status,
    disabled,
    utilizationPct,
    remainingPct,
    window: windowLabel,
    overageReason,
    resetAt,
    ...(authMeta?.authMethod ? { authMethod: authMeta.authMethod } : {}),
    ...(authMeta?.tier ? { tier: authMeta.tier } : {})
  };
}

async function isExecutableFile(filePath) {
  try {
    await fsp.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function checkAntigravityReady(homeDir, env) {
  const pathDirs = String(env?.PATH ?? "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const candidateBins = new Set([
    ...pathDirs.map((dir) => path.join(dir, "agy")),
    path.join(homeDir, ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy"
  ]);

  for (const binPath of candidateBins) {
    if (await isExecutableFile(binPath)) return true;
  }

  const geminiDir = path.join(homeDir, ".gemini");
  const authMarkers = [
    path.join(geminiDir, "oauth_creds.json"),
    path.join(geminiDir, "settings.json"),
    path.join(geminiDir, "antigravity"),
    path.join(geminiDir, "antigravity-cli")
  ];
  for (const marker of authMarkers) {
    if (await pathExists(marker)) return true;
  }
  return false;
}

function deriveProviderStatus({ id, activeAccounts, totalAccounts, availableModels, proxyChecked, antigravityReady }) {
  if (id === "antigravity") {
    if (totalAccounts > 0) {
      if (activeAccounts === 0) return "exhausted";
      if (activeAccounts < totalAccounts) return "degraded";
      return "healthy";
    }
    return (availableModels > 0 || antigravityReady) ? "healthy" : "unknown";
  }

  if ((totalAccounts > 0 && activeAccounts === 0) || (proxyChecked && availableModels === 0)) {
    return "exhausted";
  }
  if (activeAccounts < totalAccounts) {
    return "degraded";
  }
  if (activeAccounts > 0 || availableModels > 0) {
    return "healthy";
  }
  return "unknown";
}

function earliestFutureResetIso(accounts, now) {
  let bestMs = Infinity;
  let bestIso = null;
  for (const acct of accounts) {
    if (!acct.disabled && acct.status === "active") continue;
    if (!acct.resetAt) continue;
    const ms = Date.parse(acct.resetAt);
    if (Number.isFinite(ms) && ms > now && ms < bestMs) {
      bestMs = ms;
      bestIso = acct.resetAt;
    }
  }
  return bestIso;
}

function projectFromCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const clean = cwd.trim().replace(/\/+$/, "");
  if (!clean) return null;
  const base = path.basename(clean);
  return base || null;
}

function projectFromClaudeSlug(slug) {
  const clean = String(slug ?? "").trim().replace(/^-+/, "");
  if (!clean) return null;
  const beforeConductor = clean.split("--conductor-")[0] || clean;
  const parts = beforeConductor.split("-").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

function cleanUserTitle(raw) {
  let text = String(raw ?? "");
  for (const tag of CODEX_WRAPPER_TAGS) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "gi"), " ");
  }
  const reqMarker = /##\s*My request(?: for Codex)?:\s*/gi;
  let lastMatch = null;
  for (let m = reqMarker.exec(text); m; m = reqMarker.exec(text)) lastMatch = m;
  if (lastMatch) text = text.slice(lastMatch.index + lastMatch[0].length);
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (/^(?:<|Caveat:|\[Request interrupted|\[OpenAGI supervisor\])/i.test(text)) return "";
  return clampText(redactSecrets(text), TITLE_MAX_CHARS);
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && (block.type === "text" || block.type === "input_text") && typeof block.text === "string")
    .map((block) => block.text)
    .join(" ");
}

async function scanClaudeSessionFile(filePath, { id, slug, size, mtimeMs, now }) {
  const cached = getCachedSessionMetrics(filePath, size, mtimeMs);
  if (cached !== undefined) {
    return { ...cached, recent48h: mtimeMs >= now - FORTY_EIGHT_HOURS_MS };
  }

  let turns = 0;
  let outputTokens = 0;
  let cacheCreateTokens = 0;
  let cacheReadTokens = 0;
  let title = "";
  let cwd = null;

  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line) continue;
      const needsTitle = !title;
      const needsCwd = !cwd;
      const hasUsage = line.includes('"usage"');
      const maybeUser = needsTitle && (line.includes('"user"') || line.includes('"role":"user"'));
      const maybeCwd = needsCwd && line.includes('"cwd"');

      if (!hasUsage && !maybeUser && !maybeCwd) continue;

      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isPlainObject(row)) continue;

      if (needsCwd && typeof row.cwd === "string" && row.cwd.trim()) {
        cwd = row.cwd.trim();
      }

      if (needsTitle && (row.type === "user" || row.message?.role === "user")) {
        const isSystemRow = row.promptSource === "system"
          || row.isMeta === true
          || NON_OWNER_CLAUDE_ORIGINS.has(row.origin?.kind)
          || NON_OWNER_CLAUDE_TURNS.has(row.turnOrigin);
        if (!isSystemRow) {
          const rawText = extractTextContent(row.message?.content ?? row.content);
          const cleaned = cleanUserTitle(rawText);
          if (cleaned) title = cleaned;
        }
      }

      if (hasUsage) {
        const usage = isPlainObject(row.message?.usage)
          ? row.message.usage
          : (isPlainObject(row.usage) ? row.usage : null);
        if (usage) {
          const out = Number(usage.output_tokens || 0);
          const cc = Number(usage.cache_creation_input_tokens || 0);
          const cr = Number(usage.cache_read_input_tokens || 0);
          if (Number.isFinite(out) && out > 0) outputTokens += out;
          if (Number.isFinite(cc) && cc > 0) cacheCreateTokens += cc;
          if (Number.isFinite(cr) && cr > 0) cacheReadTokens += cr;
          if (out > 0 || cc > 0 || cr > 0 || Number(usage.input_tokens || 0) > 0) {
            turns += 1;
          }
        }
      }
    }
  } catch {
    // Return partial metrics gathered before read failure.
  } finally {
    rl.close();
    stream.destroy();
  }

  const project = projectFromCwd(cwd) ?? projectFromClaudeSlug(slug) ?? "claude";
  const metrics = {
    id,
    title: title || project || id,
    project,
    provider: "claude",
    turns,
    outputTokens,
    cacheCreateTokens,
    cacheReadTokens,
    totalBytes: size
  };
  setCachedSessionMetrics(filePath, size, mtimeMs, metrics);
  return {
    ...metrics,
    recent48h: mtimeMs >= now - FORTY_EIGHT_HOURS_MS
  };
}

async function scanClaudeConsumers(homeDir, now) {
  const projectsDir = path.join(homeDir, ".claude", "projects");
  const cutoffMs = now - SEVEN_DAYS_MS;

  let projectDirs;
  try {
    projectDirs = await fsp.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(projectsDir, dir.name);
    let entries;
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const filePath = path.join(dirPath, entry.name);
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoffMs) continue;
      candidates.push({
        filePath,
        id: entry.name.slice(0, -".jsonl".length),
        slug: dir.name,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = candidates.slice(0, MAX_CLAUDE_FILES);

  const results = [];
  for (let i = 0; i < selected.length; i += 1) {
    if (i > 0 && i % YIELD_EVERY_FILES === 0) {
      await yieldEventLoop();
    }
    const item = await scanClaudeSessionFile(selected[i].filePath, { ...selected[i], now });
    if (item.turns > 0 || item.outputTokens > 0 || item.cacheCreateTokens > 0 || item.cacheReadTokens > 0) {
      results.push(item);
    }
  }
  return results;
}

async function collectCodexJsonlFiles(dirPath, cutoffMs, out = [], depth = 0) {
  if (depth > 6) return out;
  let entries;
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await collectCodexJsonlFiles(fullPath, cutoffMs, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      let stat;
      try {
        stat = await fsp.stat(fullPath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoffMs) continue;
      out.push({
        filePath: fullPath,
        id: entry.name.slice(0, -".jsonl".length),
        size: stat.size,
        mtimeMs: stat.mtimeMs
      });
    }
  }
  return out;
}

// Strictly bounded head (~32KB) + tail (~32KB) slice read: never loads giant
// Codex rollout files (which can be >1GB) into memory.
async function scanCodexSessionFile(filePath, { id, size, mtimeMs, now }) {
  const cached = getCachedSessionMetrics(filePath, size, mtimeMs);
  if (cached !== undefined) {
    return cached ? { ...cached, recent48h: mtimeMs >= now - FORTY_EIGHT_HOURS_MS } : null;
  }

  let fh;
  let headText = "";
  let tailText = "";
  let tailDistinct = false;

  try {
    fh = await fsp.open(filePath, "r");
    const headLen = Math.min(size, CODEX_SLICE_BYTES);
    if (headLen > 0) {
      const headBuf = Buffer.allocUnsafe(headLen);
      const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
      headText = headBuf.subarray(0, bytesRead).toString("utf8");
    }
    if (size > CODEX_SLICE_BYTES) {
      tailDistinct = true;
      const tailLen = Math.min(size, CODEX_SLICE_BYTES);
      const offset = Math.max(0, size - tailLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const { bytesRead } = await fh.read(tailBuf, 0, tailLen, offset);
      tailText = tailBuf.subarray(0, bytesRead).toString("utf8");
    } else {
      tailText = headText;
    }
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }

  let sessionId = id;
  let cwd = null;
  let title = "";
  let headTurns = 0;

  for (const line of headText.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(row)) continue;
    const payload = isPlainObject(row.payload) ? row.payload : null;

    if (row.type === "session_meta" && payload) {
      if (typeof payload.cwd === "string" && payload.cwd.trim()) cwd = payload.cwd.trim();
      if (typeof payload.id === "string" && payload.id.trim()) sessionId = payload.id.trim();
      else if (typeof payload.session_id === "string" && payload.session_id.trim()) sessionId = payload.session_id.trim();
    }

    if (row.type === "event_msg" && payload) {
      if (payload.type === "task_started" || payload.type === "turn_started") {
        headTurns += 1;
      }
      if (!title && payload.type === "user_message") {
        const cleaned = cleanUserTitle(payload.message ?? payload.text ?? "");
        if (cleaned) title = cleaned;
      }
    }

    if (!title && row.type === "response_item" && payload?.type === "message" && payload?.role === "user") {
      const cleaned = cleanUserTitle(extractTextContent(payload.content));
      if (cleaned) title = cleaned;
    }
  }

  let outputTokens = 0;
  let cacheCreateTokens = 0;
  let cacheReadTokens = 0;
  let totalTokens = 0;
  let tailTurns = 0;
  let explicitTurns = null;

  const tailLines = tailText.split("\n");
  for (let i = tailLines.length - 1; i >= 0; i -= 1) {
    const line = tailLines[i];
    if (!line || !line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(row)) continue;
    const payload = isPlainObject(row.payload) ? row.payload : null;
    if (!payload) continue;

    if (row.type === "event_msg" && (payload.type === "task_started" || payload.type === "turn_started")) {
      tailTurns += 1;
    }

    if (totalTokens === 0 && outputTokens === 0 && row.type === "event_msg" && payload.type === "token_count") {
      const info = isPlainObject(payload.info) ? payload.info : null;
      const usage = isPlainObject(info?.total_token_usage)
        ? info.total_token_usage
        : (isPlainObject(payload.total_token_usage) ? payload.total_token_usage : null);
      if (usage) {
        outputTokens = Math.max(0, Number(usage.output_tokens || 0) || 0);
        cacheReadTokens = Math.max(0, Number(usage.cached_input_tokens || usage.cache_read_input_tokens || 0) || 0);
        cacheCreateTokens = Math.max(0, Number(usage.cache_write_input_tokens || usage.cache_creation_input_tokens || 0) || 0);
        totalTokens = Math.max(0, Number(usage.total_tokens || 0) || 0);
        if (Number.isFinite(Number(info?.turn_count)) && Number(info.turn_count) > 0) {
          explicitTurns = Number(info.turn_count);
        }
      }
    }
  }

  const countedTurns = tailDistinct ? (headTurns + tailTurns) : headTurns;
  const turns = explicitTurns ?? (countedTurns > 0 ? countedTurns : (outputTokens > 0 || totalTokens > 0 ? 1 : 0));
  const project = projectFromCwd(cwd) ?? "codex";

  if (turns === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreateTokens === 0) {
    setCachedSessionMetrics(filePath, size, mtimeMs, null);
    return null;
  }

  const metrics = {
    id: sessionId,
    title: title || project || sessionId,
    project,
    provider: "codex",
    turns,
    outputTokens,
    cacheCreateTokens,
    cacheReadTokens,
    totalBytes: size
  };
  setCachedSessionMetrics(filePath, size, mtimeMs, metrics);
  return {
    ...metrics,
    recent48h: mtimeMs >= now - FORTY_EIGHT_HOURS_MS
  };
}

async function scanCodexConsumers(homeDir, now) {
  const sessionsDir = path.join(homeDir, ".codex", "sessions");
  const cutoffMs = now - SEVEN_DAYS_MS;
  const all = await collectCodexJsonlFiles(sessionsDir, cutoffMs);
  if (all.length === 0) return [];

  // Select up to MAX_CODEX_FILES combining largest + most recent so both heavy
  // token burners and newly active sessions are always captured.
  const bySize = [...all].sort((a, b) => b.size - a.size);
  const byMtime = [...all].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const half = Math.floor(MAX_CODEX_FILES / 2);
  const seen = new Set();
  const selected = [];
  for (const list of [bySize.slice(0, half), byMtime.slice(0, half), bySize]) {
    for (const item of list) {
      if (selected.length >= MAX_CODEX_FILES) break;
      if (seen.has(item.filePath)) continue;
      seen.add(item.filePath);
      selected.push(item);
    }
    if (selected.length >= MAX_CODEX_FILES) break;
  }

  const results = [];
  for (let i = 0; i < selected.length; i += 1) {
    if (i > 0 && i % YIELD_EVERY_FILES === 0) {
      await yieldEventLoop();
    }
    const item = await scanCodexSessionFile(selected[i].filePath, { ...selected[i], now });
    if (item) results.push(item);
  }
  return results;
}

function consumerWeight(item) {
  return (item.outputTokens * 15)
    + (item.cacheCreateTokens * 3.75)
    + (item.cacheReadTokens * 0.3)
    + (item.turns * 100)
    + (item.totalBytes * 0.01);
}

async function collectTopConsumers(homeDir, { forceRefresh = false, now = Date.now() } = {}) {
  const inFlight = topConsumersInFlight.get(homeDir);
  if (inFlight) return inFlight;

  const run = (async () => {
  const cached = topConsumersCache.get(homeDir);
  if (!forceRefresh && cached && now >= cached.at && (now - cached.at) < CONSUMERS_CACHE_TTL_MS) {
    return cached.value;
  }

  const [claudeList, codexList] = await Promise.all([
    scanClaudeConsumers(homeDir, now),
    scanCodexConsumers(homeDir, now)
  ]);

  const combined = [...claudeList, ...codexList]
    .sort((a, b) => consumerWeight(b) - consumerWeight(a))
    .slice(0, TOP_CONSUMERS_LIMIT);

  topConsumersCache.set(homeDir, { at: now, value: combined });
  return combined;
  })();
  topConsumersInFlight.set(homeDir, run);
  try {
    return await run;
  } finally {
    if (topConsumersInFlight.get(homeDir) === run) topConsumersInFlight.delete(homeDir);
  }
}

async function collectTopConsumersWithinBudget(homeDir, options, budgetMs, loader = collectTopConsumers) {
  const work = Promise.resolve().then(() => loader(homeDir, options)).catch(() => []);
  const budget = Number(budgetMs);
  if (!Number.isFinite(budget) || budget <= 0) return work;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve([]), budget);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function classifyProcessCommand(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || /^ARGS$|^COMMAND$/i.test(trimmed)) return null;
  const parts = trimmed.split(/\s+/);
  const bin0 = path.basename(parts[0] ?? "").toLowerCase();

  // Ignore shells/inspectors/grep/ps lines that merely mention agent names in arguments.
  if (["ps", "grep", "egrep", "fgrep", "rg", "pgrep", "pkill", "awk", "sed", "tail", "head", "cat", "less"].includes(bin0)) {
    return null;
  }

  // Direct binary invocations
  if (bin0 === "claude" || bin0 === "claude-code") return "claude";
  if (bin0 === "codex") return "codex";
  if (bin0 === "agy" || bin0 === "antigravity") return "antigravity";

  // Node / env wrapper invocations (e.g. `node /path/to/claude-code/cli.js`)
  if (["node", "nodejs", "bun", "deno", "env"].includes(bin0)) {
    const target = String(parts[1] ?? "").toLowerCase();
    const targetBase = path.basename(target);
    if (targetBase === "claude" || targetBase === "claude-code" || /\/claude-code\/(?:cli|bin)/.test(target)) {
      return "claude";
    }
    if (targetBase === "codex" || /\/@openai\/codex\//.test(target) && !targetBase.includes("host")) {
      return "codex";
    }
    if (targetBase === "agy" || targetBase === "antigravity") {
      return "antigravity";
    }
  }

  // Antigravity language server binary (macOS / Linux)
  if (/^language_server_/.test(bin0) && /antigravity/i.test(trimmed)) {
    return "antigravity";
  }

  return null;
}

function countProcessesFromLines(lines) {
  const counts = { claude: 0, codex: 0, antigravity: 0 };
  for (const line of lines) {
    const kind = classifyProcessCommand(line);
    if (kind) counts[kind] += 1;
  }
  return counts;
}

async function collectActiveProcesses(listProcesses) {
  const fallback = { claude: 0, codex: 0, antigravity: 0 };
  try {
    if (typeof listProcesses === "function") {
      const raw = await listProcesses();
      if (isPlainObject(raw)) {
        return {
          claude: Math.max(0, Number(raw.claude || 0) || 0),
          codex: Math.max(0, Number(raw.codex || 0) || 0),
          antigravity: Math.max(0, Number(raw.antigravity || 0) || 0)
        };
      }
      if (Array.isArray(raw)) return countProcessesFromLines(raw);
      if (typeof raw === "string") return countProcessesFromLines(raw.split("\n"));
      return fallback;
    }
    const { stdout } = await execFileAsync("ps", ["-eo", "args"], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024
    });
    return countProcessesFromLines(String(stdout ?? "").split("\n"));
  } catch {
    return fallback;
  }
}

function resolveSmartModelRouting(preferences) {
  if (typeof preferences?.smartModelRouting === "boolean") {
    return preferences.smartModelRouting;
  }
  return true;
}

export async function collectLoadBalancerStatus({
  env = process.env,
  homeDir = os.homedir(),
  fetchImpl = globalThis.fetch,
  preferences = null,
  forceRefresh = false,
  now = Date.now(),
  listProcesses = null,
  topConsumersBudgetMs = null,
  topConsumersLoader = null
} = {}) {
  const smartModelRouting = resolveSmartModelRouting(preferences);
  const cacheKey = `${homeDir}|${proxyCacheKey(env)}`;
  const cached = fullStatusCache.get(cacheKey);
  if (!forceRefresh && cached && now >= cached.at && (now - cached.at) < FULL_CACHE_TTL_MS) {
    return {
      ...cached.value,
      providers: applyProviderCooldowns(cached.value.providers, now),
      smartModelRouting
    };
  }

  const [
    authById,
    quotaGuard,
    subagentModel,
    proxyHealth,
    antigravityReady,
    activeProcesses,
    topConsumers
  ] = await Promise.all([
    readRosterAuthMetadata(homeDir, env, { fetchImpl }),
    readQuotaGuardState(homeDir),
    readClaudeSubagentModel(homeDir, env),
    probeProxyAvailableProviders({ env, fetchImpl, forceRefresh, now }),
    checkAntigravityReady(homeDir, env),
    collectActiveProcesses(listProcesses),
    collectTopConsumersWithinBudget(
      homeDir,
      { forceRefresh, now },
      topConsumersBudgetMs,
      topConsumersLoader ?? collectTopConsumers
    )
  ]);

  const qgAccounts = isPlainObject(quotaGuard?.accounts) ? quotaGuard.accounts : {};
  const qgHolds = isPlainObject(quotaGuard?.owned_holds) ? quotaGuard.owned_holds : {};

  // Build unified account roster: all auth files on disk + any observed account in quota-guard.accounts.
  // (Never invent ghost accounts from stale owned_holds whose auth files were removed.)
  const accountIds = new Set([...authById.keys(), ...Object.keys(qgAccounts)]);
  if (accountIds.size === 0) {
    for (const id of Object.keys(qgHolds)) accountIds.add(id);
  }

  const accountsByProvider = { claude: [], codex: [], antigravity: [] };
  for (const id of [...accountIds].sort()) {
    const authMeta = authById.get(id) ?? null;
    const isRemoteAuth = authMeta?.source === "remote";
    const record = buildAccountRecord(
      id,
      authMeta,
      isRemoteAuth ? null : (qgAccounts[id] ?? null),
      isRemoteAuth ? null : (qgHolds[id] ?? null),
      now
    );
    if (record && accountsByProvider[record.provider]) {
      accountsByProvider[record.provider].push(record);
    }
  }

  const providers = PROVIDER_META.map(({ id, label }) => {
    const accounts = accountsByProvider[id] ?? [];
    const totalAccounts = accounts.length;
    const activeAccounts = accounts.filter((a) => a.status === "active" && !a.disabled).length;
    const models = Array.isArray(proxyHealth?.providerModels?.[id]) ? [...proxyHealth.providerModels[id]] : [];
    const availableModels = models.length;
    const nextResetAt = earliestFutureResetIso(accounts, now);
    const status = deriveProviderStatus({
      id,
      activeAccounts,
      totalAccounts,
      availableModels,
      proxyChecked: Boolean(proxyHealth?.checked),
      antigravityReady
    });
    return {
      id,
      label,
      activeAccounts,
      totalAccounts,
      availableModels,
      models,
      nextResetAt,
      status: proxyHealth.catalogIssue && status === "healthy" ? "unknown" : status,
      accounts
    };
  });

  const payload = {
    ok: true,
    checkedAt: new Date(now).toISOString(),
    proxyBaseUrl: proxyHealth?.baseUrl ?? null,
    ...(proxyHealth.catalogIssue ? { catalogIssue: proxyHealth.catalogIssue } : {}),
    smartModelRouting,
    subagentModel,
    activeProcesses,
    providers,
    topConsumers
  };

  fullStatusCache.set(cacheKey, { at: now, value: payload });
  return {
    ...payload,
    providers: applyProviderCooldowns(payload.providers, now)
  };
}
