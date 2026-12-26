// Live model/provider availability probe for local or Tailscale unmetered model
// proxies (e.g. cli-proxy-api on 100.99.3.113:8318). Used for fast, safe
// autonomous failover when an entire provider family (such as all Claude OAuth
// accounts under quota guard) is temporarily disabled on the proxy while
// another provider family (such as Codex / gpt-6.2-sol) remains healthy.

import { createHash } from "node:crypto";
import { defaultPriorityModels, priorityModelFor, priorityOrder } from "./provider-priority.js";

const PROXY_HEALTH_TTL_MS = 20_000;
const PROXY_HEALTH_TIMEOUT_MS = 6_000;
const PROXY_STALE_FALLBACK_MAX_MS = 5 * 60_000;
const PROXY_RETRY_DELAY_MS = 150;
const MODEL_FAILURE_WINDOW_MS = 10 * 60_000;
const MODEL_FAILURE_MAX_EVENTS = 50;
const MODEL_FAILURE_MAX_KEYS = 200;
const DEFAULT_PROVIDER_COOLDOWN_MS = 10 * 60_000;
const MAX_PROVIDER_COOLDOWN_MS = 6 * 60 * 60_000;

export const MODEL_UNAVAILABLE_ERROR_RE = /\bunknown provider for model\b|\bmodel_not_found\b|\bauth_not_found\b|\bauth_unavailable\b|\bno auth available\b|\bno available accounts\b|\ball accounts (?:are )?(?:disabled|exhausted|unavailable)\b|\ball\s+credentials\s+for\s+model\b(?:[^.\n]|\.(?=\d)){0,80}\bcooling\s+down|\brate_limit_error\b|\brequest\s+rejected\s*\(429\)|\bexceed\s+your\s+account['’]?s?\s+rate\s+limit|\bprovider (?:is )?(?:disabled|unavailable)\b|\bunsupported model\b|\binvalid model\b|\bdoes not have access to model\b|\bselected model is at capacity\b|\bmodel is (?:currently )?at capacity\b|\bmodel_capacity_exhausted\b|\bprefill_queue_overloaded\b|\bserver_overloaded\b|\bserver_is_overloaded\b|\bservice_unavailable_error\b|503\s+Service\s+Unavailable|Our servers are currently overloaded|\bmodel\s+[`"']?[A-Za-z0-9._:/-]{2,64}[`"']?\s+(?:is\s+)?(?:not\s+(?:found|available|supported)|does not exist|unavailable)/i;

export const PROVIDER_ENV_CONFIG_ERROR_RE = /\bmissing environment variable:\s*[`"']?[A-Z][A-Z0-9_]*[`"']?/i;

export function isProviderEnvOrConfigError(text) {
  return PROVIDER_ENV_CONFIG_ERROR_RE.test(String(text ?? ""));
}

export const POOL_COOLDOWN_ERROR_RE = /\ball\s+credentials\b(?:[^.\n]|\.(?=\d)){0,80}\bcooling\s+down|\bcredential_quota\b|\bmodel_cooldown\b/i;
const RATE_LIMIT_OR_COOLDOWN_RE = /\ball\s+credentials\s+for\s+model\b(?:[^.\n]|\.(?=\d)){0,80}\bcooling\s+down|\brate[_ -]?limit(?:_error)?\b|\brequest\s+rejected\s*\(429\)|\b(?:http|status(?:\s+code)?)\s*429\b|\bexceed\s+your\s+account['’]?s?\s+rate\s+limit/i;
const PROVIDER_FAILOVER_REASON_RE = /\[system\s+error\]|\b(?:api\s+error|request\s+rejected\s*\((?:429|50[234])\)|cooling\s+down|overloaded|service_unavailable|auth_unavailable|usage\s+limit|out\s+of\s+credits|unblock-session-error|session\s+hit\s+an\s+error|quota\s+(?:exceeded|limit))\b/i;
const MENTIONED_MODEL_ID_RE = /\bmodel\s+[`"']?([a-z0-9][a-z0-9._:/-]*[-./:0-9][a-z0-9._:/-]*)[`"']?/i;

export function isRateLimitOrCooldownError(text) {
  return RATE_LIMIT_OR_COOLDOWN_RE.test(String(text ?? ""));
}

export function isProviderFailoverErrorReason(reason, threadError = null) {
  if (threadError?.kind || threadError?.text) return true;
  const combined = `${String(reason ?? "")} ${String(threadError?.text ?? "")}`;
  return isModelUnavailableError(combined)
    || isRateLimitOrCooldownError(combined)
    || PROVIDER_FAILOVER_REASON_RE.test(combined);
}

export function extractMentionedModelId(text) {
  const match = String(text ?? "").match(MENTIONED_MODEL_ID_RE);
  return match ? match[1].toLowerCase() : null;
}

export const DEFAULT_FALLBACK_MODELS = Object.freeze(defaultPriorityModels());

// Extra models to try after the configured one when the proxy cannot be listed.
// The provider order itself comes from the `providerPriority` preference.
const UNCHECKED_FALLBACK_CANDIDATES = Object.freeze({
  codex: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"],
  claude: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5"],
  antigravity: ["gemini-4-neon", "gemini-4-carbon-high"]
});

const cacheByProxy = new Map();
const modelFailureEvents = new Map();
const providerCooldowns = new Map();

function normalizeProviderId(provider, model = null) {
  const raw = String(provider ?? "").trim().toLowerCase().split("/")[0];
  if (raw) return raw;
  return model ? inferProviderFamilyFromModel(model) : null;
}

export function parseRetryAfterMs(text, defaultMs = DEFAULT_PROVIDER_COOLDOWN_MS) {
  const s = String(text ?? "");
  const durMatch = /(?:retry\s+(?:after|in)|try\s+again\s+in|cooldown(?:\s+(?:for|of))?|wait(?:ing)?(?:\s+for)?)\s+(?:about\s+)?(?=\d+\s*[hms])(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i.exec(s);
  if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3])) {
    const totalMs = (Number(durMatch[1] || 0) * 3600 + Number(durMatch[2] || 0) * 60 + Number(durMatch[3] || 0)) * 1000;
    if (totalMs > 0) return Math.min(MAX_PROVIDER_COOLDOWN_MS, totalMs);
  }
  const headerMatch = /\bretry-after\s*[:=]\s*(\d+)\b/i.exec(s);
  if (headerMatch) {
    const secs = Number(headerMatch[1]);
    if (secs > 0) return Math.min(MAX_PROVIDER_COOLDOWN_MS, secs * 1000);
  }
  return defaultMs;
}

export function recordProviderCooldown(provider, { retryAfterMs = DEFAULT_PROVIDER_COOLDOWN_MS, reason = "rate_limit", now = Date.now() } = {}) {
  const norm = normalizeProviderId(provider);
  if (!norm) return null;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const rawMs = Number(retryAfterMs);
  const ms = Math.max(1_000, Math.min(MAX_PROVIDER_COOLDOWN_MS, Number.isFinite(rawMs) && rawMs > 0 ? rawMs : DEFAULT_PROVIDER_COOLDOWN_MS));
  const existing = providerCooldowns.get(norm);
  const until = Math.max(existing && existing.until > ts ? existing.until : 0, ts + ms);
  const entry = { until, reason: String(reason ?? "rate_limit").trim().toLowerCase() || "rate_limit", recordedAt: ts };
  providerCooldowns.set(norm, entry);
  return { provider: norm, ...entry };
}

export function clearProviderCooldown(provider = null) {
  if (!provider) {
    providerCooldowns.clear();
    return;
  }
  const norm = normalizeProviderId(provider);
  if (norm) providerCooldowns.delete(norm);
}

export function getProviderCooldown(provider, now = Date.now()) {
  const norm = normalizeProviderId(provider);
  if (!norm) return null;
  const entry = providerCooldowns.get(norm);
  if (!entry) return null;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (entry.until <= ts) {
    providerCooldowns.delete(norm);
    return null;
  }
  return { provider: norm, ...entry };
}

export function getCoolingProviders(now = Date.now()) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const out = [];
  for (const [prov, entry] of providerCooldowns.entries()) {
    if (!entry || entry.until <= ts) {
      providerCooldowns.delete(prov);
    } else {
      out.push(prov);
    }
  }
  return out.sort();
}

function telemetryKey(provider, model) {
  const normModel = String(model ?? "").trim().toLowerCase();
  if (!normModel) return null;
  const rawProv = normalizeProviderId(provider, normModel) || "unknown";
  return `${rawProv}:${normModel}`;
}

export function recordModelTransientFailure(provider, model, kind = "overloaded", now = Date.now(), opts = null) {
  const key = telemetryKey(provider, model);
  if (!key) return 0;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const normKind = String(kind ?? "overloaded").trim().toLowerCase() || "overloaded";
  const cutoff = ts - MODEL_FAILURE_WINDOW_MS;
  const existing = (modelFailureEvents.get(key) ?? []).filter((e) => e.at >= cutoff);
  existing.push({ at: ts, kind: normKind });
  if (existing.length > MODEL_FAILURE_MAX_EVENTS) {
    existing.splice(0, existing.length - MODEL_FAILURE_MAX_EVENTS);
  }
  modelFailureEvents.set(key, existing);
  if (modelFailureEvents.size > MODEL_FAILURE_MAX_KEYS) {
    const oldestKey = modelFailureEvents.keys().next().value;
    if (oldestKey !== undefined) modelFailureEvents.delete(oldestKey);
  }
  if (opts?.poolExhausted === true || normKind === "rate_limit" || normKind === "cooldown" || normKind === "pool_exhausted") {
    const retryAfterMs = opts?.retryAfterMs ?? parseRetryAfterMs(opts?.message, DEFAULT_PROVIDER_COOLDOWN_MS);
    recordProviderCooldown(normalizeProviderId(provider, model), { retryAfterMs, reason: normKind, now: ts });
  }
  return existing.length;
}

export function getModelDegradationPenalty(provider, model, now = Date.now()) {
  const key = telemetryKey(provider, model);
  if (!key) return 0;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = ts - MODEL_FAILURE_WINDOW_MS;
  const events = modelFailureEvents.get(key);
  if (!events?.length) return 0;
  const fresh = events.filter((e) => e.at >= cutoff);
  if (fresh.length === 0) {
    modelFailureEvents.delete(key);
    return 0;
  }
  if (fresh.length !== events.length) {
    modelFailureEvents.set(key, fresh);
  }
  let penalty = 0;
  for (const ev of fresh) {
    if (ev.kind === "auth_unavailable" || ev.kind === "provider-auth" || ev.kind === "capacity") {
      penalty += 180;
    } else {
      penalty += 150;
    }
  }
  return Math.min(480, penalty);
}

export function clearModelFailureTelemetry() {
  modelFailureEvents.clear();
  providerCooldowns.clear();
}

export function isModelUnavailableError(text) {
  return MODEL_UNAVAILABLE_ERROR_RE.test(String(text ?? ""));
}

export function inferProviderFamilyFromModel(modelId, owner) {
  const m = String(modelId ?? "").trim().toLowerCase();
  if (!m) return null;
  if (/^(?:openai|codex)$/i.test(owner)) return "codex";
  if (/^(?:anthropic|claude)$/i.test(owner)) return "claude";
  if (/^(?:google|gemini|antigravity)$/i.test(owner)) return "antigravity";
  if (/claude|opus|sonnet|haiku/.test(m)) return "claude";
  if (/gemini|carbon|argon|neon|antigravity/.test(m)) return "antigravity";
  if (/gpt|codex|\bo[134]\b|sol|luna|terra|astra/.test(m)) return "codex";
  return null;
}

export function isPrivateProxyUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".ts.net")) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function resolveProxyConfig(env = process.env) {
  const candidates = [
    // A private proxy must use its pool credential. Generic API keys may be
    // present in the daemon's ambient environment and are often invalid at
    // the private proxy, which would make a healthy pool look unavailable.
    { url: env?.ANTHROPIC_BASE_URL, key: env?.ANTHROPIC_AUTH_TOKEN || env?.CODEX_LB_API_KEY || env?.ANTHROPIC_API_KEY },
    { url: env?.OPENAI_BASE_URL, key: env?.CODEX_LB_API_KEY || env?.OPENAI_API_KEY || env?.ANTHROPIC_AUTH_TOKEN || env?.ANTHROPIC_API_KEY }
  ];
  for (const c of candidates) {
    if (isPrivateProxyUrl(c.url)) {
      const normalized = String(c.url).trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
      return { baseUrl: normalized, apiKey: typeof c.key === "string" && c.key.trim() ? c.key.trim() : null };
    }
  }
  return null;
}

// Never reuse an account's model list after a credential rotation. Keep
// the fingerprint internal; it isn't part of the health response.
export function proxyCacheKey(env) {
  const cfg = resolveProxyConfig(env);
  return createHash("sha256").update(JSON.stringify(cfg)).digest("hex");
}

export function clearProxyHealthCache() {
  cacheByProxy.clear();
  modelFailureEvents.clear();
  providerCooldowns.clear();
}

export async function probeProxyAvailableProviders({
  env = process.env,
  fetchImpl = globalThis.fetch,
  forceRefresh = false,
  timeoutMs = PROXY_HEALTH_TIMEOUT_MS,
  now = Date.now()
} = {}) {
  const cfg = resolveProxyConfig(env);
  if (!cfg || typeof fetchImpl !== "function") {
    return {
      checked: false,
      baseUrl: null,
      availableModels: [],
      availableProviders: new Set(),
      providerModels: {}
    };
  }

  const cacheKey = proxyCacheKey(env);
  const previousEntry = cacheByProxy.get(cacheKey) ?? null;
  if (forceRefresh) cacheByProxy.delete(cacheKey);
  const cached = cacheByProxy.get(cacheKey);
  if (cached && now >= cached.at && (now - cached.at) < PROXY_HEALTH_TTL_MS) {
    return cached.value;
  }

  const fetchOnce = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || PROXY_HEALTH_TIMEOUT_MS));
    timer.unref?.();
    try {
      const headers = { Accept: "application/json" };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const res = await fetchImpl(`${cfg.baseUrl}/v1/models`, {
        method: "GET",
        redirect: "error",
        headers,
        signal: controller.signal
      });
      if (!res?.ok) {
        return {
          ok: false,
          httpStatus: res?.status ?? 0,
          value: {
            checked: false,
            catalogIssue: [401, 403].includes(res?.status) ? "authorization" : "unavailable",
            baseUrl: cfg.baseUrl,
            availableModels: [],
            availableProviders: new Set(),
            providerModels: {}
          }
        };
      }
      const body = await res.json();
      if (!Array.isArray(body?.data) && !Array.isArray(body?.models)) throw new Error("Missing model list");
      const rawList = Array.isArray(body?.data) ? body.data : (Array.isArray(body?.models) ? body.models : []);
      const availableModels = [];
      const availableProviders = new Set();
      const providerModels = {};
      for (const item of rawList) {
        const id = (typeof item === "string" ? item : typeof item?.id === "string" ? item.id : "").trim();
        if (!id) continue;
        availableModels.push(id);
        const fam = inferProviderFamilyFromModel(id, item?.owned_by ?? item?.provider);
        if (fam) {
          availableProviders.add(fam);
          providerModels[fam] ??= [];
          if (!providerModels[fam].includes(id)) providerModels[fam].push(id);
        }
      }
      if (rawList.length && !availableModels.length) throw new Error("Invalid model list");
      return {
        ok: true,
        value: {
          checked: true,
          baseUrl: cfg.baseUrl,
          availableModels,
          availableProviders,
          providerModels
        }
      };
    } finally {
      clearTimeout(timer);
    }
  };

  let lastResult = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const outcome = await fetchOnce();
      if (outcome.ok) {
        cacheByProxy.set(cacheKey, { at: now, value: outcome.value });
        return outcome.value;
      }
      // Do not retry explicit HTTP errors (401/403 auth, 503 unavailable, etc.).
      return outcome.value;
    } catch {
      lastResult = {
        checked: false,
        catalogIssue: "unavailable",
        baseUrl: cfg.baseUrl,
        availableModels: [],
        availableProviders: new Set(),
        providerModels: {}
      };
      if (attempt === 0) {
        await new Promise((resolve) => {
          setTimeout(resolve, PROXY_RETRY_DELAY_MS);
        });
      }
    }
  }
  if (!forceRefresh && previousEntry?.value?.checked && now >= previousEntry.at && (now - previousEntry.at) < PROXY_STALE_FALLBACK_MAX_MS) {
    return previousEntry.value;
  }
  return lastResult;
}

function baseRankModelForProvider(provider, modelId) {
  const m = String(modelId ?? "").toLowerCase();
  if (/image|auto-review|embedding|moderation|realtime|audio|transcrib|tts/.test(m)) return -100;
  // Strip 8-digit YYYYMMDD snapshot date suffixes (e.g. claude-3-7-sonnet-20250219,
  // claude-opus-4-20250514) before parsing semantic versions so snapshots can never
  // outscore current flagship releases.
  const clean = m.replace(/-\d{8}(?=$|[^0-9])/g, "");
  // The unversioned Opus 5 alias is retired. It can still appear in an older
  // CLIProxyAPI catalog, but must never be selected when 5.6 or 5.5 is absent
  // from the current preference list. The caller may still choose a different
  // provider rather than silently downgrading to this alias.
  if (provider === "claude" && /^claude[-/]?opus[- ]?5$/.test(clean)) return -100;
  if (provider === "codex") {
    const gv = /gpt-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(clean);
    if (gv) {
      const major = Number(gv[1]) || 0;
      const minor = Number(gv[2]) || 0;
      const tier = clean.includes("astra") ? 95 : clean.includes("sol") ? 90 : clean.includes("terra") ? 70 : (clean.includes("luna") || clean.includes("mini") || clean.includes("nano")) ? 25 : 60;
      return major * 100_000 + minor * 1_000 + tier * 10;
    }
    if (/codex/.test(clean)) return 350;
    return 200;
  }
  if (provider === "claude") {
    const cv = /(?:opus|sonnet|haiku|fable)-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(clean)
      ?? /claude-(\d{1,2})(?:[.-](\d{1,2}))?-(?:opus|sonnet|haiku)/.exec(clean);
    if (cv) {
      const major = Number(cv[1]) || 0;
      const minor = Number(cv[2]) || 0;
      if (major < 5 || (major === 5 && minor < 5)) return -100;
      const tier = clean.includes("opus") ? 95 : clean.includes("fable") ? 80 : clean.includes("sonnet") ? 70 : clean.includes("haiku") ? 30 : 50;
      return major * 100_000 + minor * 1_000 + tier * 10;
    }
    if (/opus/.test(clean)) return 420;
    if (/sonnet/.test(clean)) return 380;
    if (/haiku/.test(clean)) return 240;
    return 200;
  }
  if (provider === "antigravity") {
    const av = /gemini-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(clean);
    if (av) {
      const major = Number(av[1]) || 0;
      const minor = Number(av[2]) || 0;
      const tier = clean.includes("neon") ? 95 : (clean.includes("carbon-high") || clean.includes("pro")) ? 90 : clean.includes("argon-high") ? 80 : clean.includes("carbon") ? 75 : 60;
      return major * 100_000 + minor * 1_000 + tier * 10;
    }
    return 200;
  }
  return 100;
}

// Returns the highest-ranked live model advertised by the load balancer for
// each provider family so priority buckets automatically track new releases.
export function latestProxyModelsByProvider(proxyHealth, { isDenied = () => false } = {}) {
  const out = {};
  if (!proxyHealth?.checked || !proxyHealth?.providerModels) return out;
  for (const prov of ["codex", "claude", "antigravity"]) {
    const models = (proxyHealth.providerModels[prov] ?? [])
      .filter((m) => m && !isDenied(m) && baseRankModelForProvider(prov, m) > 0);
    if (!models.length) continue;
    models.sort((a, b) => baseRankModelForProvider(prov, b) - baseRankModelForProvider(prov, a));
    out[prov] = models[0];
  }
  return out;
}

function rankModelForProvider(provider, modelId, preferredModel = null, now = Date.now()) {
  const m = String(modelId ?? "").toLowerCase();
  const base = baseRankModelForProvider(provider, m);
  if (base <= 0) return base;
  const penalty = getModelDegradationPenalty(provider, m, now);
  if (penalty > 0) {
    // A degraded model loses its preferredModel bonus and is demoted below
    // healthier peers so failover does not pile onto an overloaded model.
    return base - penalty * 10;
  }
  if (preferredModel && m === String(preferredModel).toLowerCase()) return base + 500;
  return base;
}

export function pickHealthyProviderAndModel({
  failedProvider = null,
  failedModel = null,
  proxyHealth = null,
  preferences = null,
  allowedProviders = ["claude", "codex", "antigravity"],
  forceCrossProvider = false,
  exhaustedProviders = [],
  now = Date.now()
} = {}) {
  const exhausted = new Set((exhaustedProviders instanceof Set ? [...exhaustedProviders] : (Array.isArray(exhaustedProviders) ? exhaustedProviders : []))
    .map((p) => String(p ?? "").trim().toLowerCase()).filter(Boolean));
  for (const cooling of getCoolingProviders(now)) exhausted.add(cooling);
  const normFailedProv = String(failedProvider ?? inferProviderFamilyFromModel(failedModel) ?? "").trim().toLowerCase() || null;
  const normFailedModel = String(failedModel ?? "").trim().toLowerCase() || null;
  const allowed = new Set((allowedProviders ?? []).map((p) => String(p).trim().toLowerCase()).filter(Boolean));
  const checked = Boolean(proxyHealth?.checked);

  const pickBestModel = (prov, excludeFailed = false) => {
    const prefModel = priorityModelFor(preferences, prov) ?? DEFAULT_FALLBACK_MODELS[prov];
    if (checked && (prov === "claude" || prov === "codex")) {
      const liveModels = (proxyHealth.providerModels?.[prov] ?? [])
        .filter((m) => !excludeFailed || !normFailedModel || m.toLowerCase() !== normFailedModel)
        .filter((m) => baseRankModelForProvider(prov, m) > 0);
      if (liveModels.length === 0) return null;
      liveModels.sort((a, b) => rankModelForProvider(prov, b, prefModel, now) - rankModelForProvider(prov, a, prefModel, now));
      return liveModels[0];
    }
    const candidates = [...new Set([prefModel, ...(UNCHECKED_FALLBACK_CANDIDATES[prov] ?? []), DEFAULT_FALLBACK_MODELS[prov]].filter(Boolean))]
      .filter((m) => !excludeFailed || !normFailedModel || m.toLowerCase() !== normFailedModel);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => rankModelForProvider(prov, b, prefModel, now) - rankModelForProvider(prov, a, prefModel, now));
    return candidates[0];
  };

  // 1. Try another healthy model on the SAME provider first (only if proxy confirms
  //    at least one different model on that provider is live, and cross-provider was not forced).
  if (!forceCrossProvider && normFailedProv && allowed.has(normFailedProv) && !exhausted.has(normFailedProv) && checked) {
    const sameProvModel = pickBestModel(normFailedProv, true);
    if (sameProvModel) {
      return { provider: normFailedProv, model: sameProvModel, sameProvider: true };
    }
  }

  // 2. Otherwise fail over to a healthy alternate provider family.
  const order = priorityOrder(preferences);
  for (const candidateProv of order) {
    if (!allowed.has(candidateProv) || candidateProv === normFailedProv || exhausted.has(candidateProv)) continue;
    const chosenModel = pickBestModel(candidateProv, false);
    if (chosenModel) {
      return { provider: candidateProv, model: chosenModel, sameProvider: false };
    }
  }

  return null;
}
