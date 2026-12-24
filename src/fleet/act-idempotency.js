// One owner action, once. A phone or Watch names each card action with an
// idempotency key; a double tap, a retry after a dropped connection, or a
// queued send replayed after reconnecting all carry the same key, and only
// the first one acts. Later ones get the first one's outcome back (marked
// duplicate) or, while it still runs, wait for it. The same key with a
// different action is refused, never run.
//
// Also: the card revision a device shows, so the hub can tell at send time
// whether the decision on screen is still the one open here.
import { createHash } from "node:crypto";
import path from "node:path";
import { readJsonFile, writeJsonAtomic, ensureDir } from "../file-utils.js";

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{8,160}$/;
const KEEP_MS = 48 * 60 * 60 * 1000;
const KEEP_MAX = 500;

export class ActIdempotencyError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "ActIdempotencyError";
    this.code = code;
    this.status = status;
  }
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/// What makes two requests "the same action": the card, the operation, the
/// value, per-question answers and skips. Images count by content.
export function actFingerprint(cardId, body = {}) {
  const items = Array.isArray(body.items)
    ? body.items.map((it) => [String(it?.itemId ?? ""), String(it?.answer ?? "")]).sort((a, b) => a[0].localeCompare(b[0]))
    : null;
  const skip = Array.isArray(body.skip) ? body.skip.map(String).sort() : null;
  const images = Array.isArray(body.images) ? body.images.map((img) => digest(String(img?.data ?? img ?? ""))) : null;
  return digest([String(cardId), String(body.op ?? "primary").toLowerCase(), body.value ?? null, items, skip, images,
    body.confirmed === true, body.clarification ?? null, body.instructions ?? null,
    ...(body.expected?.ordinaryOnly || body.expected?.reviewWaiver
      ? [body.expected.ordinaryOnly, body.expected.reviewWaiver, body.expected.prRef, body.expected.headSha, body.expected.baseRef]
      : [])]);
}

function legacyCardRevision(card, question = null, { headSha = card?.headSha ?? null } = {}) {
  if (!card || typeof card !== "object") return null;
  const action = (a) => (a && typeof a === "object" ? [String(a.op ?? ""), a.value ?? null] : null);
  return digest([
    String(card.id ?? ""),
    card.questionId ?? null,
    question?.createdAt ?? null,
    question?.liveSince ?? null,
    question?.askedHead ?? null,
    card.prRef ?? null,
    headSha ?? null,
    Array.isArray(card.options) ? card.options.map(String) : [],
    action(card.primaryAction),
    action(card.secondaryAction),
    Array.isArray(card.questionItems)
      ? card.questionItems.map((it) => [String(it?.itemId ?? it?.id ?? ""), String(it?.question ?? ""),
        Array.isArray(it?.choices) ? it.choices.map(String) : []])
      : []
  ]).slice(0, 16);
}

/// A stable name for the decision a card asks for. It changes when the
/// decision does (a new ask, other options, another PR head), not when the
/// card's wording is refreshed or its delivery state moves.
export function cardRevision(card, question = null) {
  if (!card || typeof card !== "object") return null;
  const action = (a) => (a && typeof a === "object" ? [String(a.op ?? ""), a.value ?? null] : null);
  const permId = (question?.kind === "prompt" || card.kind === "prompt")
    ? (question?.meta?.paseoPermissionId ?? card.paseoPermissionId ?? null)
    : null;
  return digest([
    String(card.id ?? ""),
    card.questionId ?? null,
    // When the ask was first made, and the PR head it was re-asked at. Not
    // lastAskedAt: every routine scan of an unchanged ask refreshes it.
    question?.createdAt ?? null,
    // A new ask that replaced the open one (same id), or a reopened ask:
    // the store's liveSince moves only then, never on a routine scan.
    question?.liveSince ?? null,
    // A live tool permission prompt is bound to its permission request id, not
    // peripheral PR metadata on the same workspace (which churns on unrelated
    // commits/PR updates and would otherwise cause spurious 409 stale errors).
    ...(permId
      ? ["prompt", String(permId)]
      : [question?.askedHead ?? null, card.prRef ?? null, card.headSha ?? null]),
    // Option order is presentation state. Recommendation highlighting and
    // client refreshes may move the same choices without changing the
    // decision the owner is approving.
    Array.isArray(card.options) ? card.options.map(String).sort() : [],
    action(card.primaryAction),
    action(card.secondaryAction),
    // Each question's id, wording and choices; never its answer state.
    Array.isArray(card.questionItems)
      ? card.questionItems.map((it) => [String(it?.itemId ?? it?.id ?? ""), String(it?.question ?? ""),
        Array.isArray(it?.choices) ? it.choices.map(String).sort() : []])
      : []
  ]).slice(0, 16);
}

/// `state` with each card's `revision`. Returns a shallow copy; never mutates.
export function withCardRevisions(state) {
  if (!state || typeof state !== "object" || !Array.isArray(state.cards)) return state;
  const questions = new Map((Array.isArray(state.questions) ? state.questions : []).filter((q) => q?.id).map((q) => [q.id, q]));
  return {
    ...state,
    cards: state.cards.map((card) => (card && typeof card === "object"
      ? { ...card, revision: cardRevision(card, questions.get(card.questionId ?? card.id) ?? null) }
      : card))
  };
}

/// Whether the decision a device showed (`expected`) is still the one open.
/// Returns null when it is, else { reason, detail }:
///   - resolved: no open card or question by that id any more;
///   - answered: the per-question items sent are already delivered;
///   - superseded: the card asks something else now (a new ask, other
///     options, a new PR head).
export function staleReason(state, cardId, expected = null, { op = null, value = null } = {}) {
  if (!expected || typeof expected !== "object") return null;
  const cards = Array.isArray(state?.cards) ? state.cards : [];
  const card = cards.find((c) => c && (c.id === cardId || c.questionId === cardId)) ?? null;
  if (!card) {
    return { reason: "resolved", detail: "This decision was already answered or resolved. Nothing was sent." };
  }
  const questions = Array.isArray(state?.questions) ? state.questions : [];
  const question = questions.find((q) => q?.id === (card.questionId ?? card.id)) ?? null;
  if (question && question.status && question.status !== "open") {
    return { reason: "resolved", detail: "This decision was already answered or resolved. Nothing was sent." };
  }
  const normalizedOp = String(op ?? "").trim().toLowerCase();
  const resolvedAction = normalizedOp === "secondary"
    ? card.secondaryAction
    : normalizedOp === "primary"
      ? card.primaryAction
      : null;
  const effectiveOp = (normalizedOp === "primary" || normalizedOp === "secondary")
    ? String(resolvedAction?.op ?? normalizedOp).trim().toLowerCase()
    : normalizedOp;
  const effectiveValue = value ?? resolvedAction?.value ?? null;
  // Non-destructive UI controls (Later/snooze, Dismiss, Open chat) remain valid
  // as long as the card/question itself is still open.
  if (["defer", "dismiss", "open_chat"].includes(effectiveOp)) {
    return null;
  }
  const permId = (question?.kind === "prompt" || card.kind === "prompt")
    ? (question?.meta?.paseoPermissionId ?? card.paseoPermissionId ?? null)
    : null;
  if (permId) {
    if (typeof expected.paseoPermissionId === "string" && expected.paseoPermissionId && expected.paseoPermissionId !== String(permId)) {
      return { reason: "superseded", detail: "This permission prompt was replaced by a newer request. Nothing was sent; review the current one." };
    }
    if (typeof expected.revision === "string" && expected.revision) {
      // Accept both the v0.0.108+ permission-bound revision AND the pre-v0.0.108
      // legacy revision (when an older paired hub recomputes withCardRevisions
      // over a newer worker's state). Any genuine change to id/createdAt/liveSince/
      // options/actions still fails both hashes and returns superseded.
      const validRevisions = new Set([
        cardRevision(card, question),
        legacyCardRevision(card, question),
        ...(typeof expected.headSha === "string" && expected.headSha
          ? [legacyCardRevision(card, question, { headSha: expected.headSha })]
          : [])
      ]);
      if (!validRevisions.has(expected.revision)) {
        return { reason: "superseded", detail: "This decision changed since it was shown. Nothing was sent; review the current one." };
      }
    }
    // Live tool permission prompts are bound to their Paseo permission id
    // (hashed into cardRevision), never peripheral PR head changes on the same workspace.
    return null;
  }
  if (typeof expected.revision === "string" && expected.revision && expected.revision !== cardRevision(card, question)) {
    return { reason: "superseded", detail: "This decision changed since it was shown. Nothing was sent; review the current one." };
  }
  if (typeof expected.headSha === "string" && expected.headSha && card.headSha
      && !String(card.headSha).startsWith(expected.headSha.slice(0, 7)) && !expected.headSha.startsWith(String(card.headSha).slice(0, 7))) {
    return { reason: "superseded", detail: `The pull request moved to a new head (${String(card.headSha).slice(0, 7)}). Nothing was sent; review it again.` };
  }
  if (Array.isArray(expected.itemIds) && expected.itemIds.length && Array.isArray(card.questionItems)) {
    // Delivered, or queued for an agent that is busy: either way the answer
    // is already on its way and must not be sent twice.
    const done = new Set(card.questionItems.filter((it) => ["delivered", "queued"].includes(String(it?.state?.status ?? "")))
      .map((it) => String(it?.itemId ?? it?.id ?? "")));
    const already = expected.itemIds.map(String).filter((id) => done.has(id));
    if (already.length && already.length === expected.itemIds.length) {
      return { reason: "answered", detail: "Those questions were already answered. Nothing was sent." };
    }
  }
  return null;
}

/// What a key replays as when its send was cut off by a hub restart.
export const PENDING_BODY = Object.freeze({
  result: {
    ok: false, kind: "unconfirmed", status: "unconfirmed", outcome: "ambiguous",
    detail: "This was sent, but OpenAGI restarted before it answered. It may have gone through; check before sending it again."
  }
});

/// A card-act result that is known not to have acted: refused, or blocked
/// with nothing sent. An error whose effect is unknown, or an ambiguous or
/// queued delivery, may have acted and is never in this set.
export function definitelyNotActed(result) {
  if (!result || typeof result !== "object") return false;
  // Only an explicit refusal: anything else that failed (a blocked merge, a
  // timeout the computer acknowledged) may have acted and keeps its key.
  return (result.outcome ?? result.delivery?.outcome ?? null) === "refused";
}

/// Remembers each keyed card action and its outcome on disk, so a retry
/// after a hub restart is still one action.
export class ActIdempotency {
  constructor({ dataDir = null, now = () => Date.now() } = {}) {
    this.file = dataDir ? path.join(dataDir, "fleet", "card-act-idempotency.json") : null;
    this.now = now;
    this.entries = new Map();
    this.running = new Map();
    // Keys this instance set or dropped since its last save. Another route
    // over the same file (a fleet computer's HTTP route and its capability)
    // keeps its own instance: each save writes only its own changes over
    // what is on disk, so neither erases the other's keys.
    this.changed = new Set();
  }

  readDisk() {
    const disk = new Map();
    if (!this.file) return disk;
    const raw = readJsonFile(this.file, null);
    for (const entry of Array.isArray(raw?.entries) ? raw.entries : []) {
      if (entry && typeof entry.key === "string" && typeof entry.fingerprint === "string") disk.set(entry.key, entry);
    }
    return disk;
  }

  /// Takes in what other instances recorded, keeping this one's unsaved
  /// changes and its runs in flight.
  load() {
    if (!this.file) return;
    const disk = this.readDisk();
    for (const key of [...this.entries.keys()]) {
      if (!disk.has(key) && !this.changed.has(key) && !this.running.has(key)) this.entries.delete(key);
    }
    for (const [key, entry] of disk) {
      if (!this.changed.has(key) && !this.running.has(key)) this.entries.set(key, entry);
    }
    this.prune();
  }

  prune() {
    const cutoff = this.now() - KEEP_MS;
    for (const [key, entry] of this.entries) if (!(Date.parse(entry.at) >= cutoff)) this.entries.delete(key);
    while (this.entries.size > KEEP_MAX) this.entries.delete(this.entries.keys().next().value);
  }

  set(key, entry) {
    this.entries.set(key, entry);
    this.changed.add(key);
  }

  drop(key) {
    this.entries.delete(key);
    this.changed.add(key);
  }

  save() {
    if (!this.file) { this.changed.clear(); return; }
    try {
      const merged = this.readDisk();
      for (const key of this.changed) {
        if (this.entries.has(key)) merged.set(key, this.entries.get(key));
        else merged.delete(key);
      }
      this.entries = merged;
      this.prune();
      ensureDir(path.dirname(this.file));
      writeJsonAtomic(this.file, { version: 1, entries: [...this.entries.values()] });
      this.changed.clear();
    } catch { /* the in-memory record still dedupes this process */ }
  }

  /// Runs `act` once per key. `act` returns { status, body }.
  async run(key, fingerprint, act) {
    this.load();
    const conflict = () => new ActIdempotencyError("idempotency_conflict", 409, "This action id already belongs to a different action. Nothing was sent.");
    const inFlight = this.running.get(key);
    if (inFlight) {
      if (inFlight.fingerprint !== fingerprint) throw conflict();
      const response = await inFlight.promise;
      return { status: response.status, body: { ...response.body, duplicate: true } };
    }
    const known = this.entries.get(key);
    if (known) {
      if (known.fingerprint !== fingerprint) throw conflict();
      // A pending record no run owns: the hub stopped after sending it and
      // before the answer. It may have gone through, so it is never re-run.
      return { status: known.status, body: { ...(known.pending ? PENDING_BODY : known.body), duplicate: true } };
    }
    // On disk before anything is sent, so a restart mid-send cannot run it
    // a second time.
    this.set(key, { key, fingerprint, at: new Date(this.now()).toISOString(), status: 200, pending: true });
    this.prune();
    this.save();
    const promise = (async () => act())();
    this.running.set(key, { fingerprint, promise });
    let settled = false;
    try {
      const response = await promise;
      settled = true;
      // Kept: what acted, or may have. Dropped: a refusal before acting
      // (stale, bad input) or a result known not to have acted, so the same
      // key can try again.
      if (response && response.status === 200 && !definitelyNotActed(response.body?.result)) {
        const { state: _state, ...body } = response.body ?? {};
        this.set(key, { key, fingerprint, at: new Date(this.now()).toISOString(), status: response.status, body });
      } else {
        this.drop(key);
      }
      this.save();
      return response;
    } finally {
      // A throw (effect unknown) leaves the pending record: never re-run.
      this.running.delete(key);
      if (!settled) this.save();
    }
  }
}
