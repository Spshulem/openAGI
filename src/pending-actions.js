import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { ensureDir, writeJsonAtomic, readJsonFile, appendJsonLine } from "./file-utils.js";
import { createId, nowIso } from "./utils.js";
import { resolveDataDir } from "./data-dir.js";
import { authorityRecord } from "./owner-authority.js";

// File-backed queue of agent-initiated actions awaiting human approval.
// When the agent invokes a tool flagged `needsConfirmation: true`, the
// tool registry intercepts and persists a record here instead of running
// the handler. The dashboard's Suggestions tab surfaces these so the user
// can approve / deny; on approve, the tool registry re-invokes the
// original handler with __confirmed=true to bypass the gate.
//
// Persistence: same JSONL+snapshot pattern as TaskStore so a daemon crash
// mid-action-queue doesn't lose anything.

const CODE_RETIRE_MS = 24 * 60 * 60_000;
// The /message route's own text cap.
const OWNER_INTENT_MAX = 64 * 1024;

export class PendingActionStore {
  constructor({ dir, dataDir, now = () => Date.now(), randomInt = crypto.randomInt } = {}) {
    this.dir = dir ?? (dataDir ? path.join(dataDir, "pending-actions") : path.join(resolveDataDir(), "pending-actions"));
    this.now = now;
    this.randomInt = randomInt;
    ensureDir(this.dir);
    this.actions = new Map();
    // The owner's own words behind each chat card, in memory only (never
    // journaled): a confirmed card's follow-up steps are judged on them.
    this.ownerIntents = new Map();
    this.events = null;
    // Called with each new card that waits on the owner, announced or not
    // (a chat card stays off the SSE bus but still reaches the phone's
    // notification). A re-raised card is the same card, so it never calls.
    this.raiseListeners = new Set();
    // Recovery and expiry happen while the durable runtime is constructed,
    // before createHostedInterface owns/binds the live event bus. Hold those
    // resolutions until bindEvents() so the durable outreach copy is not left
    // actionable after its underlying approval became terminal at startup.
    this.deferredResolutionEvents = [];
    this._loadSnapshot();
    this._replayJournal();
    this._recoverInterruptedExecutions();
    this._recoverInterruptedContinuations();
    this._expirePending();
  }

  /// Late-bound: hosted-interface creates the event bus, then calls this
  /// so subsequent enqueue/decide calls broadcast over SSE → Mac app.
  bindEvents(events) {
    this.events = events;
    const deferred = this.deferredResolutionEvents.splice(0);
    for (const payload of deferred) {
      this.events?.emit?.("pending-action-resolved", payload);
    }
  }

  /// Returns the unsubscribe. Listeners must not throw; one that does is
  /// ignored, never the enqueue.
  watch(listener) {
    if (typeof listener !== "function") return () => {};
    this.raiseListeners.add(listener);
    return () => this.raiseListeners.delete(listener);
  }

  list({ status } = {}) {
    this._expirePending();
    const all = [...this.actions.values()];
    const filtered = status ? all.filter((a) => a.status === status) : all;
    return filtered.sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
  }

  // Reporting must not expire cards, write to the journal, or emit events.
  activityReceipts() {
    return this.actions.values();
  }

  get(id) {
    this._expirePending();
    return this.actions.get(id) ?? null;
  }

  // announce: false keeps the card off the SSE bus (and so off the outreach
  // feed): the owner is answering in chat, or already approved it.
  // mode: "queue" waits for an approval surface; "chat" waits for the owner
  // to say "yes NN" in an OpenAGI chat; "owner" is a record of a call the
  // owner's own instruction ran. Every card gets a short spoken code.
  enqueue({ toolName, args, context, summary, reason, dedupeKey, supersedeKey = null, ttlMs = null, announce = true, mode = "queue", confirmCode = true, ownerIntent = null, autoApproveCategory = null, approvalSource = null, _reuse = true }) {
    const cardMode = ["queue", "chat", "owner"].includes(mode) ? mode : "queue";
    const defaultFleetQueueTtlMs = 2 * 60 * 60 * 1000;
    const defaultQueueTtlMs = 7 * 24 * 60 * 60 * 1000;
    const maxTtlMs = cardMode === "queue" ? defaultQueueTtlMs : 24 * 60 * 60 * 1000;
    const isFleetTool = typeof toolName === "string" && toolName.startsWith("fleet_");
    const explicitNoExpiry = ttlMs === 0 || (cardMode === "chat" && (ttlMs === null || ttlMs === undefined));
    const effectiveTtlMs = explicitNoExpiry
      ? 0
      : (ttlMs === null || ttlMs === undefined)
        ? (cardMode === "queue"
          ? (isFleetTool ? defaultFleetQueueTtlMs : defaultQueueTtlMs)
          : null)
        : ttlMs;
    const boundedDedupeKey = typeof dedupeKey === "string" && dedupeKey
      ? dedupeKey.slice(0, 500)
      : cardMode === "chat" ? argsDigest(toolName, args, context?.sessionId) : null;
    const boundedSupersedeKey = typeof supersedeKey === "string" && supersedeKey.trim()
      ? supersedeKey.trim().slice(0, 500)
      : null;
    if (boundedDedupeKey && _reuse) {
      const existing = this.list({ status: "pending" }).find((candidate) =>
        candidate.toolName === toolName && candidate.dedupeKey === boundedDedupeKey
      );
      if (existing) {
        // The owner's latest words for the same request are the ones a confirm carries.
        if (existing.mode === "chat") this._noteOwnerIntent(existing.id, ownerIntent);
        // Asked again in the same chat: the card belongs to this turn now.
        // createdAt keeps its age; raisedAt is what "since your latest
        // message" reads. A request from elsewhere changes neither.
        if ((existing.context?.sessionId ?? null) === (context?.sessionId ?? null)) {
          const nowMs = this.now();
          existing.raisedAt = new Date(nowMs).toISOString();
          // A fresh window only for the very same arguments. The card keeps
          // its original args, and some carry their own age limit (a coding
          // reply's preparedAt): renewing past it would leave a card that
          // looks approvable but whose tool refuses to run.
          const sameArgs = argsDigest(toolName, existing.args, null) === argsDigest(toolName, args ?? {}, null);
          const ttl = Number.isFinite(Number(effectiveTtlMs)) && Number(effectiveTtlMs) > 0 ? Math.min(Math.trunc(Number(effectiveTtlMs)), maxTtlMs) : null;
          if (sameArgs && ttl && existing.expiresAt && Date.parse(existing.expiresAt) < nowMs + ttl) {
            existing.expiresAt = new Date(nowMs + ttl).toISOString();
          }
          this._appendJournal({ op: "raise", id: existing.id, raisedAt: existing.raisedAt, expiresAt: existing.expiresAt });
        }
        return existing;
      }
    }
    if (boundedSupersedeKey && cardMode !== "owner") {
      for (const candidate of this.list({ status: "pending" })) {
        if (candidate.toolName === toolName && candidate.supersedeKey === boundedSupersedeKey) {
          this.expire(candidate.id, "superseded: replaced by a newer pending approval");
        }
      }
    }
    const createdMs = this.now();
    const createdAt = new Date(createdMs).toISOString();
    const boundedTtlMs = Number.isFinite(Number(effectiveTtlMs)) && Number(effectiveTtlMs) > 0
      ? Math.min(Math.trunc(Number(effectiveTtlMs)), maxTtlMs)
      : null;
    const action = {
      id: createId("act"),
      toolName,
      args: args ?? {},
      context: serializableContext(context),
      summary: summary ?? `Run ${toolName}`,
      reason: reason ?? null,
      ...(typeof autoApproveCategory === "string" && autoApproveCategory ? { autoApproveCategory: autoApproveCategory.slice(0, 60) } : {}),
      ...(cardMode === "owner" && ["automatic", "owner"].includes(approvalSource) ? { approvalSource } : {}),
      dedupeKey: boundedDedupeKey,
      ...(boundedSupersedeKey ? { supersedeKey: boundedSupersedeKey } : {}),
      mode: cardMode,
      confirmCode: confirmCode === false ? null : this._newCode(typeof confirmCode === "string" ? confirmCode : null),
      status: "pending",
      createdAt,
      raisedAt: createdAt,
      expiresAt: boundedTtlMs ? new Date(createdMs + boundedTtlMs).toISOString() : null,
      ...(explicitNoExpiry ? { noClockExpiry: true } : {}),
      decidedAt: null,
      decidedBy: null,
      result: null,
      error: null
    };
    this.actions.set(action.id, action);
    if (cardMode === "chat") this._noteOwnerIntent(action.id, ownerIntent);
    this._appendJournal({ op: "enqueue", action });
    if (announce) this.events?.emit?.("pending-action", {
      id: action.id,
      toolName: action.toolName,
      summary: action.summary,
      reason: action.reason,
      // So an approval surface can show what the owner may say instead.
      code: action.confirmCode,
      createdAt: action.createdAt
    });
    if (cardMode !== "owner") {
      for (const listener of this.raiseListeners) {
        try { listener(action); } catch { /* a notifier must never fail the enqueue */ }
      }
    }
    return action;
  }

  // A call the authenticated owner's own instruction ran: journaled like any
  // approval (so the dashboard history shows it), never announced, and
  // claimed at once so no other surface can approve it again.
  recordOwnerApproved({ toolName, args, context, summary, reason, dedupeKey, approvedBy, autoApproveCategory = null, approvalSource = null }) {
    const action = this.enqueue({ toolName, args, context, summary, reason, dedupeKey, announce: false, mode: "owner", confirmCode: false, autoApproveCategory, approvalSource, _reuse: false });
    return this.claimForExecution(action.id, { claimedBy: approvedBy ?? "owner" });
  }

  // The owner instruction a pending chat card was raised under, if any.
  ownerIntentFor(id) {
    return this.ownerIntents.get(id) ?? null;
  }

  // Whole, as the message route bounded it: the actionable part of a pasted
  // instruction is often at its end.
  _noteOwnerIntent(id, ownerIntent) {
    if (typeof ownerIntent === "string" && ownerIntent.trim()) this.ownerIntents.set(id, ownerIntent.trim().slice(0, OWNER_INTENT_MAX));
  }

  // The pending card a spoken "yes NN" names, in any session.
  findByCode(code) {
    const want = String(code ?? "").trim();
    if (!/^\d{2,3}$/.test(want)) return null;
    return this.list({ status: "pending" }).find((action) => action.confirmCode === want) ?? null;
  }

  // Most recent card that held this spoken code within the retirement window
  // (including expired/approved/denied cards), so confirmSpoken can tell the
  // owner a code expired N minutes ago instead of claiming it never existed.
  findRecentByCode(code, { withinMs = CODE_RETIRE_MS } = {}) {
    const want = String(code ?? "").trim();
    if (!/^\d{2,3}$/.test(want)) return null;
    this._expirePending();
    const cutoff = this.now() - withinMs;
    return this.list().find((action) =>
      action.confirmCode === want
      && (action.status === "pending" || Date.parse(action.createdAt ?? "") >= cutoff)
    ) ?? null;
  }

  // Chat-mode cards this session raised since sinceIso: the ones a bare "yes"
  // can mean.
  chatCandidates(sessionId, sinceIso = null) {
    if (typeof sessionId !== "string" || !sessionId) return [];
    const since = Date.parse(sinceIso ?? "");
    return this.list({ status: "pending" }).filter((action) => action.mode === "chat"
      && action.context?.sessionId === sessionId
      && (!Number.isFinite(since) || Date.parse(action.raisedAt ?? action.createdAt) >= since));
  }

  _newCode(requested) {
    // A code stays retired for a day after its card was made, whatever became
    // of the card: an owner who heard "yes 42" an hour ago must never approve
    // a newer, unrelated card by saying it late.
    const since = this.now() - CODE_RETIRE_MS;
    const taken = new Set([...this.actions.values()]
      .filter((action) => action.status === "pending" || Date.parse(action.createdAt ?? "") >= since)
      .map((action) => action.confirmCode).filter(Boolean));
    if (requested && /^\d{2,3}$/.test(requested) && !taken.has(requested)) return requested;
    // Two digits are easy to say; once most are in use or retired, three.
    const shortTaken = [...taken].filter((code) => code.length === 2).length;
    const [low, high] = shortTaken >= 80 ? [100, 1000] : [10, 100];
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const code = String(this.randomInt(low, high));
      if (!taken.has(code)) return code;
    }
    for (let value = low; value < high; value += 1) if (!taken.has(String(value))) return String(value);
    return null;
  }

  // Synchronously claim a pending action before its side effect is awaited.
  // Dashboard, overlay, and notification approval surfaces can race; checking
  // `status === pending` in each route is not enough because both requests can
  // pass that check before either handler returns. The persisted executing
  // state makes the claim one-shot and fail-closed across a daemon crash.
  claimForExecution(id, { claimedBy = "user" } = {}) {
    this._expirePending();
    const action = this.actions.get(id);
    if (!action || action.status !== "pending") return null;
    const claimedAt = new Date(this.now()).toISOString();
    const executionId = createId("exec");
    action.status = "executing";
    action.claimedAt = claimedAt;
    action.claimedBy = claimedBy;
    action.executionId = executionId;
    this._appendJournal({ op: "claim", id, status: action.status, claimedAt, claimedBy, executionId });
    return { action, executionId };
  }

  decide(id, { decision, decidedBy, result, error, executionId = null }) {
    this._expirePending();
    const action = this.actions.get(id);
    if (!action) return null;
    const finishingClaim = action.status === "executing"
      && typeof executionId === "string"
      && executionId === action.executionId;
    if (action.status !== "pending" && !finishingClaim) return action;
    action.status = decision === "approve" ? "approved" : "denied";
    this.ownerIntents.delete(id);
    action.decidedAt = new Date(this.now()).toISOString();
    action.decidedBy = decidedBy ?? "user";
    if (result !== undefined) action.result = result;
    if (error !== undefined) action.error = error;
    this.actions.set(id, action);
    this._appendJournal({ op: "decide", id, status: action.status, decidedAt: action.decidedAt, decidedBy: action.decidedBy, result, error });
    this._emitResolution(action);
    return action;
  }

  // allowFailedExecution: a scheduled run resumes to report an approved tool
  // that failed (the tool is not rerun). A computer-use resume never does.
  prepareContinuation(id, { requestId, sessionId, resetFailed = false, allowFailedExecution = false } = {}) {
    const action = this.actions.get(id);
    if (!action || action.status !== "approved" || (action.error != null && !allowFailedExecution)) return null;
    if (action.continuation?.status === "delivered") return action.continuation;
    if (action.continuation && !(resetFailed && action.continuation.status === "failed")) {
      return action.continuation;
    }
    const at = new Date(this.now()).toISOString();
    action.continuation = {
      status: "pending",
      requestId: String(requestId ?? `approval_${id}`).slice(0, 240),
      sessionId: String(sessionId ?? action.context?.sessionId ?? "").slice(0, 500),
      attempts: resetFailed ? 0 : Number(action.continuation?.attempts ?? 0),
      updatedAt: at,
      error: null
    };
    this._appendJournal({ op: "continuation", id, continuation: action.continuation });
    return action.continuation;
  }

  claimContinuation(id, { maxAttempts = 5, allowFailedExecution = false } = {}) {
    const action = this.actions.get(id);
    const continuation = action?.continuation;
    if (!action || action.status !== "approved" || (action.error != null && !allowFailedExecution) || !continuation) return null;
    if (!new Set(["pending", "failed"]).has(continuation.status)) return null;
    if (continuation.attempts >= maxAttempts) return null;
    const deliveryId = createId("delivery");
    continuation.status = "delivering";
    continuation.deliveryId = deliveryId;
    continuation.attempts += 1;
    continuation.updatedAt = new Date(this.now()).toISOString();
    continuation.error = null;
    this._appendJournal({ op: "continuation", id, continuation });
    return { action, continuation, deliveryId };
  }

  finishContinuation(id, { deliveryId, delivered, terminal = false, error = null } = {}) {
    const action = this.actions.get(id);
    const continuation = action?.continuation;
    if (!continuation || continuation.status !== "delivering"
        || continuation.deliveryId !== deliveryId) return null;
    continuation.status = delivered ? "delivered" : terminal ? "blocked" : "failed";
    continuation.updatedAt = new Date(this.now()).toISOString();
    continuation.error = delivered ? null : String(error ?? "continuation failed").slice(0, 200);
    delete continuation.deliveryId;
    this._appendJournal({ op: "continuation", id, continuation });
    return continuation;
  }

  // The turn that approved it went on itself (an owner instruction, or the
  // owner's "yes NN" in the chat that asked): nothing to resume, now or
  // after a restart.
  continuationNotNeeded(id) {
    const action = this.actions.get(id);
    if (!action || action.status !== "approved" || action.continuation) return action?.continuation ?? null;
    action.continuation = { status: "not-needed", updatedAt: new Date(this.now()).toISOString() };
    this._appendJournal({ op: "continuation", id, continuation: action.continuation });
    return action.continuation;
  }

  recoverableContinuations({ toolName } = {}) {
    return [...this.actions.values()].filter((action) =>
      action.status === "approved"
      && action.error == null
      // An owner-mode record ran inside the owner's own turn.
      && action.mode !== "owner"
      && (!toolName || action.toolName === toolName)
      && action.context?.sessionId
      && (!action.continuation || ["pending", "failed", "delivering"].includes(action.continuation.status))
    );
  }

  // Persist a snapshot once the journal grows past N entries — keeps
  // replay cost bounded across long uptime.
  snapshot() {
    writeJsonAtomic(path.join(this.dir, "snapshot.json"), {
      version: 1,
      writtenAt: nowIso(),
      actions: [...this.actions.values()]
    });
    // Truncate journal: rename current to .archived-<ts> then start fresh.
    const journalPath = this._journalPath();
    if (fs.existsSync(journalPath)) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      try {
        fs.renameSync(journalPath, path.join(this.dir, `journal.${ts}.archived`));
      } catch { /* ignore */ }
    }
  }

  _journalPath() {
    return path.join(this.dir, "journal.jsonl");
  }

  _loadSnapshot() {
    const snap = readJsonFile(path.join(this.dir, "snapshot.json"), null);
    if (!snap?.actions) return;
    for (const action of snap.actions) {
      this.actions.set(action.id, action);
    }
  }

  _replayJournal() {
    const file = this._journalPath();
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { return; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.op === "enqueue" && event.action) {
        this.actions.set(event.action.id, event.action);
      } else if (event.op === "decide" && event.id) {
        const a = this.actions.get(event.id);
        if (a) {
          a.status = event.status;
          a.decidedAt = event.decidedAt;
          a.decidedBy = event.decidedBy;
          if (event.result !== undefined) a.result = event.result;
          if (event.error !== undefined) a.error = event.error;
        }
      } else if (event.op === "claim" && event.id) {
        const a = this.actions.get(event.id);
        if (a && a.status === "pending") {
          a.status = "executing";
          a.claimedAt = event.claimedAt;
          a.claimedBy = event.claimedBy;
          a.executionId = event.executionId;
        }
      } else if (event.op === "raise" && event.id && typeof event.raisedAt === "string") {
        const a = this.actions.get(event.id);
        if (a) {
          a.raisedAt = event.raisedAt;
          if (typeof event.expiresAt === "string") a.expiresAt = event.expiresAt;
        }
      } else if (event.op === "continuation" && event.id && event.continuation) {
        const a = this.actions.get(event.id);
        if (a) a.continuation = event.continuation;
      }
    }
  }

  _appendJournal(event) {
    appendJsonLine(this._journalPath(), event);
  }

  // Retires one pending card whose context no longer holds, with the reason.
  expire(id, reason) {
    const action = this.actions.get(id);
    if (!action || action.status !== "pending") return null;
    const decidedAt = new Date(this.now()).toISOString();
    action.status = "expired";
    this.ownerIntents.delete(action.id);
    action.decidedAt = decidedAt;
    action.decidedBy = "system";
    action.error = String(reason ?? "Approval expired before it was used.").slice(0, 300);
    this._appendJournal({ op: "decide", id: action.id, status: action.status, decidedAt, decidedBy: action.decidedBy, error: action.error });
    this._emitResolution(action);
    return action;
  }

  _expirePending() {
    const atMs = this.now();
    const decidedAt = new Date(atMs).toISOString();
    const legacyQueueMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
    for (const action of this.actions.values()) {
      if (action.status !== "pending") continue;
      if (action.noClockExpiry === true && !action.expiresAt) continue;
      let expired = false;
      if (action.expiresAt) {
        const expiresAt = Date.parse(action.expiresAt);
        expired = Number.isFinite(expiresAt) && atMs >= expiresAt;
      } else if (action.mode === "queue" || !action.mode) {
        const anchor = Date.parse(action.raisedAt ?? action.createdAt ?? "");
        expired = Number.isFinite(anchor) && (atMs - anchor) >= legacyQueueMaxAgeMs;
      }
      if (!expired) continue;
      action.status = "expired";
      this.ownerIntents.delete(action.id);
      action.decidedAt = decidedAt;
      action.decidedBy = "system";
      action.error = "Approval expired before it was used.";
      this._appendJournal({
        op: "decide",
        id: action.id,
        status: action.status,
        decidedAt,
        decidedBy: action.decidedBy,
        error: action.error
      });
      this._emitResolution(action);
    }
  }

  _recoverInterruptedExecutions() {
    const decidedAt = new Date(this.now()).toISOString();
    for (const action of this.actions.values()) {
      if (action.status !== "executing") continue;
      action.status = "interrupted";
      action.decidedAt = decidedAt;
      action.decidedBy = "system";
      action.error = "Approval execution was interrupted by a daemon restart; request it again before retrying.";
      this._appendJournal({
        op: "decide",
        id: action.id,
        status: action.status,
        decidedAt,
        decidedBy: action.decidedBy,
        error: action.error
      });
      this._emitResolution(action);
    }
  }

  _recoverInterruptedContinuations() {
    for (const action of this.actions.values()) {
      if (action.continuation?.status !== "delivering") continue;
      action.continuation.status = "pending";
      action.continuation.updatedAt = new Date(this.now()).toISOString();
      action.continuation.error = "delivery interrupted by daemon restart";
      delete action.continuation.deliveryId;
      this._appendJournal({ op: "continuation", id: action.id, continuation: action.continuation });
    }
  }

  _emitResolution(action) {
    const payload = {
      id: action.id,
      toolName: action.toolName,
      status: action.status,
      decidedAt: action.decidedAt,
      decidedBy: action.decidedBy,
      error: action.error ?? null,
      // "approved" records the user's decision. It does not, by itself,
      // prove the confirmed handler succeeded. Consumers must use this field
      // before presenting the linked outreach item as acted.
      executionSucceeded: action.status === "approved" && action.error == null
    };
    if (this.events) {
      this.events.emit?.("pending-action-resolved", payload);
    } else {
      this.deferredResolutionEvents.push(payload);
    }
  }
}

// Strip non-serializable bits from the tool-invocation context. We keep
// only fields we know are safe + useful for replaying the action later.
function serializableContext(ctx) {
  if (!ctx) return null;
  return {
    sessionId: ctx.sessionId ?? null,
    ...(typeof ctx.requestId === "string" ? { requestId: ctx.requestId.slice(0, 200) } : {}),
    ...(typeof ctx.sourceNodeId === "string" ? { sourceNodeId: ctx.sourceNodeId.slice(0, 200) } : {}),
    agentId: ctx.agentId ?? null,
    channel: ctx.channel ?? null,
    from: ctx.from ?? null,
    target: ctx.target ?? null,
    origin: ctx.origin === "autopilot" || ctx.origin === "cron" ? ctx.origin : null,
    // Lets an approval resume the scheduled run that raised it.
    ...(typeof ctx.scheduledJobId === "string" ? { scheduledJobId: ctx.scheduledJobId.slice(0, 200) } : {}),
    ...(typeof ctx.scheduledJobName === "string" ? { scheduledJobName: ctx.scheduledJobName.slice(0, 200) } : {}),
    // Server-built record of how the run was allowed to act. A one-shot job
    // is gone by the time its card is approved, so the resume reads it here.
    ...(ctx.ownerSchedule === true ? { ownerSchedule: true } : {}),
    // Audit only: a replayed record is plain data and never owner authority.
    authority: authorityRecord(ctx.__owner),
    // Grading provenance only (ids and numbers, no authority): lets work a
    // replayed tool produces be linked to the turn that asked for it.
    ...(ctx.__signal ? { __signal: signalRecord(ctx.__signal) } : {})
  };
}

const SIGNAL_DIMENSIONS = ["environment", "company", "evidence", "memory", "uncertainty", "risk", "novelty", "repetition"];

function signalRecord(signal) {
  const text = (v, n) => (typeof v === "string" && v ? v.slice(0, n) : null);
  const dims = {};
  for (const key of SIGNAL_DIMENSIONS) {
    const v = signal?.scrutinyDimensions?.[key];
    if (typeof v === "number" && Number.isFinite(v)) dims[key] = v;
  }
  return {
    id: text(signal?.id, 100),
    scrutinyAction: text(signal?.scrutinyAction, 20),
    scrutinyScore: typeof signal?.scrutinyScore === "number" && Number.isFinite(signal.scrutinyScore) ? signal.scrutinyScore : null,
    scrutinyDimensions: Object.keys(dims).length ? dims : null,
    specialistId: text(signal?.specialistId, 100)
  };
}

// Scoped to the originating chat: the same request from two owner chats is
// two cards, each bound to its own chat's context.
export function argsDigest(toolName, args, sessionId = null) {
  let serialized;
  try { serialized = JSON.stringify([toolName, args ?? {}, sessionId ?? null]); } catch { serialized = `${toolName}:${sessionId ?? ""}`; }
  return `chat:${crypto.createHash("sha256").update(serialized).digest("hex").slice(0, 32)}`;
}
