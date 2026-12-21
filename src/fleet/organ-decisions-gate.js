// Optional Executive Organ v3.1 plugin for the Fleet Supervisor decisions gate.
//
// Speaks only the public Executive Organ HTTP contract (`POST /v1/streams`,
// `POST /v1/decide`, `POST /v1/outcome`, `GET /v1/state`). Completely inert
// when unconfigured (no network calls, no file reads, no timers).
//
// Modes (OPENAGI_FLEET_ORGAN_MODE):
//   off     - disabled (default); passes through to existing decisions gate
//   shadow  - runs Organ in parallel without changing verdicts, tracks live
//             agreement, and teaches Organ from fallback/judge/owner outcomes
//   hybrid  - resolves locally when warm & confident ($0 LLM tokens), escalates
//             cold/uncertain/audited cases to the fallback gate and closes loop
//   replace - replaces the LLM decisions gate directly (safe wait while cold,
//             full local routing once warm, continuous online outcome learning)

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BREAKER_COOLDOWN_MS, BREAKER_FAILURES } from "../learning/model-client.js";
import { validateOrganBaseUrl } from "../learning/organ-client.js";
import { clampTail, clampText, redactSecrets, stripCharterHeader } from "./contracts.js";

export const ORGAN_GATE_MODES = Object.freeze(["off", "shadow", "hybrid", "replace"]);
export const ORGAN_GATE_CLASSES = Object.freeze(["wait", "send", "ask-owner"]);
export const DEFAULT_FLEET_ORGAN_STREAM_ID = "fleet_supervisor_gate";
export const DEFAULT_FLEET_ORGAN_TIMEOUT_MS = 1_500;
export const DEFAULT_FLEET_ORGAN_SIGMA_MAX = 0.12;
export const DEFAULT_FLEET_ORGAN_MIN_CONFIDENCE = 0.65;
export const DEFAULT_FLEET_ORGAN_COLD_LABELS = 20;

const TOKEN_PATTERN = /^[\x21-\x7e]{1,512}$/;
const CACHE_TTL_MS = 6 * 60 * 60_000;
const CACHE_MAX_ENTRIES = 800;
const MAX_PENDING_DECISIONS = 1_000;
const MAX_LATENCY_SAMPLES = 256;
const BATCH_CONCURRENCY = 4;
const OUTCOME_CONCURRENCY = 2;
const MAX_OUTCOME_QUEUE = 256;
const TRANSIENT_RETRY_DELAY_MS = 100;

function classifyTransportError(err) {
  const msg = String(err?.cause?.code || err?.code || err?.name || err?.message || "").toLowerCase();
  if (msg.includes("timeout") || msg.includes("abort")) return "timeout";
  if (/http\s+5\d\d/.test(msg)) return "http5xx";
  if (/http\s+4\d\d/.test(msg)) return "http4xx";
  if (
    msg.includes("econnreset")
    || msg.includes("epipe")
    || msg.includes("und_err_socket")
    || msg.includes("socket")
    || msg.includes("other side closed")
    || msg.includes("fetch failed")
    || msg.includes("econnrefused")
  ) return "socket";
  return "other";
}

function isRetryableOrganError(err) {
  const kind = classifyTransportError(err);
  return kind === "socket" || kind === "http5xx";
}

function resolveKeyFilePath(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  let file = value.trim();
  if (file === "~" || file.startsWith("~/")) file = path.join(os.homedir(), file.slice(1));
  return path.isAbsolute(file) ? file : null;
}

function parseNumber(raw, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function parseFleetOrganMode(raw, decisionsEnv = null) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (ORGAN_GATE_MODES.includes(clean)) return clean;
  if (String(decisionsEnv ?? "").trim().toLowerCase() === "organ") return "replace";
  return "off";
}

export function resolveFleetOrganConfig(overrides = {}, env = {}) {
  const src = overrides && typeof overrides === "object" ? overrides : {};
  const mode = parseFleetOrganMode(src.mode ?? env.OPENAGI_FLEET_ORGAN_MODE, env.OPENAGI_FLEET_DECISIONS);
  const rawUrl = src.url ?? env.OPENAGI_FLEET_ORGAN_URL ?? env.OPENAGI_ORGAN_API_URL ?? "";
  const url = validateOrganBaseUrl(rawUrl);
  const rawKey = src.apiKey ?? env.OPENAGI_FLEET_ORGAN_KEY ?? env.OPENAGI_ORGAN_API_KEY ?? "";
  const apiKey = typeof rawKey === "string" && TOKEN_PATTERN.test(rawKey.trim()) ? rawKey.trim() : null;
  const apiKeyFile = url
    ? resolveKeyFilePath(src.apiKeyFile ?? env.OPENAGI_FLEET_ORGAN_KEY_FILE ?? env.OPENAGI_ORGAN_API_KEY_FILE ?? "")
    : null;
  const streamId = String(src.streamId ?? env.OPENAGI_FLEET_ORGAN_STREAM_ID ?? DEFAULT_FLEET_ORGAN_STREAM_ID)
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .slice(0, 64) || DEFAULT_FLEET_ORGAN_STREAM_ID;
  const timeoutMs = parseNumber(
    src.timeoutMs ?? env.OPENAGI_FLEET_ORGAN_TIMEOUT_MS ?? env.OPENAGI_ORGAN_TIMEOUT_MS,
    DEFAULT_FLEET_ORGAN_TIMEOUT_MS,
    { min: 250, max: 15_000 }
  );
  const sigmaMax = parseNumber(
    src.sigmaMax ?? env.OPENAGI_FLEET_ORGAN_SIGMA_MAX,
    DEFAULT_FLEET_ORGAN_SIGMA_MAX,
    { min: 0.01, max: 1.0 }
  );
  const minConfidence = parseNumber(
    src.minConfidence ?? env.OPENAGI_FLEET_ORGAN_MIN_CONFIDENCE,
    DEFAULT_FLEET_ORGAN_MIN_CONFIDENCE,
    { min: 0.0, max: 0.99 }
  );
  const coldStartMinLabels = Math.round(parseNumber(
    src.coldStartMinLabels ?? env.OPENAGI_FLEET_ORGAN_COLD_LABELS,
    DEFAULT_FLEET_ORGAN_COLD_LABELS,
    { min: 0, max: 500 }
  ));

  return {
    mode,
    url,
    apiKey,
    apiKeyFile,
    streamId,
    timeoutMs,
    sigmaMax,
    minConfidence,
    coldStartMinLabels
  };
}

function boundedSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Number(sorted[idx].toFixed(2));
}

function maskElapsed(text) {
  return String(text ?? "").replace(
    /\b((?:waiting|waited|no\s+(?:word|update(?:\s+from\s+you)?)\s+in|queued|elapsed|idle|silent|quiet|has\s+been|full\s+verify|quick\s+verify)\s+(?:for\s+)?)(?:\d+(?:\.\d+)?\s?(?:ms|s|m|h|d|min|mins|minutes?|hours?|days?)(?:\s+\d+(?:\.\d+)?\s?(?:ms|s|m|h|d|min|mins|minutes?|hours?|days?))?)\b/gi,
    "$1#"
  );
}

function cacheDigest(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function entryCacheKey({ thread, decision, pr: readPr, keyPr, classified }) {
  const pr = keyPr ?? readPr;
  return cacheDigest([
    thread?.key ?? "",
    thread?.lastActivityAt ?? "",
    thread?.lastAgentAt ?? "",
    thread?.lastUserAt ?? "",
    pr?.ref ?? "",
    pr?.headOid ?? "",
    pr?.state ?? "",
    pr?.ci?.state ?? "",
    pr?.mergeState ?? "",
    decision?.playbook ?? "",
    classified?.state ?? "",
    maskElapsed(decision?.message ?? "")
  ]);
}

function scrubError(err, token) {
  const raw = String(err?.message ?? err ?? "request failed");
  const scrubbed = token && token.length >= 8 ? raw.split(token).join("[REDACTED]") : raw;
  return clampText(redactSecrets(scrubbed), 140) || "request failed";
}

function idleMinutes(thread, nowMs) {
  const ts = Date.parse(thread?.lastActivityAt ?? thread?.lastAgentAt ?? "") || 0;
  if (!ts || !Number.isFinite(nowMs)) return 0;
  return Math.max(0, Math.min(10_080, Number(((nowMs - ts) / 60_000).toFixed(2))));
}

export function buildOrganDecisionPayload(entry, { nowMs = Date.now(), streamId = DEFAULT_FLEET_ORGAN_STREAM_ID } = {}) {
  const { thread, decision, pr, classified, ledger } = entry ?? {};
  const title = clampText(redactSecrets(thread?.title || thread?.workspace || thread?.key || ""), 100);
  const playbook = String(decision?.playbook ?? "nudge");
  const state = String(classified?.state ?? "idle");
  const initialGoal = stripCharterHeader(thread?.meta?.firstUserText).trim()
    ? clampText(redactSecrets(stripCharterHeader(thread.meta.firstUserText)), 240)
    : "";
  const lastOwner = clampTail(redactSecrets(thread?.lastUserText ?? ""), 240);
  const lastAgent = clampTail(
    redactSecrets(thread?.lastAgentFull || thread?.lastAgentTail || thread?.lastAgentText || ""),
    680
  );
  const planned = clampText(redactSecrets(decision?.message ?? ""), 200);
  const failing = Array.isArray(pr?.ci?.failing) ? pr.ci.failing.slice(0, 4) : [];

  const parts = [
    `playbook=${playbook} state=${state}`,
    title ? `title=${title}` : "",
    pr?.ref ? `pr=${pr.ref} pr_state=${pr.state ?? "unknown"} ci=${pr.ci?.state ?? "none"}${failing.length ? ` failing=${failing.join(",")}` : ""}` : "",
    initialGoal ? `goal=${initialGoal}` : "",
    lastOwner ? `owner=${lastOwner}` : "",
    lastAgent ? `agent=${lastAgent}` : "",
    planned ? `planned=${planned}` : ""
  ].filter(Boolean);

  const entityId = String(thread?.key ?? "unknown").slice(0, 128);
  const features = {
    playbook,
    classified_state: state,
    requires_judge: Boolean(decision?.requiresJudge),
    newly_completed_workflow: playbook === "workflow-finished",
    interrupted_mid_work: Boolean(thread?.meta?.interruptedTool || thread?.agentStatus === "aborted"),
    has_pr: Boolean(pr),
    pr_state: String(pr?.state ?? "none"),
    pr_is_draft: Boolean(pr?.isDraft),
    pr_ci_state: String(pr?.ci?.state ?? "none"),
    pr_failing_count: failing.length,
    has_last_owner_msg: Boolean(lastOwner),
    has_last_agent_msg: Boolean(lastAgent),
    agent_ends_with_question: /\?\s*$/.test(lastAgent),
    idle_min: idleMinutes(thread, nowMs),
    nudge_attempts: Math.max(0, Number(ledger?.attemptsWithoutProgress ?? 0) || 0)
  };

  const payload = {
    stream_id: streamId,
    entity_id: entityId,
    t_ms: Math.floor(nowMs),
    text: clampText(parts.join("\n"), 1400),
    features
  };
  if (pr?.ref) {
    payload.edges = { [`pr:${String(pr.ref).slice(0, 96)}`]: 0.5 };
  }
  return payload;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, worker));
  return out;
}

function safeHost(baseUrl) {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host;
  } catch {
    return null;
  }
}

export function createOrganDecisionsGate({
  config = {},
  env = {},
  fallbackGate = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  meter = null
} = {}) {
  const settings = resolveFleetOrganConfig(config?.organ, env);
  const mode = settings.mode;
  const baseUrl = settings.url;
  const streamId = settings.streamId;
  const timeoutMs = settings.timeoutMs;

  let cachedToken = undefined;
  function readToken() {
    if (cachedToken !== undefined) return cachedToken;
    if (settings.apiKey) {
      cachedToken = settings.apiKey;
      return cachedToken;
    }
    cachedToken = null;
    if (!settings.apiKeyFile) return null;
    try {
      const raw = fs.readFileSync(settings.apiKeyFile, "utf8").trim();
      if (TOKEN_PATTERN.test(raw)) cachedToken = raw;
    } catch {
      // Missing/unreadable key file keeps the plugin inert.
    }
    return cachedToken;
  }

  const organConfigured = mode !== "off" && Boolean(baseUrl) && typeof fetchImpl === "function";
  const organEnabled = () => organConfigured && readToken() !== null;

  let failures = 0;
  let openUntil = 0;
  let probing = false;
  let streamReady = false;
  let streamInFlight = null;

  const cache = new Map();            // cacheKey -> { verdict, threadKey, at }
  const shadowCache = new Map();      // cacheKey -> { at }
  const pendingDecisions = new Map(); // threadKey -> { decisionId, at }
  const outcomeQueue = [];
  let outcomeInFlight = 0;

  function enqueueOutcome(task) {
    return new Promise((resolve) => {
      if (outcomeQueue.length >= MAX_OUTCOME_QUEUE) {
        const dropped = outcomeQueue.shift();
        dropped?.resolve(false);
      }
      outcomeQueue.push({ task, resolve });
      drainOutcomeQueue();
    });
  }

  function drainOutcomeQueue() {
    while (outcomeInFlight < OUTCOME_CONCURRENCY && outcomeQueue.length > 0) {
      const next = outcomeQueue.shift();
      outcomeInFlight += 1;
      Promise.resolve()
        .then(() => next.task())
        .then(
          (val) => next.resolve(Boolean(val)),
          () => next.resolve(false)
        )
        .finally(() => {
          outcomeInFlight -= 1;
          drainOutcomeQueue();
        });
    }
  }

  const stats = {
    nCalls: 0,
    nDecisions: 0,
    nOutcomes: 0,
    nErrors: 0,
    nRetries: 0,
    nLocalResolved: 0,
    nEscalated: 0,
    shadowMatched: 0,
    shadowTotal: 0,
    latenciesMs: [],
    lastCallAt: null,
    lastError: null,
    lastErrorAt: null,
    lastTransientError: null,
    errorCounts: { timeout: 0, socket: 0, http5xx: 0, http4xx: 0, other: 0 }
  };

  function recordLatency(ms) {
    stats.latenciesMs.push(ms);
    if (stats.latenciesMs.length > MAX_LATENCY_SAMPLES) stats.latenciesMs.shift();
  }

  function admit() {
    if (failures < BREAKER_FAILURES) return true;
    if (now() < openUntil || probing) return false;
    probing = true;
    return true;
  }

  async function requestOnce(method, endpoint, body, token) {
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      connection: "close"
    };
    const init = {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(`${baseUrl}${endpoint}`, init);
    if (!res || res.status < 200 || res.status >= 300) {
      try { await res?.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error(`HTTP ${res?.status ?? "error"}`);
    }
    const json = await res.json();
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error("non-object JSON");
    }
    return json;
  }

  async function request(method, endpoint, body) {
    if (!organEnabled() || !admit()) return null;
    const token = readToken();
    if (!token) return null;
    const isProbe = probing === true;
    const t0 = now();
    stats.nCalls += 1;
    stats.lastCallAt = new Date(t0).toISOString();
    try {
      let json;
      try {
        json = await requestOnce(method, endpoint, body, token);
      } catch (firstErr) {
        if (!isRetryableOrganError(firstErr)) throw firstErr;
        stats.nRetries += 1;
        await new Promise((r) => setTimeout(r, TRANSIENT_RETRY_DELAY_MS));
        json = await requestOnce(method, endpoint, body, token);
      }
      failures = 0;
      openUntil = 0;
      stats.lastError = null;
      recordLatency(Math.max(0, now() - t0));
      return json;
    } catch (err) {
      failures += 1;
      stats.nErrors += 1;
      const scrubbed = scrubError(err, token);
      const kind = classifyTransportError(err);
      stats.errorCounts[kind] = (stats.errorCounts[kind] ?? 0) + 1;
      stats.lastError = scrubbed;
      stats.lastTransientError = scrubbed;
      stats.lastErrorAt = new Date(now()).toISOString();
      if (failures >= BREAKER_FAILURES) openUntil = now() + BREAKER_COOLDOWN_MS;
      return null;
    } finally {
      if (isProbe) probing = false;
    }
  }

  async function ensureStream() {
    if (!organEnabled()) return false;
    if (streamReady) return true;
    if (streamInFlight) return streamInFlight;
    streamInFlight = (async () => {
      const res = await request("POST", "/v1/streams", {
        stream_id: streamId,
        mode: "classify",
        classes: [...ORGAN_GATE_CLASSES],
        uncertainty_gate: {
          sigma_max: settings.sigmaMax,
          min_confidence: settings.minConfidence,
          cold_start_min_labels: settings.coldStartMinLabels
        }
      });
      if (res?.ok) {
        streamReady = true;
        return true;
      }
      return false;
    })().finally(() => {
      streamInFlight = null;
    });
    return streamInFlight;
  }

  async function decideEntry(entry, started) {
    if (!(await ensureStream())) return null;
    const payload = buildOrganDecisionPayload(entry, { nowMs: started, streamId });
    let res = await request("POST", "/v1/decide", payload);
    if (!res && streamReady) {
      // Retry once if server restarted and stream needs re-registration
      streamReady = false;
      if (await ensureStream()) {
        res = await request("POST", "/v1/decide", payload);
      }
    }
    if (!res?.ok) return null;
    stats.nDecisions += 1;
    const threadKey = entry?.thread?.key;
    if (threadKey && typeof res.decision_id === "string" && res.decision_id) {
      boundedSet(pendingDecisions, threadKey, { decisionId: res.decision_id, at: started }, MAX_PENDING_DECISIONS);
    }
    return res;
  }

  function clearThreadCache(threadKey) {
    if (!threadKey) return;
    for (const [k, entry] of cache) {
      if (entry.threadKey === threadKey) cache.delete(k);
    }
  }

  async function recordOutcome(threadKey, outcome, { decisionId = null, tResolvedMs = null } = {}) {
    if (!organEnabled()) return false;
    const cleanOutcome = String(outcome ?? "").trim();
    if (!ORGAN_GATE_CLASSES.includes(cleanOutcome)) return false;
    const pending = threadKey ? pendingDecisions.get(threadKey) : null;
    const resolvedDecisionId = (typeof decisionId === "string" && decisionId.trim()) ? decisionId.trim() : pending?.decisionId ?? null;
    if (!resolvedDecisionId && !threadKey) return false;
    if (threadKey && pending && (!decisionId || pending.decisionId === resolvedDecisionId)) {
      pendingDecisions.delete(threadKey);
    }
    clearThreadCache(threadKey);
    const body = {
      stream_id: streamId,
      outcome: cleanOutcome,
      ...(resolvedDecisionId ? { decision_id: resolvedDecisionId } : { entity_id: String(threadKey).slice(0, 128) }),
      ...(Number.isFinite(tResolvedMs) ? { t_resolved_ms: Math.floor(tResolvedMs) } : {})
    };
    return enqueueOutcome(async () => {
      if (!(await ensureStream())) return false;
      const res = await request("POST", "/v1/outcome", body);
      if (res?.ok) {
        stats.nOutcomes += 1;
        return true;
      }
      return false;
    });
  }

  function pruneCache(ts) {
    for (const [k, entry] of cache) {
      if (ts - entry.at >= CACHE_TTL_MS) cache.delete(k);
    }
    while (cache.size > CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (!oldest) break;
      cache.delete(oldest);
    }
    for (const [k, entry] of shadowCache) {
      if (ts - entry.at >= CACHE_TTL_MS) shadowCache.delete(k);
    }
    while (shadowCache.size > CACHE_MAX_ENTRIES) {
      const oldest = shadowCache.keys().next().value;
      if (!oldest) break;
      shadowCache.delete(oldest);
    }
  }

  function toOrganVerdict(res, { overrideAction = null, reasonPrefix = "organ local" } = {}) {
    const choice = ORGAN_GATE_CLASSES.includes(res?.choice) ? res.choice : "wait";
    const action = overrideAction ?? choice;
    const conf = typeof res?.confidence === "number" && Number.isFinite(res.confidence) ? res.confidence : 0;
    const sigma = typeof res?.sigma === "number" && Number.isFinite(res.sigma) ? res.sigma : null;
    const probs = res?.probs && typeof res.probs === "object" ? res.probs : {};
    const pKeep = typeof probs.send === "number" ? probs.send : 0;
    const pOwner = typeof probs["ask-owner"] === "number" ? probs["ask-owner"] : 0;
    return {
      action,
      source: "organ",
      route: res?.route ?? "escalate",
      warm: Boolean(res?.warm),
      decisionId: res?.decision_id ?? null,
      confidence: conf,
      sigma,
      probs,
      pKeepAlive: pKeep,
      pNeedsOwner: pOwner,
      inputTokens: 0,
      reason: `${reasonPrefix} (${action}, p=${conf.toFixed(2)}${sigma !== null ? `, sigma=${sigma.toFixed(3)}` : ""})`
    };
  }

  function noteShadowComparison(organChoice, referenceAction) {
    if (!ORGAN_GATE_CLASSES.includes(organChoice) || !ORGAN_GATE_CLASSES.includes(referenceAction)) return;
    stats.shadowTotal += 1;
    if (organChoice === referenceAction) stats.shadowMatched += 1;
  }

  async function evaluateBatch(entries, { started = now() } = {}) {
    if (!Array.isArray(entries) || entries.length === 0) return new Map();

    // Completely inert when off or missing credentials: pass straight to fallbackGate.
    if (!organEnabled()) {
      return fallbackGate?.enabled ? fallbackGate.evaluateBatch(entries, { started }) : new Map();
    }

    pruneCache(started);

    // 1. SHADOW MODE: never change supervisor verdicts; compare & teach online.
    if (mode === "shadow") {
      const fallbackPromise = fallbackGate?.enabled
        ? fallbackGate.evaluateBatch(entries, { started })
        : Promise.resolve(new Map());
      const uncachedShadow = entries
        .map((entry) => ({ entry, cKey: entryCacheKey(entry) }))
        .filter(({ cKey, entry }) => {
          const hit = shadowCache.get(cKey);
          const ttlMs = config?.judge?.enabled && entry?.decision?.requiresJudge ? 10 * 60_000 : CACHE_TTL_MS;
          return !(hit && started - hit.at < ttlMs);
        });
      const organPromise = mapLimit(uncachedShadow, BATCH_CONCURRENCY, async ({ entry, cKey }) => {
        const res = await decideEntry(entry, started);
        if (res) shadowCache.set(cKey, { at: started });
        return { entry, res };
      });
      const [fallbackVerdicts, organResults] = await Promise.all([fallbackPromise, organPromise]);
      for (const { entry, res } of organResults) {
        if (!res) continue;
        const fv = fallbackVerdicts.get(entry.thread.key);
        if (fv && ORGAN_GATE_CLASSES.includes(fv.action)) {
          noteShadowComparison(res.choice, fv.action);
          void recordOutcome(entry.thread.key, fv.action, { decisionId: res.decision_id, tResolvedMs: started });
        }
      }
      return fallbackVerdicts;
    }

    // 2. HYBRID & REPLACE MODES
    const verdicts = new Map();
    const uncached = [];
    let cachedHits = 0;
    for (const entry of entries) {
      const cKey = entryCacheKey(entry);
      const hit = cache.get(cKey);
      const ttlMs = config?.judge?.enabled && entry?.decision?.requiresJudge ? 10 * 60_000 : CACHE_TTL_MS;
      if (hit && started - hit.at < ttlMs) {
        verdicts.set(entry.thread.key, { ...hit.verdict, cached: true });
        cachedHits += 1;
      } else {
        uncached.push({ ...entry, cKey });
      }
    }
    if (cachedHits && typeof meter === "function") {
      try { meter({ skipped: "cached", skippedItems: cachedHits }); } catch { /* telemetry only */ }
    }
    if (uncached.length === 0) return verdicts;

    const organResults = await mapLimit(uncached, BATCH_CONCURRENCY, async (entry) => ({
      entry,
      res: await decideEntry(entry, started)
    }));

    const escalated = [];

    for (const { entry, res } of organResults) {
      const threadKey = entry.thread.key;

      if (mode === "hybrid") {
        const canResolveLocally = Boolean(
          res
          && res.warm === true
          && res.route === "local"
          && ORGAN_GATE_CLASSES.includes(res.choice)
        );
        if (canResolveLocally) {
          stats.nLocalResolved += 1;
          const verdict = toOrganVerdict(res, { reasonPrefix: "organ local" });
          cache.set(entry.cKey, { verdict, threadKey, at: started });
          verdicts.set(threadKey, verdict);
          try { meter?.({ calls: 1, items: 1, inputTokens: 0, model: "organ-v3.1", ok: true }); } catch { /* telemetry */ }
        } else {
          stats.nEscalated += 1;
          escalated.push({ entry, res });
        }
        continue;
      }

      // mode === "replace"
      if (!res) {
        verdicts.set(threadKey, { action: "error", source: "organ", error: stats.lastError ?? "organ unavailable" });
        continue;
      }
      if (!res.warm) {
        // Safe cold-start policy: hold speculative nudges while warming up (< coldStartMinLabels).
        stats.nEscalated += 1;
        const verdict = toOrganVerdict(res, {
          overrideAction: "wait",
          reasonPrefix: "organ warming up"
        });
        cache.set(entry.cKey, { verdict, threadKey, at: started });
        verdicts.set(threadKey, verdict);
        try { meter?.({ calls: 1, items: 1, inputTokens: 0, model: "organ-v3.1", ok: true }); } catch { /* telemetry */ }
        continue;
      }
      const uncertainSend = res.route === "escalate" && res.choice === "send" && Number(res.confidence ?? 0) < settings.minConfidence;
      const verdict = uncertainSend
        ? toOrganVerdict(res, { overrideAction: "wait", reasonPrefix: "organ uncertain send held" })
        : toOrganVerdict(res, { reasonPrefix: res.route === "local" ? "organ local" : "organ warm" });
      if (uncertainSend) stats.nEscalated += 1;
      else stats.nLocalResolved += 1;
      cache.set(entry.cKey, { verdict, threadKey, at: started });
      verdicts.set(threadKey, verdict);
      try { meter?.({ calls: 1, items: 1, inputTokens: 0, model: "organ-v3.1", ok: true }); } catch { /* telemetry */ }
    }

    if (escalated.length > 0) {
      if (fallbackGate?.enabled) {
        const fbVerdicts = await fallbackGate.evaluateBatch(
          escalated.map((item) => item.entry),
          { started }
        );
        for (const { entry, res } of escalated) {
          const threadKey = entry.thread.key;
          const fv = fbVerdicts.get(threadKey);
          if (fv) {
            verdicts.set(threadKey, fv);
            if (ORGAN_GATE_CLASSES.includes(fv.action)) {
              cache.set(entry.cKey, { verdict: fv, threadKey, at: started });
              if (res) {
                noteShadowComparison(res.choice, fv.action);
                void recordOutcome(threadKey, fv.action, { decisionId: res.decision_id, tResolvedMs: started });
              }
            }
          }
        }
      } else {
        // Hybrid without fallback gate: hold safely on uncertain/cold cases while preserving decision_id.
        for (const { entry, res } of escalated) {
          const threadKey = entry.thread.key;
          if (!res) {
            verdicts.set(threadKey, { action: "error", source: "organ", error: stats.lastError ?? "organ unavailable" });
            continue;
          }
          const verdict = toOrganVerdict(res, {
            overrideAction: "wait",
            reasonPrefix: res.warm ? "organ escalated (no fallback)" : "organ warming up"
          });
          cache.set(entry.cKey, { verdict, threadKey, at: started });
          verdicts.set(threadKey, verdict);
        }
      }
    }

    return verdicts;
  }

  async function telemetry({ includeRemote = false } = {}) {
    const active = organEnabled();
    const totalRouted = stats.nLocalResolved + stats.nEscalated;
    const localResolutionRate = totalRouted > 0 ? Number((stats.nLocalResolved / totalRouted).toFixed(4)) : null;
    const shadowAgreementRate = stats.shadowTotal > 0 ? Number((stats.shadowMatched / stats.shadowTotal).toFixed(4)) : null;

    let remote = null;
    if (includeRemote && active) {
      const state = await request("GET", `/v1/state?stream_id=${encodeURIComponent(streamId)}`);
      if (state?.ok) {
        const metrics = state.metrics && typeof state.metrics === "object" ? state.metrics : state;
        remote = {
          version: typeof state.version === "string" ? state.version : null,
          streamId,
          warm: Boolean(state.warm),
          nDecisions: Number(state.n_decisions ?? 0),
          nOutcomes: Number(state.n_outcomes ?? 0),
          accuracy: typeof metrics.accuracy === "number" ? metrics.accuracy : null,
          weightedAccuracy: typeof metrics.weighted_accuracy === "number" ? metrics.weighted_accuracy : null,
          nll: typeof metrics.nll === "number" ? metrics.nll : null,
          weightedNll: typeof metrics.weighted_nll === "number" ? metrics.weighted_nll : null,
          meanSigma: typeof metrics.mean_sigma === "number" ? metrics.mean_sigma : null,
          localRouteRate: typeof state.local_route_rate === "number" ? state.local_route_rate : null
        };
      }
    }

    return {
      ok: true,
      enabled: active,
      mode,
      streamId,
      host: safeHost(baseUrl),
      timeoutMs,
      circuitOpen: failures >= BREAKER_FAILURES && now() < openUntil,
      fallbackEnabled: Boolean(fallbackGate?.enabled),
      fallbackModel: fallbackGate?.model ?? null,
      stats: {
        nCalls: stats.nCalls,
        nDecisions: stats.nDecisions,
        nOutcomes: stats.nOutcomes,
        nErrors: stats.nErrors,
        nRetries: stats.nRetries,
        nLocalResolved: stats.nLocalResolved,
        nEscalated: stats.nEscalated,
        localResolutionRate,
        shadowMatched: stats.shadowMatched,
        shadowTotal: stats.shadowTotal,
        shadowAgreementRate,
        p50Ms: percentile(stats.latenciesMs, 0.5),
        p95Ms: percentile(stats.latenciesMs, 0.95),
        lastCallAt: stats.lastCallAt,
        lastError: stats.lastError,
        lastErrorAt: stats.lastErrorAt,
        lastTransientError: stats.lastTransientError,
        errorCounts: { ...stats.errorCounts }
      },
      remote
    };
  }

  return {
    get enabled() {
      if (!organEnabled()) return Boolean(fallbackGate?.enabled);
      if (mode === "shadow") return Boolean(fallbackGate?.enabled) || true;
      return true;
    },
    get organEnabled() {
      return organEnabled();
    },
    get mode() {
      return mode;
    },
    get streamId() {
      return streamId;
    },
    get model() {
      if (!organEnabled()) return fallbackGate?.model ?? null;
      if (mode === "replace") return "organ-v3.1";
      if (mode === "hybrid") return fallbackGate?.model ? `organ-v3.1+${fallbackGate.model}` : "organ-v3.1";
      return fallbackGate?.model ? `${fallbackGate.model} (organ shadow)` : "organ-v3.1 (shadow)";
    },
    get url() {
      return organEnabled() ? baseUrl : (fallbackGate?.url ?? null);
    },
    evaluateBatch,
    recordOutcome,
    telemetry,
    cacheSize: () => cache.size + (typeof fallbackGate?.cacheSize === "function" ? fallbackGate.cacheSize() : 0)
  };
}
