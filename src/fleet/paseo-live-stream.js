// Direct live timeline subscriber for any Paseo thread (paseo:<serverId>.<agentId>),
// independent of CodingStore provenance bindings. Streams state, thinking,
// tool_step, delta, and message frames until the caller aborts `signal`.

import { withPaseo, hostApi } from "./sources/paseo.js";
import { summarizePaseoToolStep } from "../coding/paseo-stream.js";
import { paseoTimelineEventIdToken } from "../coding/importers/paseo.js";
import { redactCodingText } from "../coding/redact.js";

const THINKING_ITEM_TYPES = new Set(["thinking", "reasoning", "thought", "reasoning_delta"]);

export function parsePaseoThreadKey(threadKey) {
  const raw = String(threadKey ?? "").trim();
  if (!raw.startsWith("paseo:")) return null;
  const rest = raw.slice("paseo:".length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot >= rest.length - 1) return null;
  const serverId = rest.slice(0, dot).trim();
  const agentId = rest.slice(dot + 1).trim();
  if (!serverId || !agentId) return null;
  return { serverId, agentId };
}

export function translatePaseoLiveTimelineEvent(payload) {
  if (!payload || typeof payload !== "object") return [];
  const ev = payload.event;
  if (!ev || typeof ev !== "object") return [];
  const ts = payload.timestamp ?? ev.timestamp ?? new Date().toISOString();
  const out = [];

  if (ev.type === "turn_started") {
    out.push({ event: "state", data: { status: "running", activeTurn: ev.turnId ?? null, ts } });
    return out;
  }
  if (ev.type === "turn_completed") {
    out.push({ event: "state", data: { status: "idle", activeTurn: null, ts } });
    return out;
  }
  if (ev.type === "turn_failed") {
    out.push({ event: "state", data: { status: "error", activeTurn: null, ts } });
    return out;
  }
  if (ev.type === "turn_canceled") {
    out.push({ event: "state", data: { status: "idle", activeTurn: null, ts } });
    return out;
  }
  if (ev.type === "permission_requested") {
    out.push({ event: "state", data: { status: "waiting", activeTurn: ev.turnId ?? null, ts } });
    return out;
  }
  if (ev.type === "permission_resolved") {
    out.push({ event: "state", data: { status: "running", activeTurn: ev.turnId ?? null, ts } });
    return out;
  }

  if (ev.type === "timeline" && ev.item && typeof ev.item === "object") {
    const item = ev.item;
    const itemType = String(item.type ?? "").toLowerCase();
    const idToken = paseoTimelineEventIdToken(payload, item) ?? paseoTimelineEventIdToken(ev, item);

    if (itemType === "user_message" && typeof item.text === "string") {
      out.push({
        event: "message",
        data: {
          message: {
            id: idToken ? `paseo:${idToken}` : `paseo:u:${Date.now()}`,
            role: "user",
            text: redactCodingText(item.text).text,
            at: ts
          }
        }
      });
      return out;
    }
    if (itemType === "assistant_message" && typeof item.text === "string") {
      out.push({
        event: "message",
        data: {
          message: {
            id: idToken ? `paseo:${idToken}` : `paseo:a:${Date.now()}`,
            role: "assistant",
            text: redactCodingText(item.text).text,
            at: ts
          }
        }
      });
      return out;
    }
    if (itemType === "assistant_delta" || itemType === "delta") {
      const text = typeof item.text === "string" ? item.text : (typeof item.delta === "string" ? item.delta : "");
      if (text) out.push({ event: "delta", data: { text: redactCodingText(text).text, ts } });
      return out;
    }
    if (THINKING_ITEM_TYPES.has(itemType)) {
      const text = typeof item.text === "string"
        ? item.text
        : (typeof item.delta === "string" ? item.delta : (typeof item.thought === "string" ? item.thought : ""));
      if (text.trim()) out.push({ event: "thinking", data: { text: redactCodingText(text).text.slice(0, 600), ts } });
      return out;
    }
    const toolStep = summarizePaseoToolStep(item);
    if (toolStep) {
      out.push({ event: "tool_step", data: { ...toolStep, ts } });
      return out;
    }
    return out;
  }

  if ((ev.type === "delta" || ev.type === "assistant_delta") && typeof (ev.text ?? ev.delta) === "string") {
    const text = ev.text ?? ev.delta;
    if (text) out.push({ event: "delta", data: { text: redactCodingText(text).text, ts } });
    return out;
  }
  if (THINKING_ITEM_TYPES.has(String(ev.type ?? "").toLowerCase())) {
    const text = typeof ev.text === "string" ? ev.text : (typeof ev.delta === "string" ? ev.delta : "");
    if (text.trim()) out.push({ event: "thinking", data: { text: redactCodingText(text).text.slice(0, 600), ts } });
    return out;
  }
  if (ev.type === "assistant_message" && typeof ev.text === "string") {
    const idToken = paseoTimelineEventIdToken(payload, ev);
    out.push({
      event: "message",
      data: {
        message: {
          id: idToken ? `paseo:${idToken}` : `paseo:a:${Date.now()}`,
          role: "assistant",
          text: redactCodingText(ev.text).text,
          at: ts
        }
      }
    });
    return out;
  }
  const topTool = summarizePaseoToolStep(ev);
  if (topTool) {
    out.push({ event: "tool_step", data: { ...topTool, ts } });
  }
  return out;
}

export async function subscribePaseoThreadLive({
  config,
  serverId,
  agentId,
  signal,
  onEvent,
  factory = null
} = {}) {
  if (!config?.paseo?.enabled || !serverId || !agentId || typeof onEvent !== "function") {
    return { connected: false };
  }
  if (signal?.aborted) return { connected: false };

  // Long-lived stream subscription: clone config with generous timeout only if unset,
  // and keep the Paseo client open until `signal` aborts.
  const streamConfig = {
    ...config,
    paseo: {
      ...config.paseo,
      timeoutMs: Math.max(Number(config.paseo.timeoutMs) || 30_000, 15 * 60_000)
    }
  };

  let releaseSub = null;
  let releaseAgents = null;
  try {
    await withPaseo(streamConfig, async (client, paseoSignal) => {
      if (signal?.aborted) return;
      const api = await hostApi(client, serverId);
      const ref = api?.agents?.ref?.(agentId);
      if (typeof ref?.timeline?.subscribe !== "function") {
        throw new Error("Paseo timeline subscribe unavailable");
      }

      let lastStatus = null;
      const emitStatus = (raw) => {
        const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
        if (!clean || clean === lastStatus) return;
        lastStatus = clean;
        const status = clean === "initializing" ? "running"
          : (clean === "waiting_permission" || clean === "needs_attention") ? "waiting"
            : clean;
        onEvent("state", { status, activeTurn: null, ts: new Date().toISOString() });
      };

      const sub = ref.timeline.subscribe((payload) => {
        if (signal?.aborted || paseoSignal?.aborted) return;
        const frames = translatePaseoLiveTimelineEvent(payload);
        for (const frame of frames) {
          if (frame.event === "state" && frame.data?.status) {
            lastStatus = frame.data.status;
          }
          onEvent(frame.event, frame.data);
        }
      });
      releaseSub = async () => {
        try {
          if (typeof sub?.release === "function") await sub.release();
          else if (typeof sub === "function") sub();
        } catch { /* ignore */ }
      };

      if (typeof api.agents?.subscribe === "function") {
        releaseAgents = api.agents.subscribe((update) => {
          if (signal?.aborted || paseoSignal?.aborted) return;
          if (update?.kind === "upsert" && update.agent?.id === agentId) {
            emitStatus(update.agent.status);
          }
        });
      }

      if (sub?.ready && typeof sub.ready.then === "function") {
        await sub.ready;
      }
      if (typeof ref.current === "function") {
        const current = ref.current();
        if (current?.status) emitStatus(current.status);
      }

      await new Promise((resolve) => {
        if (signal?.aborted || paseoSignal?.aborted) return resolve();
        const done = () => resolve();
        signal?.addEventListener("abort", done, { once: true });
        paseoSignal?.addEventListener("abort", done, { once: true });
      });
    }, factory);
    return { connected: true };
  } finally {
    try { await releaseSub?.(); } catch { /* ignore */ }
    try { if (typeof releaseAgents === "function") releaseAgents(); } catch { /* ignore */ }
  }
}

const DEFAULT_BUFFER_SIZE = 100;
const DEFAULT_IDLE_TTL_MS = 60_000;
const MAX_WAIT_MS = 20_000;

export class PaseoLiveHub {
  constructor({
    bufferSize = DEFAULT_BUFFER_SIZE,
    idleTtlMs = DEFAULT_IDLE_TTL_MS,
    subscribeFn = subscribePaseoThreadLive
  } = {}) {
    this.bufferSize = Math.max(10, Number(bufferSize) || DEFAULT_BUFFER_SIZE);
    this.idleTtlMs = Math.max(1_000, Number(idleTtlMs) || DEFAULT_IDLE_TTL_MS);
    this.subscribeFn = subscribeFn;
    this.threads = new Map();
  }

  _ensureEntry(threadKey, { config = null, factory = null } = {}) {
    let entry = this.threads.get(threadKey);
    if (entry) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      return entry;
    }
    const parsed = parsePaseoThreadKey(threadKey);
    if (!parsed) return null;
    const ac = new AbortController();
    entry = {
      threadKey,
      serverId: parsed.serverId,
      agentId: parsed.agentId,
      ac,
      seq: 0,
      buffer: [],
      listeners: new Set(),
      waiters: new Set(),
      idleTimer: null,
      closed: false
    };
    this.threads.set(threadKey, entry);

    const push = (event, data) => {
      if (entry.closed) return;
      entry.seq += 1;
      const frame = { seq: entry.seq, event, data };
      entry.buffer.push(frame);
      if (entry.buffer.length > this.bufferSize) {
        entry.buffer.splice(0, entry.buffer.length - this.bufferSize);
      }
      for (const listener of entry.listeners) {
        try { listener(event, data, frame.seq); } catch { /* ignore */ }
      }
      for (const waiter of [...entry.waiters]) {
        waiter.notify();
      }
    };

    Promise.resolve()
      .then(() => this.subscribeFn({
        config,
        serverId: parsed.serverId,
        agentId: parsed.agentId,
        signal: ac.signal,
        onEvent: push,
        factory
      }))
      .catch(() => {})
      .finally(() => {
        if (this.threads.get(threadKey) === entry && !entry.closed) {
          this._dropEntry(threadKey, entry);
        }
      });

    return entry;
  }

  _scheduleIdleCleanup(threadKey, entry) {
    if (entry.closed || entry.listeners.size > 0 || entry.waiters.size > 0) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.listeners.size === 0 && entry.waiters.size === 0) {
        this._dropEntry(threadKey, entry);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  _dropEntry(threadKey, entry) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.threads.get(threadKey) === entry) {
      this.threads.delete(threadKey);
    }
    for (const waiter of [...entry.waiters]) {
      waiter.finish();
    }
    entry.waiters.clear();
    entry.listeners.clear();
    try { entry.ac.abort(); } catch { /* ignore */ }
  }

  subscribe(threadKey, opts = {}, onEvent) {
    const entry = this._ensureEntry(threadKey, opts);
    if (!entry || typeof onEvent !== "function") {
      return { unsubscribe: () => {} };
    }
    entry.listeners.add(onEvent);
    let active = true;
    return {
      unsubscribe: () => {
        if (!active) return;
        active = false;
        entry.listeners.delete(onEvent);
        this._scheduleIdleCleanup(threadKey, entry);
      }
    };
  }

  async pollEvents(threadKey, { config = null, factory = null, after = 0, waitMs = 12_000, coalesceMs = 40 } = {}) {
    const cleanAfter = Number.isFinite(Number(after)) ? Math.max(0, Math.floor(Number(after))) : 0;
    const entry = this._ensureEntry(threadKey, { config, factory });
    if (!entry) {
      return { ok: true, threadKey, cursor: cleanAfter, events: [], unsupported: true };
    }
    const readNew = () => {
      const events = entry.buffer.filter((f) => f.seq > cleanAfter);
      const cursor = events.length > 0 ? events[events.length - 1].seq : Math.max(cleanAfter, entry.seq);
      return { ok: true, threadKey, cursor, events };
    };
    const immediate = readNew();
    if (immediate.events.length > 0 || waitMs <= 0) {
      this._scheduleIdleCleanup(threadKey, entry);
      return immediate;
    }
    const boundedWait = Math.min(MAX_WAIT_MS, Math.max(0, Number(waitMs) || 0));
    const boundedCoalesce = Math.min(250, Math.max(0, Number(coalesceMs) || 40));

    await new Promise((resolve) => {
      let settled = false;
      let coalesceTimer = null;
      const maxTimer = setTimeout(() => finish(), boundedWait);
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(maxTimer);
        if (coalesceTimer) clearTimeout(coalesceTimer);
        entry.waiters.delete(waiter);
        resolve();
      };
      const notify = () => {
        if (settled || coalesceTimer) return;
        if (boundedCoalesce <= 0) return finish();
        coalesceTimer = setTimeout(() => finish(), boundedCoalesce);
      };
      const waiter = { notify, finish };
      entry.waiters.add(waiter);
    });

    const out = readNew();
    this._scheduleIdleCleanup(threadKey, entry);
    return out;
  }

  close() {
    for (const [key, entry] of [...this.threads.entries()]) {
      this._dropEntry(key, entry);
    }
  }
}

export const defaultPaseoLiveHub = new PaseoLiveHub();
