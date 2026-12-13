// Durable per-chat hub queue & queue receipts for canonical coding chats.
// Mirrors OpenAGI's ConversationQueue semantics (idempotent requestId + SHA-256
// digest, 90s edit hold lease, revision-checked edit/remove/send-now, restart
// survival with honest interrupted_by_restart markers).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, readJsonFile, safeFilename, writeJsonAtomic } from "../file-utils.js";
import { LeaseConflictError } from "./leases.js";
import { redactCodingText } from "./redact.js";
import { WriteRouteRefusedError } from "./write-router.js";

export const CODING_QUEUE_LIMIT = 50;
export const CODING_QUEUE_TERMINAL_LIMIT = 20;
export const CODING_QUEUE_TOMBSTONE_LIMIT = 200;
export const CODING_TERMINAL_PREVIEW_CHARS = 240;
export const CODING_EDIT_HOLD_MS = 90_000;
export const CODING_HOST_RETRY_MS = 5_000;

const WAITING_STATUSES = new Set(["queued", "editing", "waiting_for_host"]);

const TERMINAL_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed_recoverable",
  "interrupted",
  "interrupted_by_restart"
]);

function pinWaitingTarget(items, target) {
  if (!target) return;
  for (const item of items) {
    if (WAITING_STATUSES.has(item.status)) item.deferredTarget ??= target;
  }
}

function compactTerminalPreview(rawText) {
  const safe = redactCodingText(String(rawText ?? "")).text;
  if (safe.length <= CODING_TERMINAL_PREVIEW_CHARS) return safe;
  return `${safe.slice(0, CODING_TERMINAL_PREVIEW_CHARS - 1)}…`;
}

export class CodingQueueError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = "CodingQueueError";
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

function digestFor(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex");
}

export class CodingChatQueue {
  constructor({
    dir,
    writeRouter,
    now = () => Date.now(),
    holdMs = CODING_EDIT_HOLD_MS,
    hostRetryMs = CODING_HOST_RETRY_MS,
    authorizeSender = null,
    captureControl = null,
    beforeDispatch = null,
    onChange = () => {}
  } = {}) {
    if (!dir) throw new Error("CodingChatQueue requires a persistent dir.");
    if (!writeRouter) throw new Error("CodingChatQueue requires a writeRouter.");
    this.dir = dir;
    ensureDir(dir);
    this.writeRouter = writeRouter;
    this.now = now;
    this.holdMs = holdMs;
    this.hostRetryMs = Math.max(25, Number(hostRetryMs) || CODING_HOST_RETRY_MS);
    this.authorizeSender = typeof authorizeSender === "function" ? authorizeSender : null;
    this.captureControl = captureControl;
    this.checkedControls = new WeakMap();
    this.controlWrites = new Map();
    this.lastControl = new Map();
    this.beforeDispatch = beforeDispatch;
    this.onChange = onChange;
    this.queues = new Map();
    this.tombstones = new Map();
    this.draining = new Map();
    this.activeControllers = new Map();
    this.interrupting = new Map();
    this.interruptFailed = new Map();
    this.holdTimers = new Map();
    this.leaseRetryTimers = new Map();
    this.hostRetryTimers = new Map();
    this.closed = false;
    this._loadAll();
  }

  _clearHostRetryTimer(chatId) {
    const existing = this.hostRetryTimers.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.hostRetryTimers.delete(chatId);
    }
  }

  _scheduleHostRetry(chatId, delayMs = this.hostRetryMs) {
    this._clearHostRetryTimer(chatId);
    const timer = setTimeout(() => {
      this.hostRetryTimers.delete(chatId);
      const items = this._items(chatId);
      if (!items.some((i) => i.status === "waiting_for_host")) return;
      if (typeof this.writeRouter?.isHostOnline === "function") {
        const chat = this.writeRouter.store?.getChat?.(chatId);
        const hostNodeId = chat?.executionBinding?.hostNodeId ?? chat?.hostNodeId ?? "local";
        if (!this.writeRouter.isHostOnline(hostNodeId)) {
          this._scheduleHostRetry(chatId, delayMs);
          return;
        }
      }
      this.drain(chatId).catch(() => {});
    }, Math.max(25, Number(delayMs) || this.hostRetryMs));
    timer.unref?.();
    this.hostRetryTimers.set(chatId, timer);
  }

  notifyHostOnline(hostNodeId) {
    const cleanHost = String(hostNodeId ?? "").trim();
    if (!cleanHost) return [];
    const triggered = [];
    for (const [chatId, items] of this.queues.entries()) {
      if (!items.some((i) => i.status === "waiting_for_host")) continue;
      const chat = this.writeRouter.store?.getChat?.(chatId);
      const chatHost = chat?.executionBinding?.hostNodeId ?? chat?.hostNodeId ?? "local";
      if (chatHost === cleanHost) {
        this._clearHostRetryTimer(chatId);
        this.drain(chatId).catch(() => {});
        triggered.push(chatId);
      }
    }
    return triggered;
  }

  _clearLeaseRetryTimer(chatId) {
    const existing = this.leaseRetryTimers.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.leaseRetryTimers.delete(chatId);
    }
  }

  _scheduleLeaseRetry(chatId, delayMs = 200) {
    this._clearLeaseRetryTimer(chatId);
    const timer = setTimeout(() => {
      this.leaseRetryTimers.delete(chatId);
      this.drain(chatId).catch(() => {});
    }, Math.max(25, Number(delayMs) || 200));
    timer.unref?.();
    this.leaseRetryTimers.set(chatId, timer);
  }

  _clearHoldTimer(chatId) {
    const existing = this.holdTimers.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.holdTimers.delete(chatId);
    }
  }

  _scheduleHoldWakeup(chatId, heldUntilIso) {
    let earliestMs = Date.parse(heldUntilIso ?? "");
    if (!Number.isFinite(earliestMs)) earliestMs = Infinity;
    for (const it of this._items(chatId)) {
      if (it.status === "editing" && it.heldUntil) {
        const ms = Date.parse(it.heldUntil);
        if (Number.isFinite(ms) && ms < earliestMs) earliestMs = ms;
      }
    }
    if (!Number.isFinite(earliestMs)) return;
    this._clearHoldTimer(chatId);
    const delayMs = Math.max(10, earliestMs - this.now() + 5);
    const timer = setTimeout(() => {
      this.holdTimers.delete(chatId);
      this.drain(chatId).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.holdTimers.set(chatId, timer);
  }

  close() {
    this.closed = true;
    for (const timer of this.holdTimers.values()) clearTimeout(timer);
    this.holdTimers.clear();
    for (const timer of this.leaseRetryTimers.values()) clearTimeout(timer);
    this.leaseRetryTimers.clear();
    for (const timer of this.hostRetryTimers.values()) clearTimeout(timer);
    this.hostRetryTimers.clear();
    for (const controller of this.activeControllers.values()) {
      if (!controller.signal.aborted) {
        try { controller.abort(); } catch { /* ignore */ }
      }
    }
    const activeDrains = [...this.draining.values()];
    if (activeDrains.length === 0) return Promise.resolve();
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 2000);
      timer.unref?.();
    });
    return Promise.race([
      Promise.allSettled(activeDrains).finally(() => { if (timer) clearTimeout(timer); }),
      timeout
    ]).then(() => {});
  }

  _filePath(chatId) {
    return path.join(this.dir, `${safeFilename(chatId)}.json`);
  }

  _loadAll() {
    let entries = [];
    try { entries = fs.readdirSync(this.dir); } catch { return; }
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const saved = readJsonFile(path.join(this.dir, name), null);
      if (saved?.chatId && Array.isArray(saved.items)) {
        // Older queue files may have pinned only the head.
        const deferredTarget = saved.items.find(i => WAITING_STATUSES.has(i.status) && i.deferredTarget)?.deferredTarget;
        pinWaitingTarget(saved.items, deferredTarget);
        this.queues.set(saved.chatId, saved.items);
        if (Array.isArray(saved.tombstones)) {
          this.tombstones.set(saved.chatId, saved.tombstones);
        }
        if (saved.interruptBlocked && typeof saved.interruptBlocked === "object") {
          this.interruptFailed.set(
            saved.chatId,
            new Error(String(saved.interruptBlocked.message || "interruption_failed"))
          );
        }
      }
    }
  }

  _items(chatId) {
    if (!this.queues.has(chatId)) this.queues.set(chatId, []);
    return this.queues.get(chatId);
  }

  _tombstones(chatId) {
    if (!this.tombstones.has(chatId)) this.tombstones.set(chatId, []);
    return this.tombstones.get(chatId);
  }

  _buildCompactedState(chatId) {
    const rawItems = this._items(chatId);
    const existingTombstones = [...this._tombstones(chatId)];
    const compactedItems = rawItems.map((item) => {
      if (!TERMINAL_STATUSES.has(item.status)) return item;
      const preview = compactTerminalPreview(item.text);
      const safeError = item.error == null ? null : redactCodingText(String(item.error)).text;
      if (item.text === preview && item.error === safeError) return item;
      return { ...item, text: preview, error: safeError };
    });

    const terminalIndices = [];
    for (let i = 0; i < compactedItems.length; i += 1) {
      if (TERMINAL_STATUSES.has(compactedItems[i].status)) terminalIndices.push(i);
    }
    const overflowCount = terminalIndices.length - CODING_QUEUE_TERMINAL_LIMIT;
    let nextItems = compactedItems;
    if (overflowCount > 0) {
      const evictSet = new Set(terminalIndices.slice(0, overflowCount));
      nextItems = [];
      for (let i = 0; i < compactedItems.length; i += 1) {
        const it = compactedItems[i];
        if (evictSet.has(i)) {
          existingTombstones.push({
            requestId: it.requestId,
            chatId: it.chatId,
            digest: it.digest,
            submissionDigest: it.submissionDigest ?? it.digest,
            status: it.status,
            revision: it.revision,
            senderDevice: it.senderDevice,
            error: it.error ?? null,
            createdAt: it.createdAt,
            updatedAt: it.updatedAt
          });
        } else {
          nextItems.push(it);
        }
      }
    }
    const nextTombstones = existingTombstones.length > CODING_QUEUE_TOMBSTONE_LIMIT
      ? existingTombstones.slice(-CODING_QUEUE_TOMBSTONE_LIMIT)
      : existingTombstones;
    return { nextItems, nextTombstones };
  }

  _save(chatId) {
    const failErr = this.interruptFailed.get(chatId);
    const { nextItems, nextTombstones } = this._buildCompactedState(chatId);
    writeJsonAtomic(this._filePath(chatId), {
      version: 1,
      chatId,
      updatedAt: new Date(this.now()).toISOString(),
      interruptBlocked: failErr ? { message: failErr.message ?? String(failErr) } : null,
      items: nextItems,
      ...(nextTombstones.length > 0 ? { tombstones: nextTombstones } : {})
    }, 0o600);
    // Commit compacted & pruned state only after atomic persistence succeeds so
    // callers' in-memory rollback on write failure remains exact.
    this.queues.set(chatId, nextItems);
    if (nextTombstones.length > 0) this.tombstones.set(chatId, nextTombstones);
    else this.tombstones.delete(chatId);
  }

  _publicItem(item, queuePosition = undefined) {
    const safeText = TERMINAL_STATUSES.has(item.status)
      ? compactTerminalPreview(item.text)
      : redactCodingText(String(item.text ?? "")).text;
    const safeError = item.error == null ? null : redactCodingText(String(item.error)).text;
    const projected = { ...item, text: safeText, error: safeError };
    if (queuePosition !== undefined) projected.queuePosition = queuePosition;
    return projected;
  }

  _emit(chatId) {
    this.onChange({ chatId, items: this.list(chatId) });
  }

  // On hub boot/restart: any turn that was mid-dispatch/streaming when the
  // process died is marked `interrupted_by_restart` (NEVER silently re-run!).
  // Unstarted queued items remain queued and durable.
  restoreOnBoot({ autoDrain = false } = {}) {
    const recovered = [];
    const nowIso = new Date(this.now()).toISOString();
    for (const [chatId, items] of this.queues.entries()) {
      let changed = false;
      for (const item of items) {
        if (item.status === "dispatching" || item.status === "streaming") {
          item.status = "interrupted_by_restart";
          item.error = "Daemon restarted while this turn was in flight; review before resending.";
          item.updatedAt = nowIso;
          item.revision += 1;
          recovered.push({ chatId, requestId: item.requestId, status: item.status });
          changed = true;
        } else if (item.heldUntil && Date.parse(item.heldUntil) <= this.now()) {
          if (item.status === "editing") item.status = "queued";
          item.heldUntil = null;
          item.heldBy = null;
          item.updatedAt = nowIso;
          item.revision += 1;
          changed = true;
        } else if (item.status === "editing" && item.heldUntil) {
          this._scheduleHoldWakeup(chatId, item.heldUntil);
        } else if (item.status === "waiting_for_host") {
          this._scheduleHostRetry(chatId);
        }
      }
      if (changed) {
        this._save(chatId);
        this._emit(chatId);
      }
      if (autoDrain) {
        this.drain(chatId).catch(() => {});
      }
    }
    return recovered;
  }

  list(chatId) {
    const items = this._items(chatId);
    let pos = 0;
    return items.map((item) => {
      const queuedPos = WAITING_STATUSES.has(item.status) ? (pos += 1) : null;
      return this._publicItem(item, queuedPos);
    });
  }

  // Persist and deduplicate first. A control must reach the policy store even
  // behind an edit lease, a sleeping writer or a turn already in progress.
  async submit(chatId, input) {
    const result = this.enqueue(chatId, input);
    await this._captureSubmission(chatId, input.requestId);
    result.receipt = this.list(chatId).find(i => i.requestId === input.requestId) ?? result.receipt;
    return result;
  }

  async revise(chatId, requestId, input) {
    const result = this.edit(chatId, requestId, input);
    await this._captureSubmission(chatId, requestId);
    return this.list(chatId).find(i => i.requestId === requestId) ?? result;
  }

  async _captureSubmission(chatId, requestId) {
    try { await this.captureControls(chatId); }
    catch {
      const item = this._items(chatId).find(i => i.requestId === requestId);
      if (item && WAITING_STATUSES.has(item.status) && item.status !== "editing") this._waitForPolicy(chatId, item);
      throw new CodingQueueError("policy_unavailable", 503, "Message held. Supervisor has not confirmed the instruction.");
    }
  }

  async captureControls(chatId) {
    if (!this.captureControl) return;
    while (!this.closed) {
      const prior = this.controlWrites.get(chatId);
      if (prior) { await prior; continue; }
      const item = this._items(chatId).find(i => WAITING_STATUSES.has(i.status) && i.ownerInstruction &&
        i.senderPrincipal && this.checkedControls.get(i) !== i.digest &&
        (!this.authorizeSender || this.authorizeSender(i.senderPrincipal)));
      if (!item) return;
      const snapshot = { ...item };
      const write = Promise.resolve().then(() => this.captureControl(snapshot));
      this.controlWrites.set(chatId, write);
      this.lastControl.set(chatId, write);
      try {
        const control = await write;
        if (item.digest !== snapshot.digest || !WAITING_STATUSES.has(item.status)) continue;
        if (control?.controlOnly) {
          const prev = { ...item };
          item.status = "cancelled";
          item.error = "Owner instruction recorded in Supervisor.";
          item.revision += 1;
          item.updatedAt = new Date(this.now()).toISOString();
          try { this._save(chatId); } catch (err) { Object.assign(item, prev); throw err; }
          this._emit(chatId);
        }
        this.checkedControls.set(item, item.digest);
      } finally {
        this.controlWrites.delete(chatId);
      }
    }
  }

  enqueue(chatId, { requestId, text, senderDevice = "mac", senderPrincipal = null, ownerInstruction = false, sendNow = false } = {}) {
    if (!requestId || typeof requestId !== "string") {
      throw new CodingQueueError("invalid_request_id", 400, "requestId is required.");
    }
    const cleanText = String(text ?? "").trim();
    if (!cleanText) {
      throw new CodingQueueError("empty_message", 400, "Message text is required.");
    }
    const digest = digestFor(cleanText);
    const items = this._items(chatId);

    // Idempotent retry check: same requestId + same original submission digest returns existing receipt
    // even if another device edited the queued message text in the meantime!
    const existing = items.find((i) => i.requestId === requestId);
    if (existing) {
      const originalDigest = existing.submissionDigest ?? existing.digest;
      if (originalDigest !== digest) {
        throw new CodingQueueError("request_id_conflict", 409, "requestId already used for different message text.");
      }
      return { receipt: this.list(chatId).find((i) => i.requestId === requestId), deduped: true };
    }
    const tombstone = this._tombstones(chatId).find((t) => t.requestId === requestId);
    if (tombstone) {
      const originalDigest = tombstone.submissionDigest ?? tombstone.digest;
      if (originalDigest !== digest) {
        throw new CodingQueueError("request_id_conflict", 409, "requestId already used for different message text.");
      }
      return { receipt: { ...tombstone, text: "", queuePosition: null }, deduped: true };
    }

    const activeQueued = items.filter((i) => WAITING_STATUSES.has(i.status));
    if (activeQueued.length >= CODING_QUEUE_LIMIT) {
      throw new CodingQueueError("queue_full", 429, `Queue limit (${CODING_QUEUE_LIMIT}) reached.`);
    }

    const nowIso = new Date(this.now()).toISOString();
    // Arrivals during a writer hold belong to the same destination as the
    // waiting batch, including when its head is being retried.
    const deferredTarget = items.find(i => !TERMINAL_STATUSES.has(i.status) && i.deferredTarget)?.deferredTarget;
    const item = {
      requestId,
      chatId,
      text: cleanText,
      digest,
      submissionDigest: digest,
      senderDevice,
      ...(ownerInstruction === true ? { ownerInstruction: true } : {}),
      ...(senderPrincipal && typeof senderPrincipal === "object"
        ? { senderPrincipal: { via: String(senderPrincipal.via ?? ""), nodeId: senderPrincipal.nodeId ?? null } }
        : {}),
      status: "queued",
      ...(deferredTarget ? { deferredTarget } : {}),
      revision: 1,
      heldBy: null,
      heldUntil: null,
      priority: sendNow ? 1 : 0,
      error: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    if (sendNow) {
      // Place immediately ahead of waiting items while keeping their relative order.
      const firstWaitingIdx = items.findIndex((i) => WAITING_STATUSES.has(i.status));
      if (firstWaitingIdx >= 0) items.splice(firstWaitingIdx, 0, item);
      else items.push(item);
    } else {
      items.push(item);
    }

    try {
      this._save(chatId);
    } catch (err) {
      const idx = items.indexOf(item);
      if (idx >= 0) items.splice(idx, 1);
      throw err;
    }
    this._emit(chatId);
    return { receipt: this.list(chatId).find((i) => i.requestId === requestId), deduped: false };
  }

  holdForEdit(chatId, requestId, { editorDevice = "mac" } = {}) {
    const item = this._items(chatId).find((i) => i.requestId === requestId);
    if (!item) throw new CodingQueueError("not_found", 404, "Queued item not found.");
    if (!WAITING_STATUSES.has(item.status)) {
      throw new CodingQueueError("already_started", 409, "Cannot edit a turn that has already started.");
    }
    const prev = { ...item };
    const nowMs = this.now();
    item.status = "editing";
    item.heldBy = editorDevice;
    item.heldUntil = new Date(nowMs + this.holdMs).toISOString();
    item.updatedAt = new Date(nowMs).toISOString();
    item.revision += 1;
    try {
      this._save(chatId);
    } catch (err) {
      Object.assign(item, prev);
      throw err;
    }
    this._emit(chatId);
    this._scheduleHoldWakeup(chatId, item.heldUntil);
    return this._publicItem(item);
  }

  edit(chatId, requestId, { text, expectedRevision, senderPrincipal = undefined, ownerInstruction = false } = {}) {
    const item = this._items(chatId).find((i) => i.requestId === requestId);
    if (!item) throw new CodingQueueError("not_found", 404, "Queued item not found.");
    if (!WAITING_STATUSES.has(item.status)) {
      throw new CodingQueueError("already_started", 409, "Cannot edit a turn that has already started.");
    }
    if (expectedRevision != null && item.revision !== expectedRevision) {
      throw new CodingQueueError(
        "revision_conflict",
        409,
        `Stale edit: expected revision ${expectedRevision}, current is ${item.revision}.`,
        { currentRevision: item.revision }
      );
    }
    const cleanText = String(text ?? "").trim();
    if (!cleanText) throw new CodingQueueError("empty_message", 400, "Message text is required.");

    const prev = { ...item };
    if (!item.submissionDigest) item.submissionDigest = item.digest;
    item.text = cleanText;
    item.digest = digestFor(cleanText);
    item.ownerInstruction = ownerInstruction === true;
    this.checkedControls.delete(item);
    if (senderPrincipal && typeof senderPrincipal === "object") {
      item.senderPrincipal = { via: String(senderPrincipal.via ?? ""), nodeId: senderPrincipal.nodeId ?? null };
    }
    item.status = "queued";
    item.heldBy = null;
    item.heldUntil = null;
    item.revision += 1;
    item.updatedAt = new Date(this.now()).toISOString();
    try {
      this._save(chatId);
    } catch (err) {
      Object.assign(item, prev);
      throw err;
    }
    this._emit(chatId);
    return this._publicItem(item);
  }

  remove(chatId, requestId, { expectedRevision = null } = {}) {
    const item = this._items(chatId).find((i) => i.requestId === requestId);
    if (!item) throw new CodingQueueError("not_found", 404, "Queued item not found.");
    if (!WAITING_STATUSES.has(item.status)) {
      throw new CodingQueueError("already_started", 409, "Cannot remove a turn that has already started.");
    }
    if (expectedRevision != null && item.revision !== expectedRevision) {
      throw new CodingQueueError("revision_conflict", 409, "Revision mismatch.", { currentRevision: item.revision });
    }
    const prev = { ...item };
    item.status = "cancelled";
    item.heldBy = null;
    item.heldUntil = null;
    item.revision += 1;
    item.updatedAt = new Date(this.now()).toISOString();
    try {
      this._save(chatId);
    } catch (err) {
      Object.assign(item, prev);
      throw err;
    }
    this._clearHoldTimer(chatId);
    this._emit(chatId);
    return this._publicItem(item);
  }

  async sendNow(chatId, requestId) {
    const items = this._items(chatId);
    const idx = items.findIndex((i) => i.requestId === requestId);
    if (idx < 0) throw new CodingQueueError("not_found", 404, "Queued item not found.");
    const item = items[idx];
    if (!WAITING_STATUSES.has(item.status)) {
      throw new CodingQueueError("already_started", 409, "Turn already started.");
    }

    const prevItems = [...items];
    const prevItem = { ...item };
    // Move item ahead of other waiting items and clear edit hold.
    items.splice(idx, 1);
    const firstWaitingIdx = items.findIndex((i) => WAITING_STATUSES.has(i.status));
    item.status = "queued";
    item.heldBy = null;
    item.heldUntil = null;
    item.priority = 1;
    item.revision += 1;
    item.updatedAt = new Date(this.now()).toISOString();
    if (firstWaitingIdx >= 0) items.splice(firstWaitingIdx, 0, item);
    else items.push(item);
    try {
      this._save(chatId);
    } catch (err) {
      Object.assign(item, prevItem);
      items.splice(0, items.length, ...prevItems);
      throw err;
    }
    this._emit(chatId);

    // Interrupt any currently active turn on the SAME bound runner (never spawns a 2nd writer!),
    // and serialize drain() so the replacement turn waits until provider interruption is confirmed.
    // When the queue is idle (no active/dispatching turn and no pending/failed interruption),
    // skip provider interruption so runners without an optional interruptTurn() work cleanly.
    const needsInterrupt = Boolean(this.activeControllers.get(chatId))
      || this.interrupting.has(chatId)
      || this.interruptFailed.has(chatId)
      || items.some((i) => i.status === "dispatching");
    if (!needsInterrupt) {
      return this._publicItem(item);
    }

    // If interruption fails, keep replacement turns blocked instead of dispatching concurrently.
    const prevInterrupt = this.interrupting.get(chatId);
    const interruptPromise = (async () => {
      try { if (prevInterrupt) await prevInterrupt; } catch { /* ignore prior failure */ }
      const ctrl = this.activeControllers.get(chatId);
      if (ctrl) ctrl.abort();
      try {
        const res = await this.writeRouter.interruptActiveTurn(chatId);
        if (res && res.ok === false) {
          throw new Error(`interruption_failed: ${res.reason ?? "unconfirmed"}`);
        }
        this.interruptFailed.delete(chatId);
        this._save(chatId);
      } catch (err) {
        const failErr = err instanceof Error ? err : new Error(String(err));
        this.interruptFailed.set(chatId, failErr);
        this._save(chatId);
        throw failErr;
      }
    })();
    this.interrupting.set(chatId, interruptPromise);
    try {
      await interruptPromise;
    } finally {
      if (this.interrupting.get(chatId) === interruptPromise) {
        this.interrupting.delete(chatId);
      }
    }
    return this._publicItem(item);
  }

  _waitForPolicy(chatId, item) {
    item.status = "waiting_for_host";
    item.error = "Waiting for Supervisor to verify delivery instructions. Nothing sent.";
    this._save(chatId);
    this._emit(chatId);
    this._scheduleHostRetry(chatId, Math.max(30000, this.hostRetryMs));
  }

  drain(chatId) {
    if (this.closed) return Promise.resolve();
    const existing = this.draining.get(chatId);
    if (existing) return existing;
    let settled = false;
    let promise;
    promise = (async () => {
      try {
        while (!this.closed) {
          while (this.interrupting.has(chatId)) {
            try { await this.interrupting.get(chatId); } catch { /* handled via interruptFailed below */ }
          }
          if (this.closed) break;
          if (this.interruptFailed.has(chatId)) {
            const failErr = this.interruptFailed.get(chatId);
            const waiting = this._items(chatId).find((i) => WAITING_STATUSES.has(i.status));
            if (waiting) {
              waiting.error = `Interruption failed; turn held safely: ${failErr?.message ?? failErr}`;
              waiting.updatedAt = new Date(this.now()).toISOString();
              waiting.revision += 1;
              this._save(chatId);
              this._emit(chatId);
            }
            break;
          }
          // Recover controls from durable submissions after a restart. Never
          // dispatch the older head while a newer instruction is outstanding.
          if (this.captureControl) {
            try { await this.captureControls(chatId); }
            catch {
              const pending = this._items(chatId).find(i => WAITING_STATUSES.has(i.status) && i.status !== "editing");
              if (pending && !this.closed) this._waitForPolicy(chatId, pending);
              break;
            }
          }
          const items = this._items(chatId);
          // Release expired edit holds before checking head of queue.
          for (const it of items) {
            if (it.status === "editing" && it.heldUntil && Date.parse(it.heldUntil) <= this.now()) {
              it.status = "queued";
              it.heldBy = null;
              it.heldUntil = null;
              this._save(chatId);
            }
          }
          const next = items.find((i) => WAITING_STATUSES.has(i.status));
          if (!next) {
            this._clearHoldTimer(chatId);
            this._clearHostRetryTimer(chatId);
            break;
          }
          // An active edit hold blocks the queue head so old text never dispatches.
          // Schedule an automatic wake-up at heldUntil so abandoned edits auto-release.
          if (next.status === "editing") {
            if (!this.closed) this._scheduleHoldWakeup(chatId, next.heldUntil);
            break;
          }
          if (this.closed) break;
          this._clearHoldTimer(chatId);
          this._clearLeaseRetryTimer(chatId);
          this._clearHostRetryTimer(chatId);

          // Revalidate the queued sender's device enrollment / owner-proxy grant
          // before executing so revoked devices cannot leave executable commands behind.
          if (next.senderPrincipal && typeof this.authorizeSender === "function" && !this.authorizeSender(next.senderPrincipal)) {
            next.status = "cancelled";
            next.error = "The device that sent this message is no longer paired.";
            next.revision += 1;
            next.updatedAt = new Date(this.now()).toISOString();
            this._save(chatId);
            this._emit(chatId);
            continue;
          }

          // Every delivery obeys destination policy. Provenance is required
          // to *record* an instruction, never to enforce an existing hold.
          if (this.beforeDispatch) {
            const revision = next.revision;
            const control = this.lastControl.get(chatId);
            if (this.controlWrites.has(chatId)) continue;
            let disposition;
            try {
              disposition = await this.beforeDispatch({ ...next });
            } catch {
              if (next.revision !== revision || this.lastControl.get(chatId) !== control) continue;
              if (!this.closed) this._waitForPolicy(chatId, next);
              break;
            }
            if (this.closed) break;
            if (this.lastControl.get(chatId) !== control || next.revision !== revision || !this._items(chatId).includes(next)) continue;
            if (disposition) {
              next.status = disposition.status ?? "cancelled";
              next.error = disposition.detail;
              next.revision += 1;
              next.updatedAt = new Date(this.now()).toISOString();
              this._save(chatId);
              this._emit(chatId);
              continue;
            }
          }

          const prevStatus = next.status;
          const prevError = next.error;
          const prevRevision = next.revision;
          const prevUpdatedAt = next.updatedAt;
          next.status = "dispatching";
          next.error = null;
          next.revision += 1;
          next.updatedAt = new Date(this.now()).toISOString();
          try {
            this._save(chatId);
          } catch (err) {
            next.status = prevStatus;
            next.error = prevError;
            next.revision = prevRevision;
            next.updatedAt = prevUpdatedAt;
            throw err;
          }
          this._emit(chatId);

          const controller = new AbortController();
          this.activeControllers.set(chatId, controller);
          try {
            const sendRes = await this.writeRouter.sendTurn({
              chatId,
              requestId: next.requestId,
              text: next.text,
              senderDevice: next.senderDevice,
              deferredTarget: next.deferredTarget,
              activeTurnBehavior: next.priority > 0 ? "interrupt" : "queue",
              signal: controller.signal
            });
            const wasInterrupted = controller.signal.aborted
              || sendRes?.interrupted === true
              || sendRes?.result?.interrupted === true;
            if (this.closed && wasInterrupted) {
              next.status = "interrupted_by_restart";
              next.error = "Daemon shut down while turn was in flight; review before resending.";
            } else if (wasInterrupted) {
              next.status = "interrupted";
              next.error = "Turn was interrupted before completion.";
            } else {
              next.status = "completed";
              if (next.deferredTarget && sendRes?.assignedTarget) {
                for (const item of this._items(chatId)) {
                  if (WAITING_STATUSES.has(item.status) && item.deferredTarget === next.deferredTarget) {
                    item.deferredTarget = sendRes.assignedTarget;
                  }
                }
              }
            }
            next.revision += 1;
            next.updatedAt = new Date(this.now()).toISOString();
            this._save(chatId);
            this._emit(chatId);
          } catch (err) {
            if (this.closed) {
              next.status = "interrupted_by_restart";
              next.error = "Daemon shut down while turn was in flight; review before resending.";
            } else if (controller.signal.aborted) {
              next.status = "interrupted";
              next.error = "Interrupted by newer Send Now message.";
            } else if (err instanceof WriteRouteRefusedError && (err.code === "host_offline"
              || (err.code === "codex_sandbox_unavailable" && err.retryable && err.detail?.target))) {
              next.status = "waiting_for_host";
              if (err.code === "codex_sandbox_unavailable") pinWaitingTarget(this._items(chatId), err.detail.target);
              next.error = err.message;
              next.revision += 1;
              next.updatedAt = new Date(this.now()).toISOString();
              this._save(chatId);
              this._emit(chatId);
              if (!this.closed) this._scheduleHostRetry(chatId, err.code === "codex_sandbox_unavailable" ? 60_000 : undefined);
              break;
            } else if (err?.code === "lease_held" || (err instanceof WriteRouteRefusedError &&
              (err.code === "source_turn_active" || (err.code === "writer_locked" && err.retryable === true && err.detail?.target)))) {
              // Only a same-session preflight refusal is safe to defer.
              // A conflicting transfer or any post-submission error stays terminal.
              next.status = "queued";
              if (err.code === "writer_locked") pinWaitingTarget(this._items(chatId), err.detail.target);
              next.error = err.message;
              next.revision += 1;
              next.updatedAt = new Date(this.now()).toISOString();
              this._save(chatId);
              this._emit(chatId);
              if (!this.closed) this._scheduleLeaseRetry(chatId, err.code === "lease_held" ? undefined : 10_000);
              break;
            } else if (err instanceof LeaseConflictError) {
              // Mid-execution lease loss (lease_lost / stale_fencing_token): side effects may
              // already have occurred, so NEVER auto-replay the turn. If provider interruption
              // could not be confirmed, block subsequent queued turns fail-closed.
              next.status = "interrupted";
              next.error = `Writer lease lost during execution; review before retrying: ${err.message}`;
            } else {
              next.status = "failed_recoverable";
              next.error = err?.message ?? String(err);
            }
            if (err?.interruptionFailed) {
              const failErr = err.interruptionError instanceof Error
                ? err.interruptionError
                : new Error(String(err.interruptionError ?? "interruption_failed"));
              this.interruptFailed.set(chatId, failErr);
            }
            next.revision += 1;
            next.updatedAt = new Date(this.now()).toISOString();
            this._save(chatId);
            this._emit(chatId);
          } finally {
            if (this.activeControllers.get(chatId) === controller) {
              this.activeControllers.delete(chatId);
            }
          }
        }
      } finally {
        settled = true;
        if (this.draining.get(chatId) === promise) {
          this.draining.delete(chatId);
        }
      }
    })();
    if (!settled) this.draining.set(chatId, promise);
    return promise;
  }
}
