// Daily "is there a newer model?" check.
//
// Reads the models the owner's own keys can reach (OpenAI / Anthropic
// GET /v1/models — free, read-only), compares them with the configured model
// keys, and SUGGESTS:
//   • upgrade     — a newer version of the same line/variant is available
//                   (gpt-6.1-sol → gpt-6.2-sol, claude-sonnet-4-6 → -4-7)
//   • unavailable — the configured model is not in the key's list at all, so
//                   calls to it will fail
// It never edits config. Each suggestion reaches the owner once (outreach),
// and the latest result is cached for the model settings screen.

import { providerTransport } from "./provider-transport.js";
import { inferProviderFamilyFromModel } from "./fleet/proxy-health.js";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic, readJsonFile } from "./file-utils.js";
import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_OPENAI_MODEL, DEFAULT_OPENAI_SMALL_MODEL, deniedModel } from "./model-router.js";
import { validateOpenAIKey } from "./provider-credentials.js";

const CACHE_FILE = "model-upgrades.json";

// Specialty / non-chat builds: never suggested, never the basis of a match.
const SPECIALTY = /-(healthcare|pro|codex\b|codex-|realtime|audio|search|transcribe|tts|image|chat-latest|preview|instruct|embedding|moderation|deep-research|computer-use|oss)/;
const SNAPSHOT = /-(\d{4}-\d{2}-\d{2}|\d{8})$/;

// "gpt-6.1-sol" → { line: "gpt", version: [6, 1], variant: "sol" }
// "claude-sonnet-4-6" → { line: "claude", version: [4, 6], variant: "sonnet" }
// Returns null for ids this check does not reason about.
// `raw` keeps the caller's exact spelling (e.g. a provider-prefixed
// "openai/gpt-6.2-sol"); everything else is normalized for comparison only.
export function parseModelId(input) {
  const raw = String(input ?? "").trim();
  const id = raw.toLowerCase().replace(/^(openai|anthropic)\//, "");
  if (!id || SPECIALTY.test(id)) return null;
  const base = id.replace(SNAPSHOT, "");
  let m = base.match(/^gpt-(\d+)(?:\.(\d+))?(?:-([a-z]+))?$/);
  if (m) return { raw, id, base, line: "gpt", version: [Number(m[1]), Number(m[2] ?? 0)], variant: m[3] ?? "", snapshot: base !== id };
  m = base.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/);
  if (m) return { raw, id, base, line: "claude", version: [Number(m[2]), Number(m[3] ?? 0)], variant: m[1], snapshot: base !== id };
  return null;
}

const newer = (a, b) => a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];

// gpt-5-era ids have no named variant ("gpt-5", "gpt-5.4-mini"); the gpt-6
// line names them (sol = balanced flagship, luna = small). Map across so an
// install still on a size-ladder id hears about its successor.
function variantsFor(variant) {
  if (variant === "") return ["", "sol"];
  if (variant === "mini" || variant === "nano") return [variant, "luna"];
  return [variant];
}

// The newest available model that is the same line and variant as `current`
// and strictly newer. Undated aliases win over dated snapshots of the same
// version. Returns the catalog's own id, so the suggestion is a value that
// endpoint actually serves.
export function newestSuccessor(current, availableIds = [], { isDenied = () => false } = {}) {
  const cur = parseModelId(current);
  if (!cur) return null;
  const variants = variantsFor(cur.variant);
  let best = null;
  for (const raw of availableIds) {
    const cand = parseModelId(raw);
    if (!cand || cand.line !== cur.line || !variants.includes(cand.variant)) continue;
    if (isDenied(cand.raw)) continue; // OPENAGI_MODEL_DENY: never suggest it
    if (!newer(cand.version, cur.version)) continue;
    if (!best || newer(cand.version, best.version)
      || (cand.version.join(".") === best.version.join(".") && best.snapshot && !cand.snapshot)) best = cand;
  }
  return best?.raw ?? null;
}

// Choose the strongest current model from a live provider catalog. This is
// intentionally based on the catalog's IDs rather than a maintained list of
// model names, so a newly released version can be used without a code update.
// Specialty builds (images, embeddings, auto-review, etc.) are excluded by
// parseModelId; an unrecognised but usable catalog ID is retained as a final
// compatibility fallback.
export function latestCatalogModel(provider, availableIds = [], { isDenied = () => false } = {}) {
  const clean = [...new Set((Array.isArray(availableIds) ? availableIds : [])
    .map((item) => String(typeof item === "string" ? item : (item?.id ?? "")).trim()).filter(Boolean))]
    .filter((id) => !isDenied(id));
  const parsed = clean.map((raw) => ({ raw, parsed: parseModelId(raw) })).filter((x) => x.parsed);
  const quality = (entry) => {
    const variant = entry.parsed.variant;
    if (entry.parsed.line === "claude") {
      return variant === "opus" ? 3 : variant === "sonnet" ? 2 : variant === "haiku" ? 1 : 0;
    }
    if (provider === "openai") {
      return variant === "astra" ? 4 : variant === "sol" ? 3 : variant === "terra" ? 2 : variant === "luna" ? 1 : 0;
    }
    return 0;
  };
  parsed.sort((a, b) => {
    const av = a.parsed.version;
    const bv = b.parsed.version;
    if (av[0] !== bv[0]) return bv[0] - av[0];
    if (av[1] !== bv[1]) return bv[1] - av[1];
    const q = quality(b) - quality(a);
    if (q) return q;
    if (a.parsed.snapshot !== b.parsed.snapshot) return a.parsed.snapshot ? 1 : -1;
    return a.raw.localeCompare(b.raw);
  });
  if (parsed.length) return parsed[0].raw;
  return clean.find((id) => !/(?:image|embedding|moderation|auto-review|realtime|audio|transcrib|tts)/i.test(id)) ?? null;
}

// Keep the newest version line represented by the live catalog. This prevents
// a stale model from re-entering through a secondary ranking layer after the
// provider has advertised a newer release.
export function frontierCatalogModels(provider, availableIds = [], { isDenied = () => false } = {}) {
  const clean = [...new Set((Array.isArray(availableIds) ? availableIds : [])
    .map((item) => String(typeof item === "string" ? item : (item?.id ?? "")).trim()).filter(Boolean))]
    .filter((id) => !isDenied(id));
  const parsed = clean.map((raw) => ({ raw, parsed: parseModelId(raw) }))
    .filter((x) => x.parsed && !/(?:image|embedding|moderation|auto-review|realtime|audio|transcrib|tts)/i.test(x.raw));
  if (!parsed.length) return [];
  const maxMajor = Math.max(...parsed.map((x) => x.parsed.version[0]));
  const maxMinor = Math.max(...parsed.filter((x) => x.parsed.version[0] === maxMajor).map((x) => x.parsed.version[1]));
  return parsed.filter((x) => x.parsed.version[0] === maxMajor && x.parsed.version[1] === maxMinor).map((x) => x.raw);
}

// Which env keys hold a model, and which provider's catalog they are checked
// against. Unset keys fall back to the code default (what actually runs).
export function configuredModels(env = process.env) {
  const out = [];
  const add = (provider, key, fallback = null) => {
    const value = String(env[key] ?? "").trim() || fallback;
    if (value) out.push({ provider, key, model: value, explicit: Boolean(String(env[key] ?? "").trim()) });
  };
  if (providerTransport("openai", env).apiKey) {
    add("openai", "OPENAI_MODEL", DEFAULT_OPENAI_MODEL);
    add("openai", "OPENAI_MODEL_MINI");
    add("openai", "OPENAI_MODEL_NANO");
    for (const key of Object.keys(env).filter((k) => k.startsWith("OPENAI_MODEL_TASK_")).sort()) add("openai", key);
  }
  if (providerTransport("anthropic", env).apiKey) {
    add("anthropic", "ANTHROPIC_MODEL", DEFAULT_ANTHROPIC_MODEL);
    add("anthropic", "ANTHROPIC_MODEL_MINI");
    add("anthropic", "ANTHROPIC_MODEL_NANO");
    for (const key of Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_MODEL_TASK_")).sort()) add("anthropic", key);
  }
  return out;
}

// Whether the catalog serves `model`, counting aliases: "claude-haiku-4-5"
// is served by "claude-haiku-4-5-20251001", and "gpt-5.5" by its dated
// snapshots. Only a model with no exact, snapshot or alias match is reported
// unavailable.
export function catalogServes(model, ids = []) {
  const want = String(model ?? "").trim().toLowerCase();
  if (!want) return false;
  const parsed = parseModelId(want);
  return ids.some((raw) => {
    const id = String(raw).trim().toLowerCase();
    if (id === want) return true;
    // Alias of a dated/latest build only — "gpt-6" is not served by "gpt-6-luna".
    if (id.startsWith(`${want}-`) && /^(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/.test(id.slice(want.length + 1))) return true;
    if (!parsed) return false;
    const cand = parseModelId(id);
    return Boolean(cand && cand.base === parsed.base);
  });
}

export function suggestModelUpgrades({ configured = [], available = {}, env = process.env } = {}) {
  const isDenied = (model) => deniedModel(model, env);
  const suggestions = [];
  for (const entry of configured) {
    const ids = available[entry.provider];
    if (!Array.isArray(ids) || ids.length === 0) continue; // catalog not read: say nothing
    const successor = newestSuccessor(entry.model, ids, { isDenied });
    if (successor) {
      suggestions.push({ kind: "upgrade", ...entry, suggested: successor });
    } else if (!catalogServes(entry.model, ids)) {
      const fallback = entry.provider === "openai"
        ? (/(mini|nano|luna)/.test(entry.key + entry.model) ? DEFAULT_OPENAI_SMALL_MODEL : DEFAULT_OPENAI_MODEL)
        : null;
      const served = fallback ? ids.find((i) => parseModelId(i)?.id === fallback && !isDenied(i)) ?? null : null;
      suggestions.push({ kind: "unavailable", ...entry, suggested: served });
    }
  }
  return suggestions;
}

export async function fetchAvailableModels(provider, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const { baseUrl, apiKey: key, proxy } = providerTransport(provider, env);
  const bearer = proxy || provider === "openai";
  const url = baseUrl + (bearer ? "/models" : "/models?limit=1000");
  const headers = bearer ? { authorization: 'Bearer ' + key } : { "x-api-key": key, "anthropic-version": "2023-06-01" };
  if (!key) return { ok: false, error: "not configured" };
  // Same guard as inference: an OpenRouter key aimed at api.openai.com fails
  // here, before the credential leaves the machine.
  if (provider === "openai") {
    try { validateOpenAIKey(key, baseUrl); } catch (error) { return { ok: false, error: error.message }; }
  }
  try {
    const response = await fetchImpl(url, { method: "GET", redirect: "error", headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const json = await response.json();
    const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const ids = new Set();
    for (const row of rows) {
      const id = (typeof row === "string" ? row : row?.id);
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(id)) continue;
      if (proxy && inferProviderFamilyFromModel(id, row?.owned_by ?? row?.provider) !== (provider === "openai" ? "codex" : "claude")) continue;
      ids.add(id);
    }
    return ids.size ? { ok: true, ids: [...ids] } : { ok: false, error: "empty model list" };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 160) };
  }
}

export function readModelUpgradeCache(dataDir) {
  return readJsonFile(path.join(dataDir, CACHE_FILE), null);
}

// Automatically resolve the latest available frontier successor for an unpinned
// default model using the cached /v1/models check, so installs that did not pin
// a legacy model always stay on the newest non-denied release.
export function resolveLatestDefaultModel(provider, fallbackModel, { dataDir = null, env = process.env } = {}) {
  const base = String(fallbackModel ?? "").trim();
  if (!base || !dataDir) return base;
  const envKey = provider === "openai" ? "OPENAI_MODEL" : provider === "anthropic" ? "ANTHROPIC_MODEL" : null;
  if (envKey && String(env?.[envKey] ?? "").trim()) return base;
  const cache = readModelUpgradeCache(dataDir);
  const suggestions = Array.isArray(cache?.suggestions) ? cache.suggestions : [];
  const isDenied = (model) => deniedModel(model, env);
  const matching = suggestions.filter(
    (s) => s?.kind === "upgrade"
      && s.provider === provider
      && s.explicit === false
      && typeof s.suggested === "string"
      && s.suggested.trim()
      && !isDenied(s.suggested)
  );
  if (matching.length === 0) return base;
  const candidate = newestSuccessor(base, matching.map((s) => s.suggested), { isDenied });
  return candidate || base;
}

function describe(s) {
  if (s.kind === "upgrade") {
    return {
      title: `Newer model available: ${s.suggested}`,
      summary: `${s.key} is ${s.model}${s.explicit ? "" : " (default)"}; your ${s.provider === "openai" ? "OpenAI" : "Anthropic"} key can use ${s.suggested}. Set ${s.key}=${s.suggested} (Settings → Models) to upgrade. Nothing changes until you do.`
    };
  }
  return {
    title: `Configured model not available: ${s.model}`,
    summary: `${s.key}=${s.model} is not in the models your ${s.provider === "openai" ? "OpenAI" : "Anthropic"} key can use, so calls to it fail.${s.suggested ? ` Set ${s.key}=${s.suggested} to fix.` : ""}`
  };
}

// Run the check: read catalogs, compute suggestions, cache them, and tell the
// owner about each NEW one once (remembered across runs, even after dismiss).
export async function checkModelUpgrades({ env = process.env, dataDir, fetchImpl = globalThis.fetch, outreach = null, now = new Date() } = {}) {
  const configured = configuredModels(env);
  const providers = [...new Set(configured.map((c) => c.provider))];
  const available = {};
  const errors = {};
  for (const provider of providers) {
    const result = await fetchAvailableModels(provider, { env, fetchImpl });
    if (result.ok) available[provider] = result.ids;
    else errors[provider] = result.error;
  }
  const suggestions = suggestModelUpgrades({ configured, available, env });
  const previous = dataDir ? readModelUpgradeCache(dataDir) : null;
  const notified = new Set(previous?.notified ?? []);
  const announced = [];
  // outreach is null when the owner turned proactive outreach off: the check
  // and cache still run, nothing is announced, and nothing is marked as
  // announced (so turning outreach back on still delivers it once).
  for (const s of suggestions) {
    if (typeof outreach?.append !== "function") break;
    const ref = `${s.kind}:${s.key}:${s.model}->${s.suggested ?? "none"}`;
    if (notified.has(ref)) continue;
    notified.add(ref);
    const text = describe(s);
    outreach.append({ type: "suggestion", sourceRef: { kind: "model-upgrade", id: ref }, title: text.title, summary: text.summary, dedupeOpen: true });
    announced.push(ref);
  }
  const result = {
    checkedAt: now.toISOString(),
    checked: providers.filter((p) => available[p]),
    errors,
    suggestions: suggestions.map((s) => ({ ...s, ...describe(s) })),
    announced,
    notified: [...notified].slice(-200)
  };
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(path.join(dataDir, CACHE_FILE), result);
  }
  return result;
}
