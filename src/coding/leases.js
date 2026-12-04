// Single-writer fencing lease manager for canonical coding chats.
// Enforces the hard invariant: at any instant t, at most ONE execution writer
// may hold write authority over a canonical chatId.

import crypto from "node:crypto";
import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";

export const DEFAULT_LEASE_TTL_MS = 10 * 60_000;

export class LeaseConflictError extends Error {
  constructor(code, message, { status = 409, lease = null } = {}) {
    super(message);
    this.name = "LeaseConflictError";
    this.code = code;
    this.status = status;
    this.lease = lease;
  }
}

export class WriterLeaseManager {
  constructor({ dir, now = () => Date.now(), defaultTtlMs = DEFAULT_LEASE_TTL_MS } = {}) {
    if (!dir) throw new Error("WriterLeaseManager requires a persistent dir.");
    this.dir = dir;
    ensureDir(dir);
    this.filePath = path.join(dir, "writer-leases.json");
    this.now = now;
    this.defaultTtlMs = defaultTtlMs;
    const saved = readJsonFile(this.filePath, { version: 1, nextToken: 1, leases: {} });
    this.nextToken = Number.isInteger(saved?.nextToken) && saved.nextToken > 0 ? saved.nextToken : 1;
    this.leases = new Map(Object.entries(saved?.leases ?? {}));
  }

  _save() {
    writeJsonAtomic(this.filePath, {
      version: 1,
      nextToken: this.nextToken,
      updatedAt: new Date(this.now()).toISOString(),
      leases: Object.fromEntries(this.leases.entries())
    }, 0o600);
  }

  _activeLease(chatId) {
    const existing = this.leases.get(chatId);
    if (!existing) return null;
    if (Date.parse(existing.expiresAt) <= this.now()) {
      this.leases.delete(chatId);
      this._save();
      return null;
    }
    return existing;
  }

  get(chatId) {
    const active = this._activeLease(chatId);
    return active ? { ...active } : null;
  }

  acquire({ chatId, holderKind, hostNodeId = "local", requestId, ttlMs = this.defaultTtlMs } = {}) {
    if (!chatId || !holderKind || !requestId) {
      throw new Error("acquire requires chatId, holderKind, and requestId.");
    }
    const existing = this._activeLease(chatId);
    if (existing) {
      if (existing.requestId === requestId && existing.holderKind === holderKind) {
        return { ...existing, reentrant: true };
      }
      throw new LeaseConflictError(
        "lease_held",
        `Chat ${chatId} already has an active writer lease (${existing.holderKind} on ${existing.hostNodeId}).`,
        { status: 409, lease: existing }
      );
    }

    const nowMs = this.now();
    const lease = {
      chatId,
      leaseId: `lease_${crypto.randomUUID().slice(0, 12)}`,
      fencingToken: this.nextToken,
      holderKind,
      hostNodeId,
      requestId,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + Math.max(1000, ttlMs)).toISOString()
    };
    const prevLease = this.leases.get(chatId);
    const prevNextToken = this.nextToken;
    this.nextToken += 1;
    this.leases.set(chatId, lease);
    try {
      this._save();
    } catch (err) {
      this.nextToken = prevNextToken;
      if (prevLease) this.leases.set(chatId, prevLease);
      else this.leases.delete(chatId);
      throw err;
    }
    return { ...lease, reentrant: false };
  }

  assertValid({ chatId, fencingToken }) {
    const active = this._activeLease(chatId);
    if (!active || active.fencingToken !== fencingToken) {
      throw new LeaseConflictError(
        "stale_fencing_token",
        `Writer fencing token ${fencingToken} is no longer valid for chat ${chatId}.`,
        { status: 409, lease: active }
      );
    }
    return true;
  }

  renew({ chatId, leaseId, ttlMs = this.defaultTtlMs }) {
    const active = this._activeLease(chatId);
    if (!active || active.leaseId !== leaseId) {
      throw new LeaseConflictError("lease_lost", `Lease ${leaseId} is no longer active for chat ${chatId}.`);
    }
    const prevExpiresAt = active.expiresAt;
    active.expiresAt = new Date(this.now() + Math.max(1000, ttlMs)).toISOString();
    this.leases.set(chatId, active);
    try {
      this._save();
    } catch (err) {
      active.expiresAt = prevExpiresAt;
      throw err;
    }
    return { ...active };
  }

  release({ chatId, leaseId = null, fencingToken = null }) {
    const existing = this.leases.get(chatId);
    if (!existing) return false;
    if (leaseId && existing.leaseId !== leaseId) return false;
    if (fencingToken != null && existing.fencingToken !== fencingToken) return false;
    this.leases.delete(chatId);
    try {
      this._save();
    } catch (err) {
      this.leases.set(chatId, existing);
      throw err;
    }
    return true;
  }

  listActive() {
    const out = [];
    for (const chatId of [...this.leases.keys()]) {
      const active = this._activeLease(chatId);
      if (active) out.push({ ...active });
    }
    return out;
  }
}
