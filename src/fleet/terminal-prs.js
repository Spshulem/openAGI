// Verified terminal PR outcomes, kept across restarts (the fleet store) and
// across every path that learns one: the scan's poll, an owner merge's own
// GitHub answer (live action), and a pushed event or mirrored state. A
// late or out-of-order read can never undo one:
// - MERGED is final. No later OPEN read (a snapshot fetched before the merge
//   that arrives after it) brings a merge card back.
// - CLOSED holds against any read GitHub made before the close. Only a read
//   whose own updatedAt is after the close (a reopen) lifts it.
// A merge's normal preflight is not read from here: it always asks GitHub.
import { parsePrRef, prRefKey } from "./contracts.js";

export const TERMINAL_PR_STATES = new Set(["MERGED", "CLOSED"]);
export const TERMINAL_PR_MAX = 600;
export const TERMINAL_PR_TTL_MS = 30 * 24 * 60 * 60_000;
export const TERMINAL_PR_VIA = new Set(["poll", "live-action", "event"]);

function toMs(value) {
  const ms = Date.parse(String(value ?? ""));
  return Number.isFinite(ms) ? ms : null;
}

// The canonical key ("owner/repo#123"), or null for anything else.
export function terminalKey(ref) {
  const parsed = parsePrRef(ref);
  if (!parsed?.repo || !parsed.number) return null;
  // GitHub owner and repo names are case-insensitive.
  return prRefKey(parsed.repo.toLowerCase(), parsed.number);
}

// One outcome folded into the ledger. Returns { ledger, changed, entry }.
// outcome: { state, mergedAt?, closedAt?, headOid?, updatedAt?, via }
export function foldTerminalOutcome(ledger, ref, outcome, { now = Date.now() } = {}) {
  const out = ledger && typeof ledger === "object" ? ledger : {};
  const key = terminalKey(ref);
  const state = String(outcome?.state ?? "").toUpperCase();
  if (!key) return { ledger: out, changed: false, entry: null };
  const prev = out[key] ?? null;
  // A non-terminal read only matters when it proves a reopen.
  if (!TERMINAL_PR_STATES.has(state)) {
    if (prev?.state === "CLOSED" && state === "OPEN") {
      const readAt = toMs(outcome?.updatedAt);
      const closedAt = toMs(prev.closedAt) ?? toMs(prev.verifiedAt);
      if (readAt !== null && closedAt !== null && readAt > closedAt) {
        delete out[key];
        return { ledger: out, changed: true, entry: null };
      }
    }
    return { ledger: out, changed: false, entry: prev };
  }
  if (prev?.state === "MERGED") {
    // Final; a later read may only fill in what the first one lacked
    // (a live merge's answer has no createdAt).
    if (state !== "MERGED") return { ledger: out, changed: false, entry: prev };
    const fill = {};
    if (!prev.createdAt && outcome?.createdAt) fill.createdAt = outcome.createdAt;
    // GitHub's own merge time replaces a missing or observed (inferred) one.
    const reported = outcome?.mergedAt && outcome?.mergedAtInferred !== true;
    if (outcome?.mergedAt && (!prev.mergedAt || (prev.mergedAtInferred === true && reported))) {
      fill.mergedAt = outcome.mergedAt;
      fill.mergedAtInferred = !reported;
    }
    if (!prev.headOid && outcome?.headOid) fill.headOid = outcome.headOid;
    if (!Object.keys(fill).length) return { ledger: out, changed: false, entry: prev };
    out[key] = { ...prev, ...fill };
    return { ledger: out, changed: true, entry: out[key] };
  }
  const via = TERMINAL_PR_VIA.has(outcome?.via) ? outcome.via : "poll";
  const settledAt = state === "MERGED" ? outcome?.mergedAt : outcome?.closedAt;
  // A later close (reopened and closed again) moves the closure forward,
  // so a read from between the two closes cannot lift it; an older one
  // changes nothing.
  if (prev?.state === "CLOSED" && state === "CLOSED") {
    const next = toMs(outcome?.closedAt);
    const held = toMs(prev.closedAt);
    if (next === null || (held !== null && next <= held)) return { ledger: out, changed: false, entry: prev };
    out[key] = { ...prev, closedAt: outcome.closedAt, verifiedAt: new Date(now).toISOString(), via: TERMINAL_PR_VIA.has(outcome?.via) ? outcome.via : prev.via };
    return { ledger: out, changed: true, entry: out[key] };
  }
  const entry = {
    state,
    ...(state === "MERGED" ? { mergedAt: settledAt ?? null, ...(outcome?.mergedAtInferred === true ? { mergedAtInferred: true } : {}) } : { closedAt: settledAt ?? null }),
    headOid: outcome?.headOid ?? prev?.headOid ?? null,
    // When it was opened: an ask made before it is settled by it (classify).
    createdAt: outcome?.createdAt ?? prev?.createdAt ?? null,
    via,
    verifiedAt: new Date(now).toISOString()
  };
  out[key] = entry;
  return { ledger: prune(out, now), changed: true, entry };
}

export function prune(ledger, now = Date.now()) {
  for (const [key, entry] of Object.entries(ledger)) {
    const at = toMs(entry?.verifiedAt);
    if (at === null || now - at > TERMINAL_PR_TTL_MS) delete ledger[key];
  }
  const keys = Object.keys(ledger);
  if (keys.length > TERMINAL_PR_MAX) {
    keys.sort((a, b) => String(ledger[a].verifiedAt).localeCompare(String(ledger[b].verifiedAt)));
    for (const key of keys.slice(0, keys.length - TERMINAL_PR_MAX)) delete ledger[key];
  }
  return ledger;
}

export function terminalEntry(ledger, ref) {
  const key = terminalKey(ref);
  return key && ledger ? ledger[key] ?? null : null;
}

// A PR read as the ledger says it must be: a verified terminal outcome wins
// over a non-terminal read GitHub made before it (or no read at all).
export function terminalPrView(ref, entry, read = null) {
  if (!entry) return read;
  if (read && TERMINAL_PR_STATES.has(read.state)) return read;
  if (read && entry.state === "CLOSED" && read.state === "OPEN") {
    const readAt = toMs(read.updatedAt);
    const closedAt = toMs(entry.closedAt) ?? toMs(entry.verifiedAt);
    if (readAt !== null && closedAt !== null && readAt > closedAt) return read;
  }
  return {
    ...(read ?? {}),
    ref: read?.ref ?? ref,
    state: entry.state,
    mergedAt: entry.mergedAt ?? read?.mergedAt ?? null,
    closedAt: entry.closedAt ?? read?.closedAt ?? null,
    headOid: read?.headOid ?? entry.headOid ?? null,
    createdAt: read?.createdAt ?? entry.createdAt ?? null,
    terminalVia: entry.via
  };
}

// A terminal read squared with the ledger after folding it in: a verified
// merge beats a CLOSED read, and a later closure beats an earlier CLOSED
// read that arrived out of order. Otherwise the read stands.
export function reconcileTerminalRead(ref, entry, read) {
  if (!entry || !read || !TERMINAL_PR_STATES.has(read.state)) return read;
  if (entry.state === "MERGED" && read.state !== "MERGED") return terminalPrView(ref, entry, { ...read, state: "OPEN" });
  if (entry.state === "CLOSED" && read.state === "CLOSED") {
    const held = toMs(entry.closedAt);
    const got = toMs(read.closedAt);
    if (held !== null && (got === null || held > got)) return { ...read, closedAt: entry.closedAt };
  }
  return read;
}

// A single sentence can ask for a merge and a separate choice of work.
export function followupChoice(fields) {
  if (!fields || fields.kind === "ready") return null;
  for (const text of [fields.askContext, fields.body, fields.title, fields.headline, fields.contextSnapshot?.agentSummary]) {
    if (typeof text !== "string") continue;
    const match = /\bmerge\b[^?\n]{0,180}?\b(?:and|then)\s+([^?\n]{0,100}?\b(?:next step|start|kick off|choose|pick)\b[^?\n]{0,180}?\bor\b[^?\n]{1,180})(?:\?|$)/i.exec(text);
    if (match) return match[1].trim();
  }
  return null;
}

export const hasFollowupChoice = fields => Boolean(followupChoice(fields));

// An ask that takes a PR for still open: it asks to merge it, or its words
// say "#283 is up" / "ready to merge" and never that it merged. Once that
// PR has merged or closed the ask is about nothing, whenever it was made.
// One test for the scan's two settled-PR rules and the portfolio sweep, so
// the sweep opens no card those rules close.
export function treatsPrAsOpen(fields, prRef) {
  const itemTexts = Array.isArray(fields?.meta?.items)
    ? fields.meta.items.flatMap((item) => [
        item?.question ?? "",
        ...(Array.isArray(item?.options) ? item.options : [])
      ])
    : [];
  const text = [
    fields?.title ?? "",
    fields?.body ?? "",
    ...(Array.isArray(fields?.options) ? fields.options : []),
    ...itemTexts
  ].filter(Boolean).join(" ");
  if (/\bmerged\b/i.test(text)) return false;
  if (fields?.mergeAsk) return true;
  const number = parsePrRef(prRef)?.number;
  if (!number) return false;
  if (new RegExp(`#${number}\\b[^.\\n]{0,50}\\b(?:is\\s+(?:up|open|ready)|to\\s+merge|merge\\s+it)`, "i").test(text)) {
    return true;
  }
  return /\b(?:keep\s+(?:the\s+|this\s+)?pr\s+unmerged|before\s+merging\s+(?:the\s+|this\s+)?pr|until\s+(?:the\s+|this\s+)?pr\s+(?:is\s+)?merged|in\s+this\s+pr)\b/i.test(text);
}

// A merge card (a "ready" card or an agent's merge ask) about a PR already
// verified merged: never opened again.
export function mergeCardBlocked(ledger, fields) {
  if (!fields?.prRef) return null;
  const mergeCard = fields.kind === "ready" || fields.mergeAsk === true;
  if (!mergeCard || hasFollowupChoice(fields)) return null;
  const entry = terminalEntry(ledger, fields.prRef);
  return entry?.state === "MERGED" ? entry : null;
}
