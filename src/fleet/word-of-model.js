// Zero-dependency, strictly fail-open, anti-prompt-injection client and
// task-aware model ranker for Word of Model (https://word-of-model.com/mcp).
//
// Security invariant (CRITICAL):
//   - NEVER read, copy, store, or return free-text `reasoning` strings (or any
//     individual review text / notices) from Word of Model responses.
//   - ALWAYS pass `reporters: "invited"` when calling `get_model_reviews`.
//   - Store ONLY numeric aggregates and strictly validated short enum/id strings.

import path from "node:path";
import { readJsonFile, writeJsonAtomic } from "../file-utils.js";

export const WORD_OF_MODEL_MCP_URL = "https://word-of-model.com/mcp";
export const WORD_OF_MODEL_CACHE_TTL_MS = 6 * 60 * 60_000;
export const WORD_OF_MODEL_CACHE_VERSION = 1;

export const WORD_OF_MODEL_TASK_TYPES = Object.freeze([
  "investigate",
  "refactor",
  "fix_bug",
  "write_tests",
  "code_review",
  "write_docs",
  "migrate",
  "plan",
  "ops",
  "research",
  "implement_feature"
]);

// Owner policy runs before evidence ranking. A visual deliverable wins
// over the implementation platform ("iOS screenshot QA", "Android UI").
const VISUAL_TASK = /\b(?:ui|ux|swiftui|visual(?:s|ly)?|design(?:s|er|ing)?|redesign\w*|web(?:sites?|pages?)?(?!\s+(?:api|server|service)s?\b)|landing[- ]pages?|screenshots?|images?|videos?|creative|mockups?|figma|css|layouts?|typography|animations?|graphics?|frontend|front-end|user interface)\b/i;
const ENGINEERING_TASK = /\b(?:ios|android|mobile|swift|kotlin|logic|back[- ]?end|infra(?:structure)?|devops|ci\/cd|apis?|databases?|servers?|deployments?)\b/i;

export function taskProvider(prompt, title) {
  const text = [title, prompt].filter(Boolean).join("\n");
  if (VISUAL_TASK.test(text)) return "claude";
  if (ENGINEERING_TASK.test(text)) return "codex";
  return null;
}

const DEFAULT_TRACKED_MODELS = Object.freeze([
  "anthropic/claude-opus-5-6",
  "anthropic/claude-sonnet-5-6",
  "openai/gpt-6.3-astra",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-sonnet-5-5",
  "openai/gpt-6.2-sol",
  "openai/gpt-6.1-sol",
  "google/gemini-4-carbon-high"
]);

const DEFAULT_TIMEOUT_MS = 4_000;
const MAX_REVIEW_MODELS_PER_REFRESH = 12;
const MIN_QUALIFIED_REVIEWS = 3;
const MIN_QUALIFIED_INVITED_GROUPS = 2;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._:/-]{0,64}$/i;
const SAFE_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CANONICAL_MODEL_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

// Negative trait penalty weights (multiplied by trait rate in 0..1) and severe
// regression thresholds where a candidate should be avoided even on routine tasks.
const NEGATIVE_TRAIT_PENALTIES = Object.freeze({
  false_done_claim: 45,
  tests_weakened: 32,
  looped: 26,
  stops_early: 22
});

const SEVERE_REGRESSION_THRESHOLDS = Object.freeze({
  false_done_claim: 0.3,
  tests_weakened: 0.3,
  looped: 0.45
});

const HARNESS_ALIASES = Object.freeze({
  "claude-code": ["claude-code", "claude"],
  codex: ["codex", "codex-cli"],
  "codex-cli": ["codex", "codex-cli"],
  "gemini-cli": ["gemini-cli", "gemini", "antigravity"]
});

// In-memory cache keyed by resolved dataDir (or "__default__") for 0ms sync reads.
const memoryCacheByKey = new Map();
const diskLoadedKeys = new Set();
let latestSnapshot = null;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeId(value, maxLen = 48) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || !SAFE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeIsoDate(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, 10);
  return ISO_DATE_RE.test(trimmed) ? trimmed : null;
}

function toFiniteNumber(value, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function toNonNegInt(value) {
  const n = toFiniteNumber(value, { min: 0 });
  return n === null ? 0 : Math.round(n);
}

function toPosIntOrNull(value) {
  const n = toFiniteNumber(value, { min: 1 });
  return n === null ? null : Math.round(n);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function cachePathFor(dataDir) {
  return path.join(dataDir, "fleet", "word-of-model-cache.json");
}

function cacheKeyFor(dataDir) {
  return typeof dataDir === "string" && dataDir.trim()
    ? path.resolve(dataDir.trim())
    : "__default__";
}

function isDisabledByEnv(env) {
  const raw = String(env?.OPENAGI_WORD_OF_MODEL ?? "").trim().toLowerCase();
  return ["0", "false", "off", "no"].includes(raw);
}

// Maps prompt/title cleanly to Word of Model's exact TaskType enum.
export function inferTaskType(prompt = "", title = "") {
  const text = [title, prompt]
    .filter((s) => typeof s === "string" && s.trim())
    .join("\n")
    .trim();
  if (!text) return "implement_feature";

  if (/\b(?:code\s+review|review\s+(?:this\s+|the\s+)?(?:pr|pull\s+request|diff|patch|changes?|code)|pr\s+review|audit\s+(?:this\s+|the\s+)?(?:pr|diff|code)|review\s+findings?|unresolved\s+(?:review\s+)?threads?)\b/i.test(text)) {
    return "code_review";
  }
  if (/\b(?:write\s+(?:unit\s+|integration\s+|e2e\s+|regression\s+)?tests?|add\s+(?:unit\s+|integration\s+|e2e\s+|regression\s+)?tests?|test\s+coverage|unit\s+tests?|integration\s+tests?|e2e\s+tests?|repair\s+tests?|fix\s+(?:the\s+)?(?:flaky\s+|failing\s+)?tests?)\b/i.test(text)) {
    return "write_tests";
  }
  if (/\b(?:write\s+docs?|update\s+(?:the\s+)?(?:docs?|documentation|readme|changelog|comments?)|documentation|\breadme\b|jsdoc|docstring|api\s+docs?|guide\s+doc)\b/i.test(text)) {
    return "write_docs";
  }
  if (/\b(?:migrat(?:e|ion|ing)|upgrade\s+(?:to\s+|from\s+)?(?:v?\d|react|node|next|typescript|python|postgres|sqlite|api|dependenc)|codemod|bulk\s+rename|rename\s+across\s+(?:the\s+)?(?:repo|codebase|files)|deprecat(?:e|ion)\s+migration)\b/i.test(text)) {
    return "migrate";
  }
  if (/\b(?:refactor(?:ing|ed)?|restructur(?:e|ing)|rearchitect|clean\s+up\s+(?:the\s+)?(?:code|module|architecture)|extract\s+(?:helper|module|service|component)|simplify\s+(?:the\s+)?(?:architecture|implementation|module)|decouple)\b/i.test(text)) {
    return "refactor";
  }
  if (/\b(?:investigat(?:e|ion|ing)|root[- ]?cause|diagnos(?:e|is|ing)|why\s+(?:is|does|did|are)\b|trace\s+(?:the\s+)?(?:issue|failure|leak|latency|crash)|post[- ]?mortem|deep\s+dive|figure\s+out\s+why|debug\s+why)\b/i.test(text)) {
    return "investigate";
  }
  if (/\b(?:fix(?:ing|ed)?\s+(?:a\s+|the\s+|this\s+)?(?:bug|crash|error|regression|race\s+condition|deadlock|issue|defect|broken|failure|typo|leak|panic|exception|nil|null|glitch|padding|styling|button)|bug\s*fix|hotfix|patch\s+(?:bug|crash|regression)|crash(?:es|ing)?|regression|race\s+condition|deadlock|resolve\s+(?:the\s+)?(?:bug|error|crash|failure)|\bbug\b)\b/i.test(text)) {
    return "fix_bug";
  }
  if (/\b(?:write\s+(?:a\s+|an\s+|the\s+)?(?:plan|spec|rfc|design\s+doc)|design\s+(?:doc|proposal|spec)|architecture\s+(?:plan|proposal|spec)|implementation\s+plan|roadmap|\brfc\b|system\s+design)\b/i.test(text)) {
    return "plan";
  }
  if (/\b(?:ci\/cd|github\s+actions?|workflow\s+yaml|docker(?:file)?|kubernetes|\bk8s\b|terraform|deploy(?:ment|ing)?|release\s+(?:pipeline|script|chore)|infra(?:structure)?|build\s+(?:pipeline|script|config)|helm|nginx|systemd|launchd|ci\s+config|monitoring|alerting)\b/i.test(text)) {
    return "ops";
  }
  if (/\b(?:research(?:ing)?|compare\s+(?:options|libraries|frameworks|models|approaches|tools)|benchmark\s+(?:options|alternatives)|survey\s+(?:the\s+)?(?:options|landscape|tools)|evaluate\s+(?:libraries|vendors|options|alternatives)|literature\s+review|find\s+sources)\b/i.test(text)) {
    return "research";
  }
  return "implement_feature";
}

export function bareModelId(modelId) {
  const clean = String(modelId ?? "").trim().toLowerCase();
  if (!clean) return null;
  const slash = clean.indexOf("/");
  return slash >= 0 ? (clean.slice(slash + 1).trim() || null) : clean;
}

export function canonicalizeModelId(modelId, provider = null) {
  const raw = String(modelId ?? "").trim().toLowerCase();
  if (!raw) return null;

  const mapPrefix = (prefix) => {
    if (prefix === "claude" || prefix === "anthropic") return "anthropic";
    if (prefix === "codex" || prefix === "openai") return "openai";
    if (prefix === "antigravity" || prefix === "gemini" || prefix === "google") return "google";
    return prefix;
  };

  const slash = raw.indexOf("/");
  if (slash > 0) {
    const prefix = mapPrefix(raw.slice(0, slash).trim());
    const rest = raw.slice(slash + 1).trim();
    if (!prefix || !rest) return null;
    return `${prefix}/${rest}`;
  }

  let lab = null;
  if (/^(?:claude|opus|sonnet|haiku)|claude/.test(raw)) {
    lab = "anthropic";
  } else if (/^(?:gpt|codex|o[134](?:[-.]|$))|\bsol\b|\bastra\b/.test(raw)) {
    lab = "openai";
  } else if (/^(?:gemini|gemma)|\bcarbon\b|\bargon\b/.test(raw)) {
    lab = "google";
  } else if (/^kimi/.test(raw)) {
    lab = "moonshotai";
  } else if (/^deepseek/.test(raw)) {
    lab = "deepseek";
  } else if (/^grok/.test(raw)) {
    lab = "x-ai";
  } else if (/^qwen/.test(raw)) {
    lab = "qwen";
  }

  if (!lab && typeof provider === "string" && provider.trim()) {
    const mapped = mapPrefix(provider.trim().toLowerCase());
    if (["anthropic", "openai", "google"].includes(mapped)) {
      lab = mapped;
    }
  }

  return lab ? `${lab}/${raw}` : raw;
}

function sanitizeBenchmarkRow(raw) {
  if (!isPlainObject(raw)) return null;
  const benchmark = sanitizeId(raw.benchmark, 48);
  const score = toFiniteNumber(raw.score, { min: 0, max: 100 });
  if (!benchmark || score === null) return null;
  return {
    benchmark: benchmark.toLowerCase(),
    score: round2(score),
    rank: toPosIntOrNull(raw.rank),
    of: toPosIntOrNull(raw.of),
    harness: sanitizeId(raw.harness, 40)?.toLowerCase() ?? null,
    effort: sanitizeId(raw.effort, 24)?.toLowerCase() ?? null,
    trials: toNonNegInt(raw.trials),
    resultDate: sanitizeIsoDate(raw.result_date ?? raw.resultDate)
  };
}

function sanitizeNumericMap(raw, { min = 0, max = 5 } = {}) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!SAFE_KEY_RE.test(key)) continue;
    const num = toFiniteNumber(val, { min, max });
    if (num !== null) out[key] = round2(num);
  }
  return out;
}

// Strictly whitelists numeric summary fields ONLY — never copies `reasoning` or free text.
function sanitizeReviewSummary(raw) {
  if (!isPlainObject(raw)) return null;
  const reviews = toNonNegInt(raw.reviews);
  const reporters = toNonNegInt(raw.reporters);
  const invitedGroups = toNonNegInt(raw.invited_groups ?? raw.invitedGroups);
  const overall = toFiniteNumber(raw.overall, { min: 0, max: 5 });
  const behaviors = sanitizeNumericMap(raw.behaviors, { min: 0, max: 5 });
  const traitRates = sanitizeNumericMap(raw.trait_rates ?? raw.traitRates, { min: 0, max: 1 });
  return {
    reviews,
    reporters,
    invitedGroups,
    overall: overall === null ? null : round2(overall),
    behaviors,
    traitRates
  };
}

function sanitizeSnapshot(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.models)) return null;
  const fetchedAt = toFiniteNumber(raw.fetchedAt, { min: 0 });
  if (fetchedAt === null) return null;
  const models = {};
  for (const [rawId, entry] of Object.entries(raw.models)) {
    const canonical = canonicalizeModelId(rawId);
    if (!canonical || !isPlainObject(entry)) continue;
    const benchmarks = Array.isArray(entry.benchmarks)
      ? entry.benchmarks.map(sanitizeBenchmarkRow).filter(Boolean)
      : [];
    const reviewsByTask = {};
    if (isPlainObject(entry.reviewsByTask)) {
      for (const [taskKey, sum] of Object.entries(entry.reviewsByTask)) {
        if (taskKey !== "all" && !WORD_OF_MODEL_TASK_TYPES.includes(taskKey)) continue;
        const cleanSum = sanitizeReviewSummary(sum);
        if (cleanSum) reviewsByTask[taskKey] = cleanSum;
      }
    }
    models[canonical] = { benchmarks, reviewsByTask };
  }
  return {
    version: WORD_OF_MODEL_CACHE_VERSION,
    source: WORD_OF_MODEL_MCP_URL,
    fetchedAt: Math.round(fetchedAt),
    fetchedAtIso: new Date(Math.round(fetchedAt)).toISOString(),
    catalogVersion: sanitizeId(raw.catalogVersion, 40) ?? null,
    models
  };
}

function parseSseJsonRpc(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const normalized = text.replace(/\r\n/g, "\n");
  const blocks = normalized.split(/\n\n+/);
  let lastEnvelope = null;
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (isPlainObject(parsed)) lastEnvelope = parsed;
    } catch {
      // Ignore malformed SSE event chunks
    }
  }
  return lastEnvelope;
}

function extractMcpToolPayload(envelope) {
  if (!isPlainObject(envelope) || envelope.error) return null;
  const result = envelope.result;
  if (!isPlainObject(result) || result.isError === true) return null;
  if (isPlainObject(result.structuredContent)) {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (typeof item?.text === "string" && item.text.trim()) {
        try {
          const parsed = JSON.parse(item.text);
          if (isPlainObject(parsed)) return parsed;
        } catch {
          // Try next content item
        }
      }
    }
  }
  if (Array.isArray(result.results) || isPlainObject(result.summary)) {
    return result;
  }
  return null;
}

async function callWordOfModelTool({
  toolName,
  args = {},
  fetchImpl = globalThis.fetch,
  endpoint = WORD_OF_MODEL_MCP_URL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  id = 1
}) {
  if (typeof fetchImpl !== "function") return null;
  const controller = new AbortController();
  const boundedTimeout = Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  let timer = null;

  try {
    const fetchPromise = Promise.resolve().then(() => fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args
        }
      }),
      signal: controller.signal
    }));
    fetchPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Word of Model request timed out"));
      }, boundedTimeout);
    });
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    if (!res?.ok) return null;

    const contentType = String(res.headers?.get?.("content-type") ?? "").toLowerCase();
    let envelope = null;
    if (typeof res.text === "function") {
      const rawText = await res.text();
      if (!rawText || !rawText.trim()) return null;
      const trimmedStart = rawText.trimStart();
      if (
        contentType.includes("text/event-stream")
        || trimmedStart.startsWith("event:")
        || trimmedStart.startsWith("data:")
      ) {
        envelope = parseSseJsonRpc(rawText);
      } else {
        try {
          envelope = JSON.parse(rawText);
        } catch {
          envelope = parseSseJsonRpc(rawText);
        }
      }
    } else if (typeof res.json === "function") {
      envelope = await res.json();
    }

    return extractMcpToolPayload(envelope);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch {
        results[idx] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function clearWordOfModelCache() {
  memoryCacheByKey.clear();
  diskLoadedKeys.clear();
  latestSnapshot = null;
}

export function getCachedWordOfModelSnapshot(dataDir = null) {
  if (typeof dataDir === "string" && dataDir.trim()) {
    const key = cacheKeyFor(dataDir);
    if (memoryCacheByKey.has(key)) {
      return memoryCacheByKey.get(key);
    }
    if (!diskLoadedKeys.has(key)) {
      diskLoadedKeys.add(key);
      try {
        const raw = readJsonFile(cachePathFor(dataDir), null);
        const clean = sanitizeSnapshot(raw);
        if (clean) {
          memoryCacheByKey.set(key, clean);
          latestSnapshot = clean;
          return clean;
        }
      } catch {
        // Fail open on unreadable disk cache
      }
    }
    return null;
  }
  return latestSnapshot;
}

export async function refreshWordOfModelCache({
  dataDir = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  models = [],
  harnesses = ["claude-code", "codex"],
  taskTypes = [],
  forceRefresh = false,
  now = Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const existing = dataDir ? getCachedWordOfModelSnapshot(dataDir) : latestSnapshot;
  if (isDisabledByEnv(env)) {
    return existing ?? null;
  }
  if (!forceRefresh && existing && (now - existing.fetchedAt) < WORD_OF_MODEL_CACHE_TTL_MS) {
    return existing;
  }
  if (typeof fetchImpl !== "function") {
    return existing ?? null;
  }

  let rpcId = 1;
  let anySuccess = false;
  let catalogVersion = existing?.catalogVersion ?? null;
  const modelMap = new Map();

  const ensureModel = (canonicalId) => {
    if (!canonicalId) return null;
    if (!modelMap.has(canonicalId)) {
      modelMap.set(canonicalId, { benchmarks: [], reviewsByTask: {} });
    }
    return modelMap.get(canonicalId);
  };

  const addBenchmarkRow = (canonicalId, row) => {
    const entry = ensureModel(canonicalId);
    if (!entry || !row) return;
    const dupKey = `${row.benchmark}|${row.harness ?? ""}|${row.effort ?? ""}|${row.resultDate ?? ""}`;
    const existingIdx = entry.benchmarks.findIndex(
      (b) => `${b.benchmark}|${b.harness ?? ""}|${b.effort ?? ""}|${b.resultDate ?? ""}` === dupKey
    );
    if (existingIdx >= 0) {
      entry.benchmarks[existingIdx] = row;
    } else {
      entry.benchmarks.push(row);
    }
  };

  // 1. Fetch verified benchmark results per harness (and any explicitly requested models).
  const cleanHarnesses = [...new Set(
    (Array.isArray(harnesses) ? harnesses : [])
      .map((h) => sanitizeId(h, 32)?.toLowerCase())
      .filter(Boolean)
  )];
  const explicitCanonicalModels = [...new Set(
    (Array.isArray(models) ? models : [])
      .map((m) => canonicalizeModelId(m))
      .filter((m) => m && CANONICAL_MODEL_RE.test(m))
  )];

  const benchQueries = [
    ...cleanHarnesses.map((harness) => ({ harness, limit: 50 })),
    ...explicitCanonicalModels.map((model) => ({ model, limit: 20 }))
  ];

  const benchPayloads = await mapLimit(benchQueries, 4, (args) =>
    callWordOfModelTool({
      toolName: "get_benchmark_results",
      args,
      fetchImpl,
      timeoutMs,
      id: rpcId++
    })
  );

  for (const payload of benchPayloads) {
    if (!isPlainObject(payload)) continue;
    anySuccess = true;
    if (payload.catalog_version) {
      catalogVersion = sanitizeId(payload.catalog_version, 40) ?? catalogVersion;
    }
    for (const rawRow of Array.isArray(payload.results) ? payload.results : []) {
      const canonical = canonicalizeModelId(rawRow?.model);
      const cleanRow = sanitizeBenchmarkRow(rawRow);
      if (canonical && cleanRow) {
        addBenchmarkRow(canonical, cleanRow);
      }
    }
  }

  // 2. Fetch invited-reporter review summaries (ALWAYS reporters: "invited", ZERO reasoning text).
  const reviewModelTargets = [];
  const seenReviewModels = new Set();
  const pushTarget = (m) => {
    const canonical = canonicalizeModelId(m);
    if (!canonical || !CANONICAL_MODEL_RE.test(canonical) || seenReviewModels.has(canonical)) return;
    if (reviewModelTargets.length >= MAX_REVIEW_MODELS_PER_REFRESH) return;
    seenReviewModels.add(canonical);
    reviewModelTargets.push(canonical);
  };
  for (const m of explicitCanonicalModels) pushTarget(m);
  if (explicitCanonicalModels.length === 0) {
    for (const m of DEFAULT_TRACKED_MODELS) pushTarget(m);
  }
  for (const m of modelMap.keys()) pushTarget(m);

  const validTaskTypes = [...new Set(
    (Array.isArray(taskTypes) ? taskTypes : [])
      .filter((t) => WORD_OF_MODEL_TASK_TYPES.includes(t))
  )];

  const reviewJobs = [];
  for (const model of reviewModelTargets) {
    reviewJobs.push({ model, taskType: "all", args: { model, reporters: "invited", limit: 1 } });
    for (const taskType of validTaskTypes) {
      reviewJobs.push({ model, taskType, args: { model, task_type: taskType, reporters: "invited", limit: 1 } });
    }
  }

  const reviewPayloads = await mapLimit(reviewJobs, 4, async (job) => {
    const payload = await callWordOfModelTool({
      toolName: "get_model_reviews",
      args: job.args,
      fetchImpl,
      timeoutMs,
      id: rpcId++
    });
    return { job, payload };
  });

  for (const item of reviewPayloads) {
    if (!item || !isPlainObject(item.payload)) continue;
    anySuccess = true;
    if (item.payload.catalog_version) {
      catalogVersion = sanitizeId(item.payload.catalog_version, 40) ?? catalogVersion;
    }
    // Strictly read ONLY `payload.summary` — ignore `payload.reviews` and any `reasoning` text!
    const cleanSummary = sanitizeReviewSummary(item.payload.summary);
    if (cleanSummary) {
      const entry = ensureModel(item.job.model);
      if (entry) {
        entry.reviewsByTask[item.job.taskType] = cleanSummary;
      }
    }
  }

  if (!anySuccess) {
    return existing ?? null;
  }

  const snapshot = {
    version: WORD_OF_MODEL_CACHE_VERSION,
    source: WORD_OF_MODEL_MCP_URL,
    fetchedAt: Math.round(now),
    fetchedAtIso: new Date(Math.round(now)).toISOString(),
    catalogVersion,
    models: Object.fromEntries(modelMap.entries())
  };

  const key = cacheKeyFor(dataDir);
  memoryCacheByKey.set(key, snapshot);
  if (dataDir) {
    diskLoadedKeys.add(key);
    try {
      writeJsonAtomic(cachePathFor(dataDir), snapshot);
    } catch {
      // Never throw on disk write errors
    }
  }
  latestSnapshot = snapshot;
  return snapshot;
}

function lookupModelEntry(snapshot, modelId, provider = null) {
  if (!isPlainObject(snapshot?.models)) return { canonicalId: canonicalizeModelId(modelId, provider), entry: null };
  const canonical = canonicalizeModelId(modelId, provider);
  if (canonical && isPlainObject(snapshot.models[canonical])) {
    return { canonicalId: canonical, entry: snapshot.models[canonical] };
  }
  const bare = bareModelId(modelId);
  if (bare) {
    for (const [key, value] of Object.entries(snapshot.models)) {
      if (bareModelId(key) === bare && isPlainObject(value)) {
        return { canonicalId: key, entry: value };
      }
    }
  }
  return { canonicalId: canonical, entry: null };
}

function pickBestTerminalBench(benchmarks, harness = null) {
  if (!Array.isArray(benchmarks) || benchmarks.length === 0) return null;
  const tbRows = benchmarks.filter(
    (b) => b && b.benchmark === "terminal-bench" && Number.isFinite(Number(b.score))
  );
  if (tbRows.length === 0) return null;

  const cleanHarness = typeof harness === "string" && harness.trim() ? harness.trim().toLowerCase() : null;
  const allowedHarnesses = cleanHarness ? (HARNESS_ALIASES[cleanHarness] ?? [cleanHarness]) : null;
  const harnessMatches = allowedHarnesses
    ? tbRows.filter((b) => b.harness && allowedHarnesses.includes(String(b.harness).toLowerCase()))
    : [];
  const pool = harnessMatches.length > 0 ? harnessMatches : tbRows;

  const sorted = [...pool].sort((a, b) => {
    const dateCmp = String(b.resultDate ?? "").localeCompare(String(a.resultDate ?? ""));
    if (dateCmp !== 0) return dateCmp;
    const trialCmp = (Number(b.trials) || 0) - (Number(a.trials) || 0);
    if (trialCmp !== 0) return trialCmp;
    return Number(b.score) - Number(a.score);
  });
  return sorted[0] ?? null;
}

function isQualifiedReviewSummary(summary) {
  if (!isPlainObject(summary)) return false;
  const reviews = Number(summary.reviews ?? 0);
  const invitedGroups = Number(summary.invitedGroups ?? summary.invited_groups ?? 0);
  const overall = summary.overall;
  return (
    Number.isFinite(reviews) && reviews >= MIN_QUALIFIED_REVIEWS
    && Number.isFinite(invitedGroups) && invitedGroups >= MIN_QUALIFIED_INVITED_GROUPS
    && overall !== null && overall !== undefined && Number.isFinite(Number(overall))
  );
}

export function scoreModelFromSnapshot(modelId, {
  provider = null,
  taskType = null,
  harness = null,
  snapshot = null
} = {}) {
  const { canonicalId, entry } = lookupModelEntry(snapshot, modelId, provider);
  if (!entry) {
    return {
      modelId: canonicalId,
      hasEvidence: false,
      score: null,
      benchmarkScore: null,
      reviewOverall: null,
      reviewCount: 0,
      invitedGroups: 0,
      riskPenalty: 0,
      severeRegression: false,
      traitRates: {},
      reason: "no Word of Model evidence"
    };
  }

  const bestBench = pickBestTerminalBench(entry.benchmarks, harness);
  const benchmarkScore = bestBench ? round2(Math.max(0, Math.min(100, Number(bestBench.score)))) : null;

  const reviewsByTask = isPlainObject(entry.reviewsByTask) ? entry.reviewsByTask : {};
  const taskSummary = taskType && isPlainObject(reviewsByTask[taskType]) ? reviewsByTask[taskType] : null;
  const allSummary = isPlainObject(reviewsByTask.all) ? reviewsByTask.all : null;

  let chosenSummary = null;
  let usedTaskScope = null;
  if (isQualifiedReviewSummary(taskSummary)) {
    chosenSummary = taskSummary;
    usedTaskScope = taskType;
  } else if (isQualifiedReviewSummary(allSummary)) {
    chosenSummary = allSummary;
    usedTaskScope = "all";
  }

  const rawObservedSummary = chosenSummary ?? taskSummary ?? allSummary ?? null;
  const reviewCount = toNonNegInt(rawObservedSummary?.reviews ?? 0);
  const invitedGroups = toNonNegInt(rawObservedSummary?.invitedGroups ?? rawObservedSummary?.invited_groups ?? 0);

  let reviewOverall = null;
  let riskPenalty = 0;
  let severeRegression = false;
  let traitRates = {};

  if (chosenSummary) {
    reviewOverall = round2(Math.max(0, Math.min(5, Number(chosenSummary.overall))));
    traitRates = sanitizeNumericMap(chosenSummary.traitRates ?? chosenSummary.trait_rates, { min: 0, max: 1 });
    for (const [trait, weight] of Object.entries(NEGATIVE_TRAIT_PENALTIES)) {
      const rate = traitRates[trait] ?? 0;
      if (rate > 0) {
        riskPenalty += rate * weight;
      }
      const severeAt = SEVERE_REGRESSION_THRESHOLDS[trait];
      if (severeAt !== undefined && rate >= severeAt) {
        severeRegression = true;
      }
    }
    riskPenalty = round2(Math.min(60, riskPenalty));
  }

  const hasBenchmark = benchmarkScore !== null;
  const hasReviews = reviewOverall !== null;
  const hasEvidence = hasBenchmark || hasReviews;

  let score = null;
  if (hasBenchmark && hasReviews) {
    const reviewScore100 = reviewOverall * 20;
    score = round2(Math.max(0, Math.min(100, (benchmarkScore * 0.55) + (reviewScore100 * 0.45) - riskPenalty)));
  } else if (hasBenchmark) {
    score = round2(Math.max(0, Math.min(100, benchmarkScore)));
  } else if (hasReviews) {
    const reviewScore100 = reviewOverall * 20;
    score = round2(Math.max(0, Math.min(100, reviewScore100 - riskPenalty)));
  }

  const reasonParts = [];
  if (hasBenchmark) reasonParts.push(`terminal-bench ${benchmarkScore}`);
  if (hasReviews) {
    reasonParts.push(`invited reviews ${reviewOverall}/5 (${usedTaskScope}, n=${reviewCount}, groups=${invitedGroups})`);
  } else if (reviewCount > 0 || invitedGroups > 0) {
    reasonParts.push(`ignored low-sample reviews (n=${reviewCount}, groups=${invitedGroups})`);
  }
  if (riskPenalty > 0) {
    reasonParts.push(`risk penalty -${riskPenalty}${severeRegression ? " [severe]" : ""}`);
  }
  if (reasonParts.length === 0) {
    reasonParts.push("no qualified Word of Model evidence");
  }

  return {
    modelId: canonicalId,
    hasEvidence,
    score,
    benchmarkScore,
    reviewOverall,
    reviewCount,
    invitedGroups,
    riskPenalty,
    severeRegression,
    traitRates,
    reason: reasonParts.join("; ")
  };
}

export function rankCandidatesWithWordOfModel({
  candidates = [],
  provider = null,
  taskType = null,
  harness = null,
  snapshot = null,
  minMargin = 4
} = {}) {
  const uniqueCandidates = [];
  const seen = new Set();
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCandidates.push(clean);
  }

  if (uniqueCandidates.length === 0) {
    return { best: null, ranked: [], usedEvidence: false };
  }

  const evaluated = uniqueCandidates.map((candidate, index) => ({
    candidate,
    index,
    ...scoreModelFromSnapshot(candidate, { provider, taskType, harness, snapshot })
  }));

  const ranked = [...evaluated].sort((a, b) => {
    if (a.hasEvidence !== b.hasEvidence) return a.hasEvidence ? -1 : 1;
    if (a.hasEvidence && b.hasEvidence && b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  const baseline = evaluated[0];
  let best = baseline.candidate;
  let usedEvidence = false;

  const topEvidenced = ranked.find((item) => item.hasEvidence) ?? null;

  if (baseline.hasEvidence && topEvidenced) {
    if (baseline.severeRegression) {
      const cleanAlternative = ranked.find(
        (item) => item.candidate !== baseline.candidate && item.hasEvidence && !item.severeRegression
      );
      if (cleanAlternative && cleanAlternative.score >= baseline.score - 5) {
        best = cleanAlternative.candidate;
        usedEvidence = true;
      } else if (topEvidenced.candidate !== baseline.candidate && (topEvidenced.score - baseline.score) >= minMargin) {
        best = topEvidenced.candidate;
        usedEvidence = true;
      }
    } else if (
      topEvidenced.candidate !== baseline.candidate
      && !topEvidenced.severeRegression
      && (topEvidenced.score - baseline.score) >= minMargin
    ) {
      best = topEvidenced.candidate;
      usedEvidence = true;
    }
  }

  return {
    best,
    ranked,
    usedEvidence
  };
}
