// Single source of truth for "which coding provider/model do we prefer, and in
// what order do we fall back". The owner's rule: use Codex; when Codex runs out
// fall back to Claude (Opus); when that runs out use Antigravity; when a higher
// one resets, go back to it. Every call site that used to hardcode a provider
// order or a fallback model reads it from here (preference `providerPriority`).
//
// Pure module: no I/O and no imports, so preferences.js, proxy-health.js and the
// supervisor can all depend on it without cycles.

export const PRIORITY_PROVIDERS = Object.freeze(["claude", "codex", "antigravity"]);

export const DEFAULT_PROVIDER_PRIORITY = Object.freeze([
  Object.freeze({ provider: "codex", model: "gpt-6.3-astra" }),
  Object.freeze({ provider: "claude", model: "claude-opus-5-6" }),
  Object.freeze({ provider: "antigravity", model: "gemini-4-neon" })
]);

// Who switches a Paseo chat's provider when it runs out of quota:
//   "auto-resume": the Paseo auto-resume plugin does, in the same chat. OpenAGI
//                  never switches providers or creates continuation chats for
//                  Paseo sessions on its own.
//   "openagi":     OpenAGI's failover loop does (continuation chat).
export const PASEO_FAILOVER_OWNERS = Object.freeze(["auto-resume", "openagi"]);
export const DEFAULT_PASEO_FAILOVER_OWNER = "auto-resume";

export const DEFAULT_SWITCH_BACK_DWELL_MINUTES = 20;
export const MAX_SWITCH_BACK_DWELL_MINUTES = 1440;

const MODEL_MAX_CHARS = 120;

export function normalizePriorityProvider(value) {
  const head = String(value ?? "").trim().toLowerCase().split("/")[0];
  if (head === "claude" || head === "claude-code") return "claude";
  if (head === "codex") return "codex";
  if (head === "antigravity" || head === "agy" || head === "gemini") return "antigravity";
  return null;
}

export function defaultPriorityModels() {
  return Object.fromEntries(DEFAULT_PROVIDER_PRIORITY.map((entry) => [entry.provider, entry.model]));
}

function parseSemverPair(modelId) {
  const s = String(modelId ?? "").toLowerCase().replace(/-\d{8}(?=$|[^0-9])/g, "");
  const m = /(?:opus|sonnet|haiku|fable|gpt|gemini)-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(s)
    ?? /claude-(\d{1,2})(?:[.-](\d{1,2}))?-(?:opus|sonnet|haiku)/.exec(s);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0];
}

function isStrictlyNewerVersion(candidateId, currentId) {
  const cand = parseSemverPair(candidateId);
  const cur = parseSemverPair(currentId);
  if (!cand) return false;
  if (!cur) return true;
  if (cand[0] !== cur[0]) return cand[0] > cur[0];
  return cand[1] > cur[1];
}

// Only migrate saved defaults. A model on a specific session is a pin.
export function migrateClaudeDefault(model, latestModel = "claude-opus-5-6") {
  const raw = String(model ?? "").trim();
  if (!raw) return latestModel;
  const staleClaude = /^(?:anthropic\/|claude\/)?(?:claude[- ]?)?(?:opus[- ]?(?:4(?:[.-]\d+)?|5(?:[.-][0-5])?)|sonnet[- ]?4(?:[.-]\d+)?|opus)(?:\[1m\])?$/i;
  return staleClaude.test(raw) ? latestModel : raw;
}

export function migrateCodexDefault(model, latestModel = "gpt-6.3-astra") {
  const raw = String(model ?? "").trim();
  if (!raw) return latestModel;
  const staleCodex = /^(?:openai\/|codex\/)?gpt-(?:5(?:[.-]\d+)?(?:[-.](?:sol|astra|terra|mini|nano|luna))?|6(?:-?(?:sol|astra|terra))?|6\.1(?:[-.](?:sol|astra|terra))?)$/i;
  return staleCodex.test(raw) ? latestModel : raw;
}

function cleanModel(provider, value, fallback) {
  const model = typeof value === "string" ? value.trim().slice(0, MODEL_MAX_CHARS) : "";
  // Deprecated Claude 4.x / 5.0-5.5 defaults and stale Codex defaults are auto-upgraded.
  if (!model || (provider === "claude" && /4[-.]7/.test(model))) return fallback;
  if (provider === "claude") return migrateClaudeDefault(model);
  if (provider === "codex") return migrateCodexDefault(model);
  return model;
}

// Upgrade each priority bucket's model to the newest flagship advertised by
// the live load-balancer / API catalog, preserving the owner's bucket order.
export function resolvePriorityWithLiveCatalog(preferences = null, liveCatalogModels = null) {
  const entries = priorityEntries(preferences);
  if (!liveCatalogModels || typeof liveCatalogModels !== "object") return entries;
  return entries.map((entry) => {
    const live = typeof liveCatalogModels[entry.provider] === "string"
      ? liveCatalogModels[entry.provider].trim()
      : "";
    if (live && isStrictlyNewerVersion(live, entry.model)) {
      return { ...entry, model: live };
    }
    return entry;
  });
}

// Validates an ordered list of {provider, model} (strings such as "codex" or
// "codex/gpt-6.3-astra" are accepted too). Unknown providers and duplicates are
// dropped; a missing model takes `models[provider]` (legacy defaultModels) and
// then the built-in default. Returns null when nothing valid is left so the
// caller can fall back to the default order.
export function normalizeProviderPriority(raw, models = null) {
  if (!Array.isArray(raw)) return null;
  const defaults = defaultPriorityModels();
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let providerRaw = null;
    let modelRaw = null;
    if (typeof item === "string") {
      const slash = item.indexOf("/");
      providerRaw = slash >= 0 ? item.slice(0, slash) : item;
      modelRaw = slash >= 0 ? item.slice(slash + 1) : null;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      providerRaw = item.provider;
      modelRaw = item.model;
    }
    const provider = normalizePriorityProvider(providerRaw);
    if (!provider || seen.has(provider)) continue;
    seen.add(provider);
    const fallback = cleanModel(provider, models?.[provider], defaults[provider]);
    out.push({ provider, model: cleanModel(provider, modelRaw, fallback) });
  }
  return out.length > 0 ? out : null;
}

export function defaultProviderPriority(models = null) {
  return DEFAULT_PROVIDER_PRIORITY.map((entry) => ({
    provider: entry.provider,
    model: cleanModel(entry.provider, models?.[entry.provider], entry.model)
  }));
}

// The effective ordered list for a preferences object (normalized or raw).
export function priorityEntries(preferences = null) {
  return normalizeProviderPriority(preferences?.providerPriority, preferences?.defaultModels)
    ?? defaultProviderPriority(preferences?.defaultModels);
}

export function priorityOrder(preferences = null) {
  return priorityEntries(preferences).map((entry) => entry.provider);
}

// Configured model for a provider: the priority entry, else the legacy
// defaultModels value, else the built-in default.
export function priorityModelFor(preferences, provider) {
  const prov = normalizePriorityProvider(provider);
  if (!prov) return null;
  const entry = priorityEntries(preferences).find((e) => e.provider === prov);
  if (entry) return entry.model;
  return cleanModel(prov, preferences?.defaultModels?.[prov], defaultPriorityModels()[prov]);
}

// {claude, codex, antigravity} -> model, for code that wants a lookup table.
export function priorityModelMap(preferences = null) {
  const out = {};
  for (const provider of PRIORITY_PROVIDERS) out[provider] = priorityModelFor(preferences, provider);
  return out;
}

function toProviderSet(list) {
  const out = new Set();
  for (const item of (list instanceof Set ? [...list] : (Array.isArray(list) ? list : []))) {
    const prov = normalizePriorityProvider(item);
    if (prov) out.add(prov);
  }
  return out;
}

// Providers in priority order; those in `unavailable` (exhausted / unhealthy)
// and `exclude` (e.g. the one that just failed) are dropped.
export function availablePriorityEntries(preferences, { unavailable = [], exclude = [] } = {}) {
  const blocked = toProviderSet(unavailable);
  const skip = toProviderSet(exclude);
  return priorityEntries(preferences).filter((e) => !blocked.has(e.provider) && !skip.has(e.provider));
}

// First provider in priority order that is not exhausted. When every provider
// is exhausted the head of the list is returned (the next reset is unknown, so
// the owner's first choice is the best guess).
export function pickPriorityEntry(preferences, { unavailable = [], exclude = [] } = {}) {
  const available = availablePriorityEntries(preferences, { unavailable, exclude });
  if (available.length > 0) return available[0];
  const skip = toProviderSet(exclude);
  return priorityEntries(preferences).find((e) => !skip.has(e.provider)) ?? null;
}

// Priority order with the unavailable providers moved behind the available ones.
export function rankProvidersForSelection(preferences, { unavailable = [] } = {}) {
  const blocked = toProviderSet(unavailable);
  const order = priorityOrder(preferences);
  return [...order.filter((p) => !blocked.has(p)), ...order.filter((p) => blocked.has(p))];
}

// Moves one provider to the front (legacy `defaultProvider` patches).
export function promoteProvider(entries, provider) {
  const prov = normalizePriorityProvider(provider);
  const list = Array.isArray(entries) ? entries : [];
  const hit = list.find((e) => e.provider === prov);
  if (!prov || !hit) return list;
  return [hit, ...list.filter((e) => e !== hit)];
}

export function paseoFailoverOwnerOf(preferences) {
  return PASEO_FAILOVER_OWNERS.includes(preferences?.paseoFailoverOwner)
    ? preferences.paseoFailoverOwner
    : DEFAULT_PASEO_FAILOVER_OWNER;
}

// True when OpenAGI must leave provider switching of Paseo sessions to the
// Paseo auto-resume plugin.
export function autoResumeOwnsPaseoFailover(preferences) {
  return paseoFailoverOwnerOf(preferences) === "auto-resume";
}

export function switchBackDwellMs(preferences) {
  const raw = Number(preferences?.providerSwitchBackDwellMinutes);
  const minutes = Number.isFinite(raw) && raw >= 0
    ? Math.min(MAX_SWITCH_BACK_DWELL_MINUTES, Math.round(raw))
    : DEFAULT_SWITCH_BACK_DWELL_MINUTES;
  return minutes * 60_000;
}

// Switch-back: a chat that was moved down the list may return to a higher
// priority provider once that provider is no longer exhausted. Returns the
// target {provider, model} or null. `wait` explains a held switch-back.
//   - never moves a chat whose provider is not in the list (explicit choice);
//   - never moves to a lower or equal priority provider (that is failover);
//   - holds until the chat has stayed `providerSwitchBackDwellMinutes` on its
//     current provider, so a provider that flaps between exhausted and healthy
//     does not bounce the chat back and forth.
export function planSwitchBack({ preferences, currentProvider, unavailable = [], switchedAtMs = null, now = Date.now() } = {}) {
  const current = normalizePriorityProvider(currentProvider);
  const entries = priorityEntries(preferences);
  const curIdx = entries.findIndex((e) => e.provider === current);
  if (!current || curIdx < 0) return { target: null, wait: false };
  const blocked = toProviderSet(unavailable);
  const target = entries.find((e) => !blocked.has(e.provider));
  if (!target) return { target: null, wait: false };
  const targetIdx = entries.indexOf(target);
  if (targetIdx >= curIdx) return { target: null, wait: false };
  if (Number.isFinite(switchedAtMs) && now - switchedAtMs < switchBackDwellMs(preferences)) {
    return { target: null, wait: true };
  }
  return { target: { provider: target.provider, model: target.model }, wait: false };
}
