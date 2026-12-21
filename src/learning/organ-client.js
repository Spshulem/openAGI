import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BREAKER_COOLDOWN_MS, BREAKER_FAILURES, HEALTH_TTL_MS, ModelClient } from "./model-client.js";

// Thin HTTP client for the optional Executive Organ v3.1 API
// (`POST /v1/streams`, `/v1/observe`, `/v1/decide`, `/v1/outcome`, `/v1/forget`, `GET /v1/state`).
//
// Drop-in compatible with ModelClient's scoring interface while adding real
// closed-loop online outcome updates (`onOutcomeGraded`, `decideDraft`, `recordOutcome`)
// and live latency/accuracy telemetry (`GET /learning/organ`).
//
// Completely inert when OPENAGI_ORGAN_API_URL is unset: sends no requests,
// reads no files, starts no timers, and every method returns null / false.
// Every failure fails open (returns null, never throws into a caller).

export const DEFAULT_ORGAN_TIMEOUT_MS = 800;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,512}$/;
const MAX_TRACKED_DECISIONS = 1000;
const MAX_GRADED_DEDUPE = 2000;
const MAX_LATENCY_SAMPLES = 256;

export const ORGAN_STREAMS = Object.freeze({
  suggestions: Object.freeze({
    stream_id: "openagi_suggestions",
    mode: "classify",
    classes: ["reject", "accept"],
    head: "t2",
    positiveClass: "accept"
  }),
  turns: Object.freeze({
    stream_id: "openagi_turns",
    mode: "classify",
    classes: ["continue", "stop_or_nudge"],
    head: "turn",
    positiveClass: "stop_or_nudge"
  }),
  signals: Object.freeze({
    stream_id: "openagi_signals",
    mode: "classify",
    classes: ["low_value", "high_value"],
    head: "value",
    positiveClass: "high_value"
  }),
  memory: Object.freeze({
    stream_id: "openagi_memory",
    mode: "classify",
    classes: ["evict", "keep"],
    head: "keep",
    positiveClass: "keep"
  }),
  drafts: Object.freeze({
    stream_id: "openagi_drafts",
    mode: "classify",
    classes: ["discard", "approve"],
    head: "draft",
    positiveClass: "approve"
  })
});

export function validateOrganBaseUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") {
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  }
  if (parsed.protocol === "http:" && (isLoopbackHost(parsed.hostname) || isTailscaleHost(parsed.hostname))) {
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  }
  return null;
}

function isLoopbackHost(hostname) {
  const clean = String(hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "localhost" || clean === "::1" || /^127(\.\d{1,3}){3}$/.test(clean);
}

function isTailscaleHost(hostname) {
  const clean = String(hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  if (clean.endsWith(".ts.net")) return true;
  const parts = clean.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n, i) => !Number.isInteger(n) || String(n) !== parts[i] || n < 0 || n > 255)) return false;
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

function resolveKeyFilePath(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  let file = value.trim();
  if (file === "~" || file.startsWith("~/")) file = path.join(os.homedir(), file.slice(1));
  return path.isAbsolute(file) ? file : null;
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

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isProb(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

export class OrganClient {
  constructor({
    url = process.env.OPENAGI_ORGAN_API_URL,
    apiKey = process.env.OPENAGI_ORGAN_API_KEY,
    apiKeyFile = process.env.OPENAGI_ORGAN_API_KEY_FILE,
    timeoutMs = Number.parseInt(process.env.OPENAGI_ORGAN_TIMEOUT_MS ?? "", 10) || DEFAULT_ORGAN_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    now = Date.now
  } = {}) {
    this.baseUrl = validateOrganBaseUrl(url);
    this._inlineKey = typeof apiKey === "string" && TOKEN_PATTERN.test(apiKey.trim()) ? apiKey.trim() : null;
    this.apiKeyFile = this.baseUrl ? resolveKeyFilePath(apiKeyFile) : null;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_ORGAN_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
    this.now = typeof now === "function" ? now : Date.now;

    this._token = undefined;
    this._failures = 0;
    this._openUntil = 0;
    this._probing = false;
    this._health = null;
    this._healthInFlight = null;
    this._streamsReady = new Set();
    this._streamInFlight = new Map();
    this._decisionByEntity = new Map(); // `${streamId}:${entityId}` -> decision_id
    this._gradedOutcomes = new Map();   // outcomeId -> lastLabel

    this._metrics = {
      nCalls: 0,
      nDecisions: 0,
      nOutcomes: 0,
      nErrors: 0,
      lastCallAt: null,
      lastError: null,
      latenciesMs: []
    };
  }

  enabled() {
    if (!this.baseUrl || typeof this.fetchImpl !== "function") return false;
    return this._readToken() !== null;
  }

  _readToken() {
    if (this._token !== undefined) return this._token;
    if (this._inlineKey) {
      this._token = this._inlineKey;
      return this._token;
    }
    this._token = null;
    if (!this.apiKeyFile) return null;
    try {
      const raw = fs.readFileSync(this.apiKeyFile, "utf8").trim();
      if (TOKEN_PATTERN.test(raw)) this._token = raw;
    } catch {
      // Missing or unreadable key file keeps the client disabled.
    }
    return this._token;
  }

  _admit() {
    if (this._failures < BREAKER_FAILURES) return true;
    if (this.now() < this._openUntil || this._probing) return false;
    this._probing = true;
    return true;
  }

  _recordLatency(ms) {
    this._metrics.latenciesMs.push(ms);
    if (this._metrics.latenciesMs.length > MAX_LATENCY_SAMPLES) {
      this._metrics.latenciesMs.shift();
    }
  }

  async _request(method, endpoint, body, { auth = true } = {}) {
    if (!this.enabled() || !this._admit()) return null;
    const probe = this._probing === true;
    const t0 = this.now();
    this._metrics.nCalls += 1;
    this._metrics.lastCallAt = new Date(t0).toISOString();
    try {
      const signal = AbortSignal.timeout(this.timeoutMs);
      const headers = { accept: "application/json" };
      if (auth) headers.authorization = `Bearer ${this._token}`;
      const init = { method, headers, signal, redirect: "error" };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await this.fetchImpl(`${this.baseUrl}${endpoint}`, init);
      if (!res || res.status < 200 || res.status >= 300) {
        try { await res?.body?.cancel?.(); } catch { /* ignore */ }
        throw new Error(`HTTP ${res?.status ?? "error"}`);
      }
      const json = await res.json();
      if (!isPlainObject(json)) throw new Error("non-object JSON");
      this._failures = 0;
      this._openUntil = 0;
      this._metrics.lastError = null;
      this._recordLatency(Math.max(0, this.now() - t0));
      return json;
    } catch (err) {
      this._failures += 1;
      this._metrics.nErrors += 1;
      this._metrics.lastError = String(err?.message ?? "request failed").slice(0, 120);
      if (this._failures >= BREAKER_FAILURES) this._openUntil = this.now() + BREAKER_COOLDOWN_MS;
      return null;
    } finally {
      if (probe) this._probing = false;
    }
  }

  async _ensureStream(spec) {
    if (!this.enabled()) return false;
    if (this._streamsReady.has(spec.stream_id)) return true;
    const inflight = this._streamInFlight.get(spec.stream_id);
    if (inflight) return inflight;
    const p = this._request("POST", "/v1/streams", {
      stream_id: spec.stream_id,
      mode: spec.mode,
      classes: spec.classes
    }).then((res) => {
      if (res?.ok) {
        this._streamsReady.add(spec.stream_id);
        return true;
      }
      return false;
    }).finally(() => {
      this._streamInFlight.delete(spec.stream_id);
    });
    this._streamInFlight.set(spec.stream_id, p);
    return p;
  }

  async _decide(spec, { entityId, text, features }) {
    if (!(await this._ensureStream(spec))) return null;
    const cleanEntity = String(entityId || "global").slice(0, 120);
    const payload = {
      stream_id: spec.stream_id,
      entity_id: cleanEntity,
      t_ms: this.now(),
      ...(typeof text === "string" && text.trim() ? { text: text.trim().slice(0, 1800) } : {}),
      ...(isPlainObject(features) ? { features } : {})
    };
    const res = await this._request("POST", "/v1/decide", payload);
    if (!res?.ok || !isPlainObject(res.probs)) return null;
    this._metrics.nDecisions += 1;
    if (typeof res.decision_id === "string" && res.decision_id) {
      boundedSet(this._decisionByEntity, `${spec.stream_id}:${cleanEntity}`, res.decision_id, MAX_TRACKED_DECISIONS);
    }
    return res;
  }

  async recordOutcome({ streamId, decisionId = null, entityId = null, outcome, positiveOutcome = null, text = null, features = null } = {}) {
    if (!this.enabled() || !streamId || outcome === undefined || outcome === null) return null;
    const spec = Object.values(ORGAN_STREAMS).find((s) => s.stream_id === streamId);
    if (spec && !(await this._ensureStream(spec))) return null;
    const lookupKey = entityId ? `${streamId}:${String(entityId).slice(0, 120)}` : null;
    const resolvedDecisionId = decisionId || (lookupKey ? this._decisionByEntity.get(lookupKey) ?? null : null);
    const payload = {
      stream_id: streamId,
      outcome,
      t_ms: this.now(),
      ...(resolvedDecisionId ? { decision_id: resolvedDecisionId } : {}),
      ...(entityId ? { entity_id: String(entityId).slice(0, 120) } : {}),
      ...(typeof positiveOutcome === "number" && Number.isFinite(positiveOutcome) ? { positive_outcome: positiveOutcome } : {}),
      ...(typeof text === "string" && text.trim() ? { text: text.trim().slice(0, 1800) } : {}),
      ...(isPlainObject(features) ? { features } : {})
    };
    const res = await this._request("POST", "/v1/outcome", payload);
    if (res?.ok) {
      this._metrics.nOutcomes += 1;
      if (lookupKey) this._decisionByEntity.delete(lookupKey);
    }
    return res;
  }

  // ── ModelClient-compatible interface ───────────────────────────────────

  async health() {
    if (!this.enabled()) return null;
    if (this._health && this.now() - this._health.at < HEALTH_TTL_MS) return this._health.value;
    if (!this._healthInFlight) {
      this._healthInFlight = Promise.all([
        this._request("GET", "/healthz", undefined, { auth: false }),
        this._request("GET", "/v1/state")
      ]).then(([hz, st]) => {
        if (!hz?.ok) {
          this._health = null;
          return null;
        }
        const streams = isPlainObject(st?.streams) ? st.streams : {};
        const heads = {};
        for (const spec of Object.values(ORGAN_STREAMS)) {
          const s = streams[spec.stream_id];
          heads[spec.head] = {
            labels: Number.isFinite(s?.n_outcomes) ? s.n_outcomes : 0,
            auroc: null,
            usable: s?.warm === true
          };
        }
        const value = {
          ok: true,
          version: typeof hz.version === "string" ? hz.version : "organ-v3.1",
          trainedThrough: null,
          heads,
          thresholds: { suggestion: 0.5, value: 0.5, keep: 0.5 }
        };
        this._health = { value, at: this.now() };
        return value;
      }).catch(() => {
        this._health = null;
        return null;
      }).finally(() => {
        this._healthInFlight = null;
      });
    }
    return this._healthInFlight;
  }

  usable(head) {
    if (!this.enabled()) return false;
    const cached = this._health;
    if (!cached || this.now() - cached.at >= HEALTH_TTL_MS) this.health().catch(() => {});
    const health = cached?.value;
    if (!health || health.ok !== true || !Object.hasOwn(health.heads, String(head))) return false;
    return health.heads[String(head)].usable === true;
  }

  async scoreSuggestion(payload) {
    if (!isPlainObject(payload)) return null;
    const title = typeof payload.title === "string" ? payload.title : "";
    const rationale = typeof payload.rationale === "string" ? payload.rationale : "";
    const category = typeof payload.category === "string" ? payload.category : "";
    const text = [title, rationale].filter(Boolean).join(" — ");
    const res = await this._decide(ORGAN_STREAMS.suggestions, {
      entityId: payload.id || `suggestion:${category || "general"}`,
      text,
      features: { category: category || "unknown", bucket: payload.bucket || "", source: payload.source || "" }
    });
    const pAccept = res?.probs?.accept;
    if (!isProb(pAccept)) return null;
    return {
      pAccept,
      version: res.version ?? "organ-v3.1",
      decisionId: res.decision_id ?? null,
      sigma: Number.isFinite(res.sigma) ? res.sigma : null,
      route: res.route ?? null
    };
  }

  async scoreTurn(payload) {
    if (!isPlainObject(payload)) return null;
    const agentText = typeof payload.agent_text === "string" ? payload.agent_text : "";
    const ownerText = typeof payload.prev_owner_text === "string" ? payload.prev_owner_text : "";
    const provider = typeof payload.provider === "string" ? payload.provider : "";
    const text = `Owner: ${ownerText.slice(0, 600)}\nAgent: ${agentText.slice(-1000)}`.trim();
    const res = await this._decide(ORGAN_STREAMS.turns, {
      entityId: payload.entity_id || payload.session_id || `turn:${provider || "default"}`,
      text,
      features: {
        provider: provider || "unknown",
        owner_len: ownerText.length,
        agent_len: agentText.length
      }
    });
    const pStop = res?.probs?.stop_or_nudge;
    if (!isProb(pStop)) return null;
    return {
      pStop,
      pNudge: pStop,
      version: res.version ?? "organ-v3.1",
      decisionId: res.decision_id ?? null,
      sigma: Number.isFinite(res.sigma) ? res.sigma : null,
      route: res.route ?? null
    };
  }

  async scoreSignal(payload) {
    if (!isPlainObject(payload)) return null;
    const text = typeof payload.text === "string" ? payload.text : "";
    const channel = typeof payload.channel === "string" ? payload.channel : "";
    const res = await this._decide(ORGAN_STREAMS.signals, {
      entityId: payload.entity_id || `channel:${channel || "general"}`,
      text,
      features: { channel: channel || "unknown", text_len: text.length }
    });
    const pHigh = res?.probs?.high_value;
    if (!isProb(pHigh)) return null;
    return {
      value: pHigh,
      version: res.version ?? "organ-v3.1",
      decisionId: res.decision_id ?? null,
      sigma: Number.isFinite(res.sigma) ? res.sigma : null,
      route: res.route ?? null
    };
  }

  async keepScores(items) {
    if (!Array.isArray(items) || items.length === 0) return null;
    const scores = {};
    let version = "organ-v3.1";
    for (const item of items.slice(0, 8)) {
      if (!isPlainObject(item) || (typeof item.id !== "string" && !Number.isFinite(item.id))) continue;
      const id = String(item.id);
      const res = await this._decide(ORGAN_STREAMS.memory, {
        entityId: `mem:${id}`,
        text: typeof item.text === "string" ? item.text : "",
        features: {
          tier: item.tier ?? "",
          kind: item.kind ?? "",
          source: item.source ?? "",
          novelty: Number.isFinite(item.novelty) ? item.novelty : 0,
          risk: Number.isFinite(item.risk) ? item.risk : 0,
          repetition: Number.isFinite(item.repetition) ? item.repetition : 0,
          specificity: Number.isFinite(item.specificity) ? item.specificity : 0,
          strength: Number.isFinite(item.strength) ? item.strength : 0
        }
      });
      if (isProb(res?.probs?.keep)) {
        scores[id] = res.probs.keep;
        if (typeof res.version === "string") version = res.version;
      }
    }
    return Object.keys(scores).length > 0 ? { scores, version } : null;
  }

  async decideDraft(draft) {
    if (!isPlainObject(draft) || !draft.id) return null;
    const title = typeof draft.title === "string" ? draft.title : "";
    const body = typeof draft.body === "string" ? draft.body.slice(0, 1000) : "";
    const res = await this._decide(ORGAN_STREAMS.drafts, {
      entityId: String(draft.id),
      text: [title, body].filter(Boolean).join("\n"),
      features: {
        channel: typeof draft.channel === "string" ? draft.channel : "",
        kind: typeof draft.kind === "string" ? draft.kind : "",
        body_len: body.length
      }
    });
    const pApprove = res?.probs?.approve;
    if (!isProb(pApprove)) return null;
    return {
      pApprove,
      version: res.version ?? "organ-v3.1",
      decisionId: res.decision_id ?? null,
      sigma: Number.isFinite(res.sigma) ? res.sigma : null,
      route: res.route ?? null
    };
  }

  // Cluster endpoints belong to the local offline topic clusterer; Organ v3.1
  // does not assign cluster IDs, so return null cleanly without tripping the breaker.
  async clusterOf() { return null; }
  async clusters() { return null; }

  // ── Closed-loop online learning from OpenAGI grounded outcomes ─────────

  onOutcomeGraded(outcome) {
    try {
      if (!this.enabled() || !isPlainObject(outcome) || !outcome.id) return;
      const mapped = mapOutcomeToOrganUpdate(outcome);
      if (mapped && this._gradedOutcomes.get(outcome.id) !== mapped.outcome) {
        boundedSet(this._gradedOutcomes, outcome.id, mapped.outcome, MAX_GRADED_DEDUPE);
        this.recordOutcome(mapped).catch(() => {});
      }
      const sigMapped = mapOutcomeToSignalUpdate(outcome);
      const sigKey = `sig:${outcome.id}`;
      if (sigMapped && this._gradedOutcomes.get(sigKey) !== sigMapped.outcome) {
        boundedSet(this._gradedOutcomes, sigKey, sigMapped.outcome, MAX_GRADED_DEDUPE);
        this.recordOutcome(sigMapped).catch(() => {});
      }
    } catch {
      // Closed-loop grading is best-effort and must never affect callers.
    }
  }

  onMemoryOutcome(event) {
    try {
      if (!this.enabled() || !isPlainObject(event)) return;
      const id = event.id !== undefined && event.id !== null ? String(event.id).trim() : "";
      const label = event.outcome === "keep" || event.outcome === "evict" ? event.outcome : null;
      if (!id || !label) return;
      const entityId = `mem:${id}`;
      const memKey = `mem:${id}`;
      if (this._gradedOutcomes.get(memKey) === label) return;
      boundedSet(this._gradedOutcomes, memKey, label, MAX_GRADED_DEDUPE);
      this.recordOutcome({
        streamId: ORGAN_STREAMS.memory.stream_id,
        entityId,
        outcome: label,
        positiveOutcome: label === "keep" ? 1.0 : 0.0
      }).catch(() => {});
    } catch {
      // Memory outcome feedback is best-effort and never blocks recall or eviction.
    }
  }

  async telemetry() {
    const enabled = this.enabled();
    let host = null;
    if (this.baseUrl) {
      try { host = new URL(this.baseUrl).host; } catch { host = null; }
    }
    const local = {
      enabled,
      backend: "organ-v3.1",
      host,
      timeoutMs: this.timeoutMs,
      circuitOpen: this._failures >= BREAKER_FAILURES && this.now() < this._openUntil,
      nCalls: this._metrics.nCalls,
      nDecisions: this._metrics.nDecisions,
      nOutcomes: this._metrics.nOutcomes,
      nErrors: this._metrics.nErrors,
      p50Ms: percentile(this._metrics.latenciesMs, 0.5),
      p95Ms: percentile(this._metrics.latenciesMs, 0.95),
      lastCallAt: this._metrics.lastCallAt,
      lastError: this._metrics.lastError
    };
    if (!enabled) return { ok: true, ...local, remote: null };
    const [hz, st] = await Promise.all([
      this._request("GET", "/healthz", undefined, { auth: false }),
      this._request("GET", "/v1/state")
    ]);
    return {
      ok: Boolean(hz?.ok),
      ...local,
      remote: hz?.ok ? {
        version: hz.version ?? null,
        textEncoder: hz.text_encoder ?? null,
        uptimeS: hz.uptime_s ?? null,
        nStreams: st?.n_streams ?? 0,
        streams: st?.streams ?? {}
      } : null
    };
  }
}

function mapOutcomeToOrganUpdate(outcome) {
  const kind = outcome.kind;
  const fate = outcome.groundedFate;
  const meta = isPlainObject(outcome.metadata) ? outcome.metadata : {};
  const score = typeof outcome.groundedScore === "number" ? outcome.groundedScore
    : (typeof outcome.qualityScore === "number" ? outcome.qualityScore : null);

  if (kind === "work-suggestion") {
    let label = null;
    if (fate === "accepted" || fate === "accepted-done") label = "accept";
    else if (fate === "rejected" || fate === "dismissed" || fate === "silence-delivered") label = "reject";
    if (!label) return null;
    return {
      streamId: ORGAN_STREAMS.suggestions.stream_id,
      decisionId: meta?.learned?.decisionId ?? null,
      entityId: outcome.refId ?? outcome.id,
      outcome: label,
      positiveOutcome: label === "accept" ? 1.0 : 0.0
    };
  }

  if (kind === "work-draft") {
    let label = null;
    if (fate === "approved" || fate === "sent" || (fate === "approved-edited" && (score === null || score >= 0.6))) label = "approve";
    else if (fate === "discarded" || fate === "ignored-delivered" || (fate === "approved-edited" && score !== null && score < 0.6)) label = "discard";
    if (!label) return null;
    return {
      streamId: ORGAN_STREAMS.drafts.stream_id,
      decisionId: meta?.learned?.decisionId ?? null,
      entityId: outcome.refId ?? outcome.id,
      outcome: label,
      positiveOutcome: label === "approve" ? 1.0 : 0.0
    };
  }

  if (kind === "work-task" || kind === "agent-reply") {
    let label = null;
    if (fate === "rated-up" || fate === "held") label = "continue";
    else if (fate === "rated-down" || fate === "reopened") label = "stop_or_nudge";
    else if (outcome.resolved && typeof score === "number") {
      if (score >= 0.7) label = "continue";
      else if (score <= 0.35) label = "stop_or_nudge";
    }
    if (!label) return null;
    return {
      streamId: ORGAN_STREAMS.turns.stream_id,
      decisionId: meta?.learnedTurn?.decisionId ?? null,
      entityId: outcome.refId ?? outcome.id,
      outcome: label,
      positiveOutcome: label === "continue" ? 1.0 : 0.0
    };
  }

  return null;
}

function mapOutcomeToSignalUpdate(outcome) {
  const meta = isPlainObject(outcome.metadata) ? outcome.metadata : {};
  const decisionId = typeof meta.learnedSignalDecisionId === "string" && meta.learnedSignalDecisionId.trim()
    ? meta.learnedSignalDecisionId.trim()
    : null;
  if (!decisionId && !meta.learnedMode) return null;
  const fate = outcome.groundedFate;
  const score = typeof outcome.groundedScore === "number" ? outcome.groundedScore
    : (typeof outcome.qualityScore === "number" ? outcome.qualityScore : null);
  let label = null;
  if (["accepted", "accepted-done", "approved", "sent", "rated-up", "held"].includes(fate)) {
    label = "high_value";
  } else if (["rejected", "dismissed", "discarded", "rated-down", "reopened", "silence-delivered", "ignored-delivered"].includes(fate)) {
    label = "low_value";
  } else if (outcome.resolved && typeof score === "number") {
    if (score >= 0.65) label = "high_value";
    else if (score <= 0.35) label = "low_value";
  }
  if (!label) return null;
  const channel = typeof outcome.channel === "string" && outcome.channel.trim() ? outcome.channel.trim() : "general";
  return {
    streamId: ORGAN_STREAMS.signals.stream_id,
    decisionId,
    entityId: `channel:${channel}`,
    outcome: label,
    positiveOutcome: label === "high_value" ? 1.0 : 0.0
  };
}

/**
 * Factory used by AbiRuntime: selects OrganClient when OPENAGI_ORGAN_API_URL
 * is configured and enabled, otherwise preserves the default ModelClient.
 */
export function createLearnedModelClient(options = {}) {
  const organ = new OrganClient(options);
  if (organ.enabled()) return organ;
  return new ModelClient(options);
}
