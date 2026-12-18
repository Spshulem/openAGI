// src/outreach-store.js
import fs from "node:fs";
import path from "node:path";
import { ensureDir, writeJsonAtomic, readJsonFile } from "./file-utils.js";
import { createId, nowIso } from "./utils.js";
import { resolveDataDir } from "./data-dir.js";
import { trackHeldWrites, untrackHeldWrites } from "./held-writes.js";

// Durable, cursor-indexed log of outreach items. Every item gets a monotonic
// `seq` so a consumer can ask "everything after seq N" and never miss one.
// A reopened or reworded item takes a new seq, so it is read again.
//   status: "unseen" | "seen" | "acted" | "dismissed" | "error"

export class OutreachStore {
  constructor({ dir, runtime } = {}) {
    this.dir = dir ?? path.join(resolveDataDir(), "outreach");
    this.runtime = runtime ?? null;
    ensureDir(this.dir);
    this.items = new Map();
    this.nextSeq = 1;
    this._load();
  }

  bindRuntime(runtime) { this.runtime = runtime; }

  append({ type, sourceRef = null, title, summary = "", needsDecision = false, actions = [], dedupeOpen = false, outcomeId = null }) {
    if (dedupeOpen && sourceRef?.id) {
      const existing = [...this.items.values()].find((i) =>
        (i.status === "unseen" || i.status === "seen") &&
        i.sourceRef?.kind === sourceRef.kind &&
        i.sourceRef?.id === sourceRef.id
      );
      if (existing) return existing;
    }
    const item = {
      id: createId("out"),
      seq: this.nextSeq++,
      type,
      sourceRef,
      outcomeId: outcomeId ?? null,
      title: String(title ?? "").trim() || "(untitled)",
      summary: String(summary ?? ""),
      needsDecision: Boolean(needsDecision),
      actions: Array.isArray(actions) ? actions : [],
      status: "unseen",
      delivery: {
        status: "pending",
        attempts: 0,
        lastAttemptAt: null,
        acceptedAt: null,
        nextRetryAt: null,
        reason: null
      },
      decision: null,
      error: null,
      createdAt: nowIso(),
      resolvedAt: null
    };
    this.items.set(item.id, item);
    this.snapshot();
    this.runtime?.events?.emit?.("outreach", item);
    return item;
  }

  get(id) { return this.items.get(id) ?? null; }

  since(cursor = 0) {
    const c = Number(cursor) || 0;
    return [...this.items.values()].filter((i) => i.seq > c).sort((a, b) => a.seq - b.seq);
  }

  list({ status } = {}) {
    const all = [...this.items.values()].sort((a, b) => b.seq - a.seq);
    return status ? all.filter((i) => i.status === status) : all;
  }

  markSeen(ids = []) {
    let changed = false;
    for (const id of ids) {
      const i = this.items.get(id);
      if (i && i.status === "unseen") { i.status = "seen"; changed = true; }
    }
    if (changed) this.snapshot();
  }

  markNudged(ids = [], { now = new Date() } = {}) {
    let changed = false;
    for (const id of ids) {
      const i = this.items.get(id);
      if (i) { i.lastNudgedAt = now.toISOString(); changed = true; }
    }
    if (changed) this.snapshot();
  }

  resolve(id, decision, { status = "acted", error = null } = {}) {
    const i = this.items.get(id);
    if (!i) return null;
    if (i.status === "acted" || i.status === "dismissed") return i;
    i.status = status;
    i.decision = decision ?? null;
    i.error = error;
    i.resolvedAt = nowIso();
    this.snapshot();
    this.runtime?.events?.emit?.("outreach-resolved", i);
    return i;
  }

  // An item its source closed on its own (decision "resolved") comes back
  // when that source reopens. Same id, so G2 (marks keyed by id) does not
  // ping for it again. A new seq and an "outreach" event let the Mac overlay,
  // which dropped it on outreach-resolved and reads past its cursor, add it back.
  reopen(id) {
    const i = this.items.get(id);
    if (!i || i.status !== "dismissed" || i.decision !== "resolved") return null;
    i.status = "seen";
    i.decision = null;
    i.resolvedAt = null;
    i.seq = this.nextSeq++;
    i.refreshedAt = nowIso();
    this.snapshot();
    this.runtime?.events?.emit?.("outreach", i);
    return i;
  }

  // A source that rewords an open item ("4 stuck" -> "5 stuck") updates its
  // text in place: same id and status, so G2 does not ping again. A new seq
  // and an "outreach-updated" event carry the new text to the Mac overlay.
  // Only the fields passed are touched. Every call also marks the item as
  // still current (refreshedAt), saved with the next write.
  update(id, patch = {}) {
    const i = this.items.get(id);
    if (!i || (i.status !== "unseen" && i.status !== "seen")) return null;
    i.refreshedAt = nowIso();
    const next = {};
    if ("title" in patch) next.title = String(patch.title ?? "").trim() || "(untitled)";
    if ("summary" in patch) next.summary = String(patch.summary ?? "");
    if ("actions" in patch) next.actions = Array.isArray(patch.actions) ? patch.actions : [];
    if ("needsDecision" in patch) next.needsDecision = Boolean(patch.needsDecision);
    if ("sourceRef" in patch) {
      next.sourceRef = patch.sourceRef && typeof patch.sourceRef === "object"
        ? structuredClone(patch.sourceRef)
        : null;
    }
    const changed = Object.keys(next).filter((key) => JSON.stringify(i[key]) !== JSON.stringify(next[key]));
    if (!changed.length) return i;
    for (const key of changed) i[key] = next[key];
    i.seq = this.nextSeq++;
    this.snapshot();
    this.runtime?.events?.emit?.("outreach-updated", i);
    return i;
  }

  // Durable notification readback. HTTP acceptance is recorded as accepted;
  // the store never pretends that a remote push was displayed on a phone.
  // Unavailable/failed paths stay visible in the feed and carry a bounded
  // retry time so a missing endpoint cannot become a silent drop or a spam
  // loop.
  recordDelivery(id, { status = "pending", reason = null, at = new Date(), retryAfterMs = null } = {}) {
    const item = this.items.get(id);
    if (!item) return null;
    const now = at instanceof Date ? at : new Date(at);
    const current = item.delivery ?? { attempts: 0 };
    const nextStatus = String(status ?? "pending");
    const attempted = ["accepted", "failed", "blocked"].includes(nextStatus);
    item.delivery = {
      ...current,
      status: nextStatus,
      attempts: Number(current.attempts ?? 0) + (attempted ? 1 : 0),
      lastAttemptAt: attempted ? now.toISOString() : (current.lastAttemptAt ?? null),
      acceptedAt: nextStatus === "accepted" ? now.toISOString() : (current.acceptedAt ?? null),
      nextRetryAt: retryAfterMs === null ? (nextStatus === "accepted" ? null : (current.nextRetryAt ?? null)) : new Date(now.getTime() + Math.max(0, Number(retryAfterMs) || 0)).toISOString(),
      reason: reason ? String(reason).slice(0, 180) : null
    };
    this.snapshot();
    return item.delivery;
  }

  // Every change writes the whole file. While writes are held (holdWrites)
  // the write is queued once, with every change made meanwhile.
  snapshot() {
    if (this._holdDepth > 0) {
      this._dirty = true;
      if (!this._heldWriteQueued) {
        this._heldWriteQueued = true;
        process.nextTick(() => {
          this._heldWriteQueued = false;
          this._writeHeld();
        });
      }
      return;
    }
    this._writeSnapshot();
  }

  // A scan notifies dozens of questions without waiting on anything in
  // between, and each delivery record rewrote the whole multi-MB file. Held,
  // the changes stay in memory as usual and the file is written once from a
  // process.nextTick queued by the first change. That runs when the code
  // running now, and every promise continuation already queued behind it,
  // are done: before any timer, I/O callback or request is handled, but not
  // between awaits of settled promises. It is also written when the last
  // hold is released, by flushHeldWrites() (FleetSupervisor calls it before
  // a send, and before every held write of state.json), and at process exit
  // (held-writes.js). A hold may span awaits. Every caller's change waits
  // while the store is held, not only the scan's.
  // Returns release(); calling it again does nothing.
  holdWrites() {
    this._holdDepth = (this._holdDepth ?? 0) + 1;
    trackHeldWrites(this);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._holdDepth -= 1;
      if (!(this._holdDepth > 0)) {
        this._writeHeld();
        untrackHeldWrites(this);
      }
    };
  }

  // Writes what a hold kept back, now (nothing when nothing is pending).
  // exiting (held-writes.js): not into a directory that no longer exists.
  flushHeldWrites({ exiting = false } = {}) {
    if (exiting && !fs.existsSync(this.dir)) return;
    this._writeHeld();
  }

  // A held write that fails is not thrown at whoever runs next (a tick, a
  // send, the release): its error is kept in lastWriteError, logged once
  // (outreach.write_failed), and the changes stay pending for the next write.
  _writeHeld() {
    if (!this._dirty) return;
    try {
      this._writeSnapshot();
    } catch (error) {
      this.lastWriteError = error?.message ?? String(error);
      if (this._loggedWriteError !== this.lastWriteError) {
        this._loggedWriteError = this.lastWriteError;
        try { console.warn(JSON.stringify({ event: "outreach.write_failed", error: String(this.lastWriteError).slice(0, 300) })); } catch { /* logging only */ }
      }
    }
  }

  _writeSnapshot() {
    writeJsonAtomic(path.join(this.dir, "snapshot.json"), {
      version: 1,
      writtenAt: nowIso(),
      nextSeq: this.nextSeq,
      items: [...this.items.values()]
    });
    this._dirty = false;
    this.lastWriteError = null;
    this._loggedWriteError = null;
  }

  _load() {
    const snap = readJsonFile(path.join(this.dir, "snapshot.json"), null);
    if (!snap) return;
    for (const i of snap.items ?? []) this.items.set(i.id, i);
    this.nextSeq = snap.nextSeq ?? (this.items.size ? Math.max(...[...this.items.values()].map((i) => i.seq)) + 1 : 1);
  }
}
