// One queue per shared device conversation, owned by the hub.
//
// Every message a paired phone or the owner's Mac sends to a shared thread
// with its own turn id (requestId) lands here first, whether it arrived on
// POST /message (streamed) or POST /conversations/:thread/queue (queued from
// a busy client). The hub runs them one at a time, in arrival order, so:
//
// - every device sees the same queue, in the same order, with who sent what;
// - a normal send waits for the turn ahead of it, whichever device sent that;
// - a resend of the same id never queues or runs twice, and a different
//   message never replaces another (an id reused for different text is a
//   conflict, not an overwrite);
// - any device can edit, remove or send-now an item, with a revision check so
//   a stale edit is refused rather than silently winning;
// - the queue is durable: items not yet started survive a hub restart and run
//   afterwards, with the authority of the device that sent them.
//
// An item being edited is held (a renewable lease): the queue waits at it, so
// the old text never runs and nothing passes it. A lease that is not renewed
// lapses, so a device that went away cannot block the queue for long.
//
// Turns run through LiveTurns, so streaming, attach-after-reconnect, replay
// and interrupt (message-turns.js) work exactly as for any named turn.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonAtomic } from "./file-utils.js";
import { STOPPED_TEXT } from "./message-turns.js";

const UNPAIRED_TEXT = "The device that sent this is no longer paired.";

export const QUEUE_LIMIT = 50;
export const HOLD_MS = 90_000;
const TOMBSTONE_LIMIT = 200;
const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
const TEXT_LIMIT = 64 * 1024;

export class QueueError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

const fail = (code, status, message, extra) => new QueueError(code, status, message, extra);
const fileName = (sessionId) => `${crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`;

// What makes two submissions "the same message": a retry of the same id with
// this digest attaches to it; the same id with another digest is refused.
// A focused coding thread joins the digest only when present, so a message
// queued before threads could be focused keeps the digest it was stored with.
export function submissionDigest({ text, attachments = [], focusedCardId = null, focusedThreadKey = null, replySpans = null }) {
  const pictures = (attachments ?? []).map((image) => crypto.createHash("sha256").update(String(image?.data ?? "")).digest("hex"));
  const parts = [String(text ?? ""), pictures, focusedCardId ?? null];
  if (focusedThreadKey) parts.push(focusedThreadKey);
  if (Array.isArray(replySpans) && replySpans.length > 0) {
    parts.push({
      replySpans: replySpans.map((s) => ({
        messageId: s?.messageId ?? null,
        itemNumber: s?.itemNumber ?? null,
        text: s?.text ?? "",
        answer: s?.answer ?? null,
        questionId: s?.questionId ?? null,
        itemId: s?.itemId ?? null
      }))
    });
  }
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export class ConversationQueue {
  // startTurn(item, hooks) runs one item's turn (AgentHost via channels) with
  // the sender's authority and returns its promise. mintPrincipal(spec)
  // rebuilds that authority, or returns null when the sender is no longer
  // allowed (checked again at restore, and by startTurn when it runs).
  constructor({ dir, liveTurns, startTurn, onIntake = null, mintPrincipal = () => null, onChange = () => {}, now = () => Date.now(), holdMs = HOLD_MS, saveRetryMs = 1_000, maxParallel = 1, isParallelSession = null, classifyParallel = null }) {
    this.holdMs = holdMs;
    this.saveRetryMs = saveRetryMs;
    this.saveRetries = new Map();
    this.dir = dir;
    this.liveTurns = liveTurns;
    this.startTurn = startTurn;
    this.onIntake = onIntake;
    this.mintPrincipal = mintPrincipal;
    this.onChange = onChange;
    this.now = now;
    this.maxParallel = Math.max(1, Number(maxParallel) || 1);
    this.isParallelSession = typeof isParallelSession === "function" ? isParallelSession : null;
    this.classifyParallel = typeof classifyParallel === "function" ? classifyParallel : null;
    this.sessions = new Map();
    this.timers = new Map();
    if (dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  parallelLimitFor(sessionId) {
    if (this.maxParallel <= 1) return 1;
    if (this.isParallelSession && !this.isParallelSession(sessionId)) return 1;
    return this.maxParallel;
  }

  // Loads every saved queue and starts what was waiting. An item that was
  // already running when the hub stopped is not run again: its own records
  // (or their absence) say how it ended.
  restore({ onInterrupted } = {}) {
    if (!this.dir) return;
    for (const name of fs.readdirSync(this.dir).filter((entry) => entry.endsWith(".json"))) {
      const saved = readJsonFile(path.join(this.dir, name), null);
      if (!saved?.sessionId || !Array.isArray(saved.items)) continue;
      const state = this.session(saved.sessionId);
      state.revision = Number(saved.revision) || 0;
      state.tombstones = Array.isArray(saved.tombstones) ? saved.tombstones : [];
      for (const item of saved.items) {
        // Already inside AgentHost when the hub stopped: its own records (or
        // their absence) say how it ended, so it is not run again. One that
        // was dispatched but still waiting behind another turn never began,
        // so it waits again.
        if (item.state === "running" && item.started) {
          // Never replay an operation whose side effects are unknown. Let
          // the transcript owner reconcile its durable request ID instead.
          onInterrupted?.(saved.sessionId, item.requestId);
          continue;
        }
        const principal = this.mintPrincipal(item.principal);
        if (!principal && item.principal) {
          this.tombstone(state, item.requestId, "not_run", UNPAIRED_TEXT);
          continue;
        }
        state.items.push({ ...item, state: "queued", started: false, lane: null, waitReason: null });
      }
      state.revision += 1;
      this.save(saved.sessionId);
      for (const item of state.items) this.track(saved.sessionId, item);
      this.dispatch(saved.sessionId);
    }
  }

  session(sessionId) {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { items: [], running: null, runningIds: new Set(), evaluatingIds: new Set(), revision: 0, tombstones: [], waiters: new Map() };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  find(sessionId, requestId) {
    return this.sessions.get(sessionId)?.items.find((item) => item.requestId === requestId) ?? null;
  }

  // How a removed, stopped-before-running or not-run item ended, so a resend
  // of its id never brings it back.
  tombstoneFor(sessionId, requestId) {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    const cutoff = this.now() - TOMBSTONE_TTL_MS;
    state.tombstones = state.tombstones.filter((entry) => entry.at >= cutoff);
    return state.tombstones.find((entry) => entry.requestId === requestId) ?? null;
  }

  tombstone(state, requestId, outcome, message) {
    state.tombstones = [...state.tombstones.filter((entry) => entry.requestId !== requestId),
      { requestId, outcome, message, at: this.now() }].slice(-TOMBSTONE_LIMIT);
  }

  // Adds one message. A resend of a queued or running id returns that item
  // (same digest) or is refused (different digest). Returns the LiveTurns
  // turn that runs it.
  submit(item) {
    const { sessionId, requestId } = item;
    const state = this.session(sessionId);
    const existing = this.find(sessionId, requestId);
    if (existing) {
      if (existing.digest !== item.digest) throw fail("request_conflict", 409, "This message id already belongs to a different message.");
      return {
        turn: this.liveTurns.get(sessionId, requestId),
        item: existing,
        duplicate: true,
        parallel: existing.state === "running" && existing.lane === "parallel"
      };
    }
    if (state.items.length >= QUEUE_LIMIT) throw fail("queue_full", 429, `This conversation already has ${QUEUE_LIMIT} waiting messages.`);
    const at = new Date(this.now()).toISOString();
    const entry = {
      requestId, sessionId, thread: item.thread, conversationId: item.conversationId ?? "main",
      text: String(item.text), body: item.body, digest: item.digest, source: item.source,
      principal: item.principalSpec ?? null,
      forceParallel: item.parallel === true,
      disableParallel: item.parallel === false,
      state: "queued", hold: null, revision: 1, createdAt: at, updatedAt: at
    };
    // Acknowledged only once it is on disk: if it can't be saved, it is not
    // queued at all (no copy left in memory to run unannounced).
    state.items.push(entry);
    state.revision += 1;
    try {
      this.persist(sessionId);
    } catch {
      state.items.splice(state.items.indexOf(entry), 1);
      state.revision -= 1;
      throw fail("queue_unavailable", 503, "The hub couldn't save this message, so it was not queued. Try again.");
    }
    this.notify(sessionId);
    const turn = this.track(sessionId, entry);
    this.dispatch(sessionId);
    if (entry.forceParallel && entry.state === "queued" && this.parallelLimitFor(sessionId) > 1 && !entry.waitReason) {
      entry.waitReason = "Waiting for an open parallel lane.";
      this.changed(sessionId);
    }
    return {
      turn,
      item: entry,
      duplicate: false,
      parallel: entry.state === "running" && entry.lane === "parallel"
    };
  }

  // Registers the item's turn. It waits for its slot, then runs the item's
  // current text; interrupting it while it waits ends it without running.
  track(sessionId, entry) {
    this.onIntake?.(entry);
    const turn = this.liveTurns.run(sessionId, entry.requestId, async (hooks) => {
      await this.slot(sessionId, entry.requestId, hooks.signal);
      const current = this.find(sessionId, entry.requestId) ?? entry;
      // AgentHost reports progress first thing when the turn really begins
      // (it may still wait behind a turn sent without a requestId). Only
      // from then on is the item recorded as started.
      const onProgress = (data) => {
        if (!current.started && this.find(sessionId, entry.requestId) === current) {
          current.started = true;
          this.save(sessionId);
        }
        hooks.onProgress?.(data);
      };
      return this.startTurn(current, { ...hooks, onProgress, parallel: current.lane === "parallel" });
    });
    turn.promise.then(() => this.settled(sessionId, entry.requestId, "complete"),
      (error) => this.settled(sessionId, entry.requestId, error?.code === "OWNER_INTERRUPTED" ? "stopped"
        : error?.code === "QUEUE_REMOVED" ? "removed" : error?.code === "SENDER_UNPAIRED" ? "not_run" : "failed"));
    return turn;
  }

  slot(sessionId, requestId, signal) {
    const state = this.session(sessionId);
    if (state.running === requestId || state.runningIds.has(requestId)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => { state.waiters.delete(requestId); reject(signal.reason); };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      state.waiters.set(requestId, {
        go: () => { signal?.removeEventListener("abort", onAbort); resolve(); },
        drop: (error) => { signal?.removeEventListener("abort", onAbort); reject(error); }
      });
    });
  }

  startItem(sessionId, state, item, lane = "primary") {
    item.state = "running";
    item.lane = lane;
    item.hold = null;
    item.waitReason = null;
    item.updatedAt = new Date(this.now()).toISOString();
    // Keep all running items grouped at the front in launch order.
    const idx = state.items.indexOf(item);
    if (idx >= 0) {
      state.items.splice(idx, 1);
      let insertAt = 0;
      while (insertAt < state.items.length && state.items[insertAt].state === "running") insertAt += 1;
      state.items.splice(insertAt, 0, item);
    }
    if (!state.running) state.running = item.requestId;
    state.runningIds.add(item.requestId);
    this.changed(sessionId);
    const waiter = state.waiters.get(item.requestId);
    state.waiters.delete(item.requestId);
    waiter?.go();
  }

  // Starts the primary item when nothing is running, and optionally launches
  // independent queued items in parallel lanes when `classifyParallel` approves
  // or the owner explicitly requested `runInParallel`.
  dispatch(sessionId) {
    const state = this.session(sessionId);
    if (!state.running) {
      const head = state.items.find((entry) => entry.state !== "running");
      if (!head) return;
      if (this.isHeld(head)) {
        this.armHoldTimer(sessionId, head);
        return;
      }
      this.startItem(sessionId, state, head, "primary");
    }
    const limit = this.parallelLimitFor(sessionId);
    if (limit <= 1 || state.runningIds.size >= limit) return;
    const runningItems = state.items.filter((entry) => entry.state === "running");
    if (runningItems.length === 0) return;
    const runningSig = runningItems.map((entry) => entry.requestId).sort().join(",");
    for (const candidate of [...state.items]) {
      if (state.runningIds.size >= limit) break;
      if (candidate.state === "running") continue;
      if (this.isHeld(candidate)) continue;
      if (candidate.forceParallel === true) {
        this.startItem(sessionId, state, candidate, "parallel");
        continue;
      }
      if (candidate.disableParallel === true) continue;
      if (!this.classifyParallel) continue;
      if (state.evaluatingIds.has(candidate.requestId)) continue;
      if (candidate.parallelDecision?.evaluatedFor === runningSig) {
        if (candidate.parallelDecision.parallel === true) {
          this.startItem(sessionId, state, candidate, "parallel");
        }
        continue;
      }
      state.evaluatingIds.add(candidate.requestId);
      const reqId = candidate.requestId;
      const candidateInfo = {
        requestId: reqId,
        text: candidate.text,
        attachmentCount: candidate.body?.attachments?.length ?? 0,
        focusedCardId: candidate.body?.metadata?.focusedCardId ?? null,
        focusedThreadKey: candidate.body?.metadata?.focusedThreadKey ?? null
      };
      const activeInfo = runningItems.map((r) => ({
        requestId: r.requestId,
        text: r.text,
        focusedCardId: r.body?.metadata?.focusedCardId ?? null,
        focusedThreadKey: r.body?.metadata?.focusedThreadKey ?? null
      }));
      Promise.resolve()
        .then(() => this.classifyParallel({ sessionId, candidate: candidateInfo, running: activeInfo }))
        .then((verdict) => {
          state.evaluatingIds.delete(reqId);
          const liveItem = this.find(sessionId, reqId);
          if (!liveItem || liveItem.state !== "queued" || this.isHeld(liveItem)) return;
          const canParallel = verdict?.parallel === true;
          const reason = typeof verdict?.reason === "string" && verdict.reason.trim() ? verdict.reason.trim().slice(0, 140) : null;
          liveItem.parallelDecision = { evaluatedFor: runningSig, parallel: canParallel, reason };
          if (canParallel && state.runningIds.size < this.parallelLimitFor(sessionId)) {
            this.startItem(sessionId, state, liveItem, "parallel");
          } else if (liveItem.waitReason !== reason) {
            liveItem.waitReason = reason;
            this.changed(sessionId);
          }
          this.dispatch(sessionId);
        })
        .catch(() => {
          state.evaluatingIds.delete(reqId);
          const liveItem = this.find(sessionId, reqId);
          if (liveItem && liveItem.state === "queued") {
            liveItem.parallelDecision = { evaluatedFor: runningSig, parallel: false, reason: null };
          }
        });
    }
  }

  settled(sessionId, requestId, outcome) {
    const state = this.session(sessionId);
    const index = state.items.findIndex((item) => item.requestId === requestId);
    if (index >= 0) {
      // Stopped before AgentHost began it (still waiting, even if already
      // dispatched behind a turn sent without a requestId): it has no records,
      // so the stop is remembered here, durably, for resends and recovery.
      const began = state.items[index].started === true;
      state.items.splice(index, 1);
      if (!began && outcome === "stopped") this.tombstone(state, requestId, "stopped", STOPPED_TEXT);
      // Its sender was no longer allowed when its turn came (checked as it
      // starts): like a revoked sender found at restore, it is remembered,
      // so a resend after re-pairing replays this instead of running it.
      if (!began && outcome === "not_run") this.tombstone(state, requestId, "not_run", UNPAIRED_TEXT);
    }
    state.runningIds.delete(requestId);
    state.evaluatingIds.delete(requestId);
    if (state.running === requestId) {
      const nextRunning = state.items.find((entry) => entry.state === "running");
      state.running = nextRunning?.requestId ?? null;
    }
    // Re-evaluate queued items against the updated running set.
    for (const item of state.items) {
      if (item.state === "queued") delete item.parallelDecision;
    }
    this.changed(sessionId);
    this.dispatch(sessionId);
  }

  isHeld(item) {
    return Boolean(item.hold && item.hold.until > this.now());
  }

  armHoldTimer(sessionId, item) {
    clearTimeout(this.timers.get(sessionId));
    const timer = setTimeout(() => { this.timers.delete(sessionId); this.dispatch(sessionId); }, Math.max(0, item.hold.until - this.now()) + 5);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  editable(sessionId, requestId, actor, baseRevision) {
    const item = this.find(sessionId, requestId);
    if (!item) {
      const gone = this.tombstoneFor(sessionId, requestId);
      throw fail(gone ? "already_removed" : "already_sent", 409, gone ? "That message was already removed." : "That message was already sent, so it can't be changed.");
    }
    if (item.state === "running") throw fail("already_sent", 409, "That message is already running, so it can't be changed.", { item: this.project(sessionId, item) });
    if (this.isHeld(item) && item.hold.key !== actor.key) {
      throw fail("held", 409, `${item.hold.name} is editing that message.`, { item: this.project(sessionId, item) });
    }
    if (baseRevision !== undefined && baseRevision !== null && Number(baseRevision) !== item.revision) {
      throw fail("conflict", 409, "That message changed on another device. Review it and try again.", { item: this.project(sessionId, item) });
    }
    return item;
  }

  // Edit: hold (open the editor), change the text (Save), release (Cancel).
  // Text needs the revision the editor started from.
  update(sessionId, requestId, actor, { text, hold, baseRevision, replySpans } = {}) {
    if ((text !== undefined || replySpans !== undefined) && (baseRevision === undefined || baseRevision === null)) {
      throw fail("revision_required", 400, "Send the revision you edited (baseRevision).");
    }
    const item = this.editable(sessionId, requestId, actor, (text !== undefined || replySpans !== undefined) ? baseRevision : undefined);
    let mutated = false;
    if (text !== undefined) {
      const trimmed = String(text).trim();
      if ((!trimmed && !(item.body?.attachments?.length)) || trimmed.includes("\0") || Buffer.byteLength(trimmed, "utf8") > TEXT_LIMIT) {
        throw fail("invalid_text", 400, "A queued message needs text (at most 64 KiB). Remove it instead.");
      }
      const effective = trimmed || "Please describe the attached images.";
      item.text = effective;
      item.body = { ...item.body, text: effective };
      mutated = true;
    }
    if (replySpans !== undefined) {
      const nextMeta = { ...(item.body?.metadata ?? {}) };
      if (Array.isArray(replySpans) && replySpans.length > 0) nextMeta.replySpans = replySpans;
      else delete nextMeta.replySpans;
      item.body = { ...item.body, metadata: nextMeta };
      mutated = true;
    }
    if (mutated) {
      item.editedAt = new Date(this.now()).toISOString();
      item.revision += 1;
    }
    if (hold === true) item.hold = { key: actor.key, name: actor.name, until: this.now() + this.holdMs };
    else if (hold === false || mutated) item.hold = null;
    item.updatedAt = new Date(this.now()).toISOString();
    this.changed(sessionId);
    if (text !== undefined) this.onIntake?.(item);
    this.dispatch(sessionId);
    return this.project(sessionId, item);
  }

  remove(sessionId, requestId, actor, { baseRevision } = {}) {
    const item = this.editable(sessionId, requestId, actor, baseRevision);
    const state = this.session(sessionId);
    this.tombstone(state, requestId, "removed", `Removed from the queue by ${actor.name}.`);
    const waiter = state.waiters.get(requestId);
    state.waiters.delete(requestId);
    state.items = state.items.filter((entry) => entry !== item);
    this.changed(sessionId);
    const removed = new Error(`Removed from the queue by ${actor.name}.`);
    removed.code = "QUEUE_REMOVED";
    waiter?.drop(removed);
    this.dispatch(sessionId);
    return { removed: requestId };
  }

  // Moves one waiting item to the front (right after any running items).
  // Returns the primary running item's id, if any, for the caller to interrupt.
  moveToFront(sessionId, requestId, actor) {
    const item = this.editable(sessionId, requestId, actor);
    const state = this.session(sessionId);
    state.items = state.items.filter((entry) => entry !== item);
    let insertAt = 0;
    while (insertAt < state.items.length && state.items[insertAt].state === "running") insertAt += 1;
    state.items.splice(insertAt, 0, item);
    item.updatedAt = new Date(this.now()).toISOString();
    this.changed(sessionId);
    return { running: state.running, item: this.project(sessionId, item) };
  }

  // Starts one queued item immediately in a parallel lane without interrupting
  // the currently running turn.
  runInParallel(sessionId, requestId, actor, { alreadySent = false } = {}) {
    if (this.isParallelSession && !this.isParallelSession(sessionId)) {
      throw fail("parallel_not_supported", 400, "Parallel lanes are only supported on Supervisor conversations.", { requestId });
    }
    const item = this.find(sessionId, requestId);
    if (!item) {
      const gone = this.tombstoneFor(sessionId, requestId);
      if (gone) {
        throw fail("already_removed", 409, "That message was already removed.", { requestId });
      }
      if (alreadySent) {
        throw fail("already_sent", 409, "That message was already sent.", { requestId });
      }
      throw fail("queue_item_not_found", 404, "That queued message was not found.", { requestId });
    }
    if (item.state === "running") {
      throw fail("already_running", 409, "That message is already running.", {
        requestId,
        item: this.project(sessionId, item, actor?.key ?? null)
      });
    }
    if (this.isHeld(item) && item.hold.key !== actor?.key) {
      throw fail("held", 409, `${item.hold.name} is editing that message.`, {
        requestId,
        item: this.project(sessionId, item, actor?.key ?? null)
      });
    }
    const state = this.session(sessionId);
    const maxAllowed = this.parallelLimitFor(sessionId);
    if (state.runningIds.size >= maxAllowed) {
      throw fail(
        "parallel_limit_reached",
        429,
        `Up to ${maxAllowed} turns can run in parallel. Wait for one to finish or use Send now.`,
        { requestId, maxParallel: maxAllowed, activeParallel: state.runningIds.size }
      );
    }
    item.forceParallel = true;
    item.disableParallel = false;
    item.hold = null;
    item.waitReason = null;
    const lane = state.running ? "parallel" : "primary";
    this.startItem(sessionId, state, item, lane);
    return this.project(sessionId, item, actor?.key ?? null);
  }

  changed(sessionId) {
    const state = this.session(sessionId);
    state.revision += 1;
    this.save(sessionId);
    this.notify(sessionId);
  }

  // Saves a change already made (a dispatch, a finished turn, an edit). If
  // the disk refuses, the queue keeps running from memory and the save is
  // retried, backing off, until it lands: a transient storage error never
  // leaves an item marked running with no turn, stranding the conversation.
  // (A new message is different: submit() saves it before acknowledging it.)
  save(sessionId) {
    try {
      this.persist(sessionId);
      clearTimeout(this.saveRetries.get(sessionId));
      this.saveRetries.delete(sessionId);
    } catch {
      if (!this.saveRetries.has(sessionId)) this.retrySave(sessionId, this.saveRetryMs);
    }
  }

  retrySave(sessionId, delay) {
    const timer = setTimeout(() => {
      try {
        this.persist(sessionId);
        this.saveRetries.delete(sessionId);
      } catch {
        this.retrySave(sessionId, Math.min(delay * 2, 30_000));
      }
    }, delay);
    timer.unref?.();
    this.saveRetries.set(sessionId, timer);
  }

  notify(sessionId) {
    const state = this.session(sessionId);
    try { this.onChange({ sessionId, revision: state.revision }); } catch { /* notification is best-effort */ }
  }

  persist(sessionId) {
    if (!this.dir) return;
    const state = this.session(sessionId);
    writeJsonAtomic(path.join(this.dir, fileName(sessionId)), { sessionId, revision: state.revision, items: state.items, tombstones: state.tombstones });
  }

  project(sessionId, item, actorKey = null) {
    const state = this.session(sessionId);
    return {
      requestId: item.requestId,
      // The whole text (at most 64 KiB): clients edit what they are given,
      // so a shortened copy would be saved back shortened.
      text: item.text,
      attachmentCount: item.body?.attachments?.length ?? 0,
      ...(Array.isArray(item.body?.metadata?.replySpans) && item.body.metadata.replySpans.length > 0
        ? { replySpans: item.body.metadata.replySpans } : {}),
      source: { device: item.source?.device ?? null, name: item.source?.name ?? null, nodeId: item.source?.nodeId ?? null },
      ...(actorKey ? { mine: item.source?.key === actorKey } : {}),
      state: item.state === "running" ? "running" : this.isHeld(item) ? "held" : "queued",
      ...(item.state === "running" && item.lane ? { lane: item.lane } : {}),
      ...(item.state !== "running" && typeof item.waitReason === "string" && item.waitReason ? { waitReason: item.waitReason } : {}),
      ...(this.isHeld(item) && item.state !== "running" ? {
        heldBy: item.hold.name, heldUntil: new Date(item.hold.until).toISOString(),
        ...(actorKey ? { heldByMe: item.hold.key === actorKey } : {})
      } : {}),
      position: state.items.indexOf(item),
      revision: item.revision,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt
    };
  }

  // What every device shows. Running item first, then the waiting ones.
  // `ended`: recent messages that left the queue without running (removed,
  // stopped before they began, or not run), so a device that lost its stream
  // can settle its "still working" line; they have no history records.
  snapshot(sessionId, actorKey = null) {
    const state = this.sessions.get(sessionId);
    if (!state) return { revision: 0, items: [], ended: [] };
    const cutoff = this.now() - TOMBSTONE_TTL_MS;
    const ended = state.tombstones.filter((entry) => entry.at >= cutoff).slice(-20)
      .map(({ requestId, outcome, message }) => ({ requestId, outcome, message }));
    return { revision: state.revision, items: state.items.map((item) => this.project(sessionId, item, actorKey)), ended };
  }

  close() {
    for (const timer of this.saveRetries.values()) clearTimeout(timer);
    this.saveRetries.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
