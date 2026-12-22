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

export const MODEL_UNAVAILABLE_ERROR_RE = /\bunknown provider for model\b|\bmodel_not_found\b|\bauth_not_found\b|\bauth_unavailable\b|\bno auth available\b|\bno available accounts\b|\ball accounts (?:are )?(?:disabled|exhausted|unavailable)\b|\ball\s+credentials\s+for\s+model\b[^.\n]{0,80}\bcooling\s+down|\brate_limit_error\b|\brequest\s+rejected\s*\(429\)|\bexceed\s+your\s+account['’]?s?\s+rate\s+limit|\bprovider (?:is )?(?:disabled|unavailable)\b|\bunsupported model\b|\binvalid model\b|\bdoes not have access to model\b|\bselected model is at capacity\b|\bmodel is (?:currently )?at capacity\b|\bmodel_capacity_exhausted\b|\bprefill_queue_overloaded\b|\bserver_overloaded\b|\bserver_is_overloaded\b|\bservice_unavailable_error\b|503\s+Service\s+Unavailable|Our servers are currently overloaded|\bmodel\s+[`"']?[A-Za-z0-9._:/-]{2,64}[`"']?\s+(?:is\s+)?(?:not\s+(?:found|available|supported)|does not exist|unavailable)/i;

export const PROVIDER_ENV_CONFIG_ERROR_RE = /\bmissing environment variable:\s*[`"']?[A-Z][A-Z0-9_]*[`"']?/i;

export function isProviderEnvOrConfigError(text) {
  return PROVIDER_ENV_CONFIG_ERROR_RE.test(String(text ?? ""));
}

const RATE_LIMIT_OR_COOLDOWN_RE = /\ball\s+credentials\s+for\s+model\b[^.\n]{0,80}\bcooling\s+down|\brate[_ -]?limit(?:_error)?\b|\brequest\s+rejected\s*\(429\)|\b(?:http|status(?:\s+code)?)\s*429\b|\bexceed\s+your\s+account['’]?s?\s+rate\s+limit/i;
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
  codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.1-terra"],
  claude: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-sonnet-5-5"],
  antigravity: ["gemini-4-neon", "gemini-4-carbon-high"]
});

const cacheByProxy = new Map();
const modelFailureEvents = new Map();

function telemetryKey(provider, model) {
  const normModel = String(model ?? "").trim().toLowerCase();
  if (!normModel) return null;
  const rawProv = String(provider ?? "").trim().toLowerCase().split("/")[0] || inferProviderFamilyFromModel(normModel) || "unknown";
  return `${rawProv}:${normModel}`;
}

export function recordModelTransientFailure(provider, model, kind = "overloaded", now = Date.now()) {
  const key = telemetryKey(provider, model);
  if (!key) return 0;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = ts - MODEL_FAILURE_WINDOW_MS;
  const existing = (modelFailureEvents.get(key) ?? []).filter((e) => e.at >= cutoff);
  existing.push({ at: ts, kind: String(kind ?? "overloaded").trim().toLowerCase() || "overloaded" });
  if (existing.length > MODEL_FAILURE_MAX_EVENTS) {
    existing.splice(0, existing.length - MODEL_FAILURE_MAX_EVENTS);
  }
  modelFailureEvents.set(key, existing);
  if (modelFailureEvents.size > MODEL_FAILURE_MAX_KEYS) {
    const oldestKey = modelFailureEvents.keys().next().value;
    if (oldestKey !== undefined) modelFailureEvents.delete(oldestKey);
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
  if (provider === "codex") {
    if (m === "gpt-6.3-astra") return 520;
    if (m === "gpt-6.2-sol") return 500;
    if (/gpt-6\.3/.test(m) && !/image/.test(m)) return 480;
    if (/gpt-6\.2/.test(m) && !/image/.test(m)) return 460;
    if (/gpt-6\.1/.test(m) && !/image/.test(m)) return 420;
    if (/gpt-6/.test(m) && !/image/.test(m)) return 380;
    if (/codex/.test(m) && !/auto-review/.test(m)) return 350;
    if (/image|auto-review/.test(m)) return -100;
    return 200;
  }
  if (provider === "claude") {
    if (/opus-5-6|opus-5\.6/.test(m)) return 540;
    if (/sonnet-5-6|sonnet-5\.6/.test(m)) return 510;
    if (/opus-5-5|opus-5\.5/.test(m)) return 500;
    if (/sonnet-5-5|sonnet-5\.5/.test(m)) return 460;
    if (/opus/.test(m)) return 420;
    if (/sonnet/.test(m)) return 380;
    if (/haiku/.test(m)) return 240;
    return 200;
  }
  if (provider === "antigravity") {
    if (/gemini-4-neon/.test(m)) return 500;
    if (/gemini-4-carbon-high/.test(m)) return 500;
    if (/gemini-4-carbon/.test(m)) return 450;
    if (/gemini-4/.test(m)) return 400;
    return 200;
  }
  return 100;
}

function rankModelForProvider(provider, modelId, preferredModel = null, now = Date.now()) {
  const m = String(modelId ?? "").toLowerCase();
  const base = baseRankModelForProvider(provider, m);
  if (base <= 0) return base;
  const penalty = getModelDegradationPenalty(provider, m, now);
  if (penalty > 0) {
    // A degraded model loses its preferredModel bonus and is demoted below
    // healthier peers so failover does not pile onto an overloaded model.
    return base - penalty;
  }
  if (preferredModel && m === String(preferredModel).toLowerCase()) return 1000;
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
  if (!forceCrossProvider && normFailedProv && allowed.has(normFailedProv) && checked) {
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
