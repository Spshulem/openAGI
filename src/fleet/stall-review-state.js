// What the fleet store keeps for the stalled-session review, and how it is
// read back after a restart.
//
// Three tables, each bounded:
// - stallReviews: per session, the last accepted reading (the verdict, the
//   review's own words, whether a record backs it) and the evidence hash it
//   was read from. A session is read again only when that hash changes.
// - stallReviewFailures: per session, the failed reviews in a row for one
//   evidence hash, so a session that keeps failing waits longer each time.
// - stallReviewRuns: how many review turns ran today, for the daily limit,
//   and how long the list was at the last run.
//
// This file imports nothing from the review itself, so the store can load
// it without pulling in the evidence reader.

import { clampText, redactSecrets } from "./contracts.js";

export const STALL_VERDICTS = Object.freeze(["finished", "replaced", "needs_owner", "needs_someone_else", "can_continue", "blocked_until", "cannot_tell"]);

// The review's own words, field by field, with the most each may hold. A
// longer field is sent back to be shortened; it is never cut.
export const STALL_FIELD_MAX = Object.freeze({
  title: 140,
  asked: 800,
  stands: 1_600,
  whyNotMoving: 900,
  need: 900,
  nextStep: 1_000,
  until: 200,
  reason: 400,
  missing: 800
});
export const STALL_TEXT_FIELDS = Object.freeze(Object.keys(STALL_FIELD_MAX));

export const STALL_REVIEWS_MAX = 1_000;
// A reading of a session that has left the list is kept this long, so a
// session that comes back unchanged is not read again.
const OFF_LIST_KEPT_MS = 14 * 24 * 60 * 60_000;
const FAILURE_KEPT_MS = 14 * 24 * 60 * 60_000;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isoOrNull = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);

const TIE_KINDS = Object.freeze(["failover", "previous-sessions", "pull-request"]);

// The record code read that backs a "finished" or "replaced" verdict: the
// session's own pull request, merged; or what shows the work moved to
// another session (the record that ties the two, and when each agent last
// spoke). A pull request closed without a merge backs nothing, and neither
// does anything of another shape.
function normalizeRecord(raw) {
  if (!isObject(raw)) return null;
  if (raw.kind === "pull-request" && typeof raw.ref === "string" && raw.state === "MERGED") {
    return { kind: "pull-request", ref: raw.ref.slice(0, 200), state: raw.state, at: isoOrNull(raw.at), readAt: isoOrNull(raw.readAt) };
  }
  if (raw.kind === "work-moved" && isObject(raw.tie) && TIE_KINDS.includes(raw.tie.kind) && isoOrNull(raw.otherSpokeAt)) {
    const tie = { kind: raw.tie.kind };
    if (tie.kind === "failover") Object.assign(tie, { at: isoOrNull(raw.tie.at), hops: Number(raw.tie.hops) > 1 ? Math.round(Number(raw.tie.hops)) : 1 });
    // A pull request tie names the pull request, as a reference and nothing else.
    if (tie.kind === "pull-request") {
      if (typeof raw.tie.ref !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(raw.tie.ref)) return null;
      tie.ref = raw.tie.ref;
    }
    return { kind: "work-moved", tie, otherSpokeAt: raw.otherSpokeAt, lastSpokeHereAt: isoOrNull(raw.lastSpokeHereAt), lastRequestAt: isoOrNull(raw.lastRequestAt) };
  }
  return null;
}

// One stored reading, or null when it is not one this code wrote: an
// unknown verdict, no hash, or a field longer than a review may submit.
function normalizeReview(raw) {
  if (!isObject(raw) || typeof raw.hash !== "string" || !raw.hash || !STALL_VERDICTS.includes(raw.verdict) || !isoOrNull(raw.reviewedAt)) return null;
  const fields = {};
  for (const name of STALL_TEXT_FIELDS) {
    const value = typeof raw[name] === "string" && raw[name].trim() ? raw[name] : null;
    if (value && value.length > STALL_FIELD_MAX[name]) return null;
    fields[name] = value;
  }
  const record = normalizeRecord(raw.record);
  return {
    hash: raw.hash,
    verdict: raw.verdict,
    ...fields,
    // Confirmed only with the record that confirms it.
    confirmed: raw.confirmed === true && Boolean(record),
    record,
    // What the records do show when they do not confirm the verdict.
    whyNotConfirmed: typeof raw.whyNotConfirmed === "string" && raw.whyNotConfirmed.trim() ? clampText(raw.whyNotConfirmed, 500) : null,
    group: raw.group === "notProven" ? "notProven" : "main",
    reviewedAt: raw.reviewedAt,
    changedAt: isoOrNull(raw.changedAt),
    offListAt: isoOrNull(raw.offListAt)
  };
}

export function normalizeStallReviews(raw, nowMs = Date.now()) {
  if (!isObject(raw)) return {};
  const kept = Object.entries(raw)
    .map(([key, value]) => [key, key ? normalizeReview(value) : null])
    .filter(([, review]) => review && !(review.offListAt && nowMs - Date.parse(review.offListAt) > OFF_LIST_KEPT_MS));
  // Over the bound, the readings of sessions that left the list go first,
  // then the oldest.
  if (kept.length > STALL_REVIEWS_MAX) {
    kept.sort(([, a], [, b]) => Number(Boolean(a.offListAt)) - Number(Boolean(b.offListAt)) || Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt));
    kept.length = STALL_REVIEWS_MAX;
  }
  return Object.fromEntries(kept);
}

// Failed reviews in a row per session, for the same evidence hash.
export function normalizeStallReviewFailures(raw, nowMs = Date.now()) {
  if (!isObject(raw)) return {};
  const out = {};
  const entries = Object.entries(raw)
    .filter(([key, value]) => Boolean(key) && isObject(value) && typeof value.materialHash === "string" && Number(value.count) > 0 && isoOrNull(value.lastAt))
    .filter(([, value]) => nowMs - Date.parse(value.lastAt) < FAILURE_KEPT_MS)
    .slice(-STALL_REVIEWS_MAX);
  for (const [key, value] of entries) {
    out[key] = {
      count: Math.min(99, Math.round(Number(value.count))), materialHash: value.materialHash, lastAt: value.lastAt,
      ...(typeof value.reason === "string" && value.reason ? { reason: clampText(redactSecrets(value.reason), 240) } : {})
    };
  }
  return out;
}

// The turns run on one day (`day` is that day's date in UTC), and what the
// last run found: how many sessions were listed and how many of them still
// wait for a reading.
export function normalizeStallReviewRuns(raw) {
  const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0);
  if (!isObject(raw)) return { day: null, turns: 0, lastRunAt: null, listed: 0, waiting: 0 };
  return {
    day: typeof raw.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.day) ? raw.day : null,
    turns: count(raw.turns),
    lastRunAt: isoOrNull(raw.lastRunAt),
    listed: count(raw.listed),
    waiting: count(raw.waiting)
  };
}
