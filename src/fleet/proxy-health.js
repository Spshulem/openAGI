// Live model/provider availability probe for local or Tailscale unmetered model
// proxies (e.g. cli-proxy-api on 100.99.3.113:8318). Used for fast, safe
// autonomous failover when an entire provider family (such as all Claude OAuth
// accounts under quota guard) is temporarily disabled on the proxy while
// another provider family (such as Codex / gpt-6.2-sol) remains healthy.

const PROXY_HEALTH_TTL_MS = 20_000;
const PROXY_HEALTH_TIMEOUT_MS = 1_500;

export const MODEL_UNAVAILABLE_ERROR_RE = /\bunknown provider for model\b|\bmodel_not_found\b|\bauth_not_found\b|\bno auth available\b|\bno available accounts\b|\ball accounts (?:are )?(?:disabled|exhausted|unavailable)\b|\bprovider (?:is )?(?:disabled|unavailable)\b|\bunsupported model\b|\binvalid model\b|\bdoes not have access to model\b|\bselected model is at capacity\b|\bmodel is (?:currently )?at capacity\b|\bmodel_capacity_exhausted\b|\bprefill_queue_overloaded\b|\bserver_overloaded\b|\bmodel\s+[`"']?[A-Za-z0-9._:/-]{2,64}[`"']?\s+(?:is\s+)?(?:not\s+(?:found|available|supported)|does not exist|unavailable)/i;

export const DEFAULT_FALLBACK_MODELS = Object.freeze({
  claude: "claude-opus-5-5",
  codex: "gpt-6.2-sol",
  antigravity: "gemini-4-carbon-high"
});

const PROVIDER_FALLBACK_ORDER = Object.freeze({
  claude: ["codex", "antigravity"],
  codex: ["claude", "antigravity"],
  antigravity: ["codex", "claude"]
});

const cacheByBaseUrl = new Map();

export function isModelUnavailableError(text) {
  return MODEL_UNAVAILABLE_ERROR_RE.test(String(text ?? ""));
}

export function inferProviderFamilyFromModel(modelId) {
  const m = String(modelId ?? "").trim().toLowerCase();
  if (!m) return null;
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
    { url: env?.ANTHROPIC_BASE_URL, key: env?.ANTHROPIC_API_KEY || env?.ANTHROPIC_AUTH_TOKEN || env?.CODEX_LB_API_KEY },
    { url: env?.OPENAI_BASE_URL, key: env?.CODEX_LB_API_KEY || env?.OPENAI_API_KEY || env?.ANTHROPIC_API_KEY }
  ];
  for (const c of candidates) {
    if (isPrivateProxyUrl(c.url)) {
      const normalized = String(c.url).trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
      return { baseUrl: normalized, apiKey: typeof c.key === "string" && c.key.trim() ? c.key.trim() : null };
    }
  }
  return null;
}

export function clearProxyHealthCache() {
  cacheByBaseUrl.clear();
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

  const cached = cacheByBaseUrl.get(cfg.baseUrl);
  if (!forceRefresh && cached && (now - cached.at) < PROXY_HEALTH_TTL_MS) {
    return cached.value;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || PROXY_HEALTH_TIMEOUT_MS));
  timer.unref?.();

  try {
    const headers = { Accept: "application/json" };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetchImpl(`${cfg.baseUrl}/v1/models`, {
      method: "GET",
      headers,
      signal: controller.signal
    });
    if (!res?.ok) {
      return {
        checked: false,
        baseUrl: cfg.baseUrl,
        availableModels: [],
        availableProviders: new Set(),
        providerModels: {}
      };
    }
    const body = await res.json();
    const rawList = Array.isArray(body?.data) ? body.data : (Array.isArray(body?.models) ? body.models : []);
    const availableModels = [];
    const availableProviders = new Set();
    const providerModels = {};
    for (const item of rawList) {
      const id = String(typeof item === "string" ? item : (item?.id ?? "")).trim();
      if (!id) continue;
      availableModels.push(id);
      const fam = inferProviderFamilyFromModel(id);
      if (fam) {
        availableProviders.add(fam);
        providerModels[fam] ??= [];
        if (!providerModels[fam].includes(id)) providerModels[fam].push(id);
      }
    }
    const value = {
      checked: true,
      baseUrl: cfg.baseUrl,
      availableModels,
      availableProviders,
      providerModels
    };
    cacheByBaseUrl.set(cfg.baseUrl, { at: now, value });
    return value;
  } catch {
    return {
      checked: false,
      baseUrl: cfg.baseUrl,
      availableModels: [],
      availableProviders: new Set(),
      providerModels: {}
    };
  } finally {
    clearTimeout(timer);
  }
}

function rankModelForProvider(provider, modelId, preferredModel = null) {
  const m = String(modelId ?? "").toLowerCase();
  if (preferredModel && m === String(preferredModel).toLowerCase()) return 1000;
  if (provider === "codex") {
    if (m === "gpt-6.2-sol") return 500;
    if (/gpt-6\.2/.test(m) && !/image/.test(m)) return 460;
    if (/gpt-6\.1/.test(m) && !/image/.test(m)) return 420;
    if (/gpt-6/.test(m) && !/image/.test(m)) return 380;
    if (/codex/.test(m) && !/auto-review/.test(m)) return 350;
    if (/image|auto-review/.test(m)) return -100;
    return 200;
  }
  if (provider === "claude") {
    if (/opus-5-5|opus-5\.5/.test(m)) return 500;
    if (/sonnet-5-5|sonnet-5\.5/.test(m)) return 460;
    if (/opus/.test(m)) return 420;
    if (/sonnet/.test(m)) return 380;
    if (/haiku/.test(m)) return 240;
    return 200;
  }
  if (provider === "antigravity") {
    if (/gemini-4-carbon-high/.test(m)) return 500;
    if (/gemini-4-carbon/.test(m)) return 450;
    if (/gemini-4/.test(m)) return 400;
    return 200;
  }
  return 100;
}

export function pickHealthyProviderAndModel({
  failedProvider = null,
  failedModel = null,
  proxyHealth = null,
  preferences = null,
  allowedProviders = ["claude", "codex", "antigravity"]
} = {}) {
  const normFailedProv = String(failedProvider ?? inferProviderFamilyFromModel(failedModel) ?? "").trim().toLowerCase() || null;
  const normFailedModel = String(failedModel ?? "").trim().toLowerCase() || null;
  const allowed = new Set((allowedProviders ?? []).map((p) => String(p).trim().toLowerCase()).filter(Boolean));
  const checked = Boolean(proxyHealth?.checked);

  const pickBestModel = (prov, excludeFailed = false) => {
    const prefModel = typeof preferences?.defaultModels?.[prov] === "string" && preferences.defaultModels[prov].trim()
      ? preferences.defaultModels[prov].trim()
      : DEFAULT_FALLBACK_MODELS[prov];
    if (checked && (prov === "claude" || prov === "codex")) {
      const liveModels = (proxyHealth.providerModels?.[prov] ?? [])
        .filter((m) => !excludeFailed || !normFailedModel || m.toLowerCase() !== normFailedModel)
        .filter((m) => rankModelForProvider(prov, m, prefModel) > 0);
      if (liveModels.length === 0) return null;
      liveModels.sort((a, b) => rankModelForProvider(prov, b, prefModel) - rankModelForProvider(prov, a, prefModel));
      return liveModels[0];
    }
    if (excludeFailed && normFailedModel && prefModel && prefModel.toLowerCase() === normFailedModel) {
      if (prov === "claude") return "claude-sonnet-5-5";
      if (prov === "codex") return "gpt-6.1-sol";
      return null;
    }
    return prefModel || DEFAULT_FALLBACK_MODELS[prov] || null;
  };

  // 1. Try another healthy model on the SAME provider first (only if proxy confirms
  //    at least one different model on that provider is live).
  if (normFailedProv && allowed.has(normFailedProv) && checked) {
    const sameProvModel = pickBestModel(normFailedProv, true);
    if (sameProvModel) {
      return { provider: normFailedProv, model: sameProvModel, sameProvider: true };
    }
  }

  // 2. Otherwise fail over to a healthy alternate provider family.
  const order = PROVIDER_FALLBACK_ORDER[normFailedProv] ?? ["codex", "claude", "antigravity"];
  for (const candidateProv of order) {
    if (!allowed.has(candidateProv) || candidateProv === normFailedProv) continue;
    const chosenModel = pickBestModel(candidateProv, false);
    if (chosenModel) {
      return { provider: candidateProv, model: chosenModel, sameProvider: false };
    }
  }

  return null;
}
