// What changed since the owner last looked, for the phone and Watch on open:
// verified finished outcomes, actions the Supervisor took on its own, and the
// exact decisions waiting. One cursor for the owner (main-owned, like the
// walkthrough's), so what was seen on the Watch is not repeated on the phone.
//
// "Unchanged" means the same decision at the same revision the owner already
// saw. A decision that was re-asked, got new options or a new PR head counts
// as changed and is listed again.
import path from "node:path";
import { readJsonFile, writeJsonAtomic, ensureDir } from "../file-utils.js";
import { cardRevision } from "./act-idempotency.js";

const OUTCOMES_MAX = 10;
const ACTIONS_MAX = 10;
const DECISIONS_MAX = 20;
const FIRST_LOOK_MS = 24 * 60 * 60 * 1000;
// A complete outcome page moves the cursor no later than when the read
// began, less this margin for clock difference between the main and the
// fleet computer, so a goal verified while the answer was on its way is
// read next time.
const OUTCOME_READ_MARGIN_MS = 2 * 60 * 1000;
const SEEN_MAX = 200;
const clean = (value, max = 240) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const toMs = (value) => { const ms = Date.parse(value ?? ""); return Number.isFinite(ms) ? ms : null; };
// A page cursor: "<ISO time>#<id>" (or a bare time). Entries are ordered by
// time, then id, so entries sharing a time at a page boundary are neither
// skipped nor repeated.
const cursorOf = (value) => {
  if (typeof value !== "string" || !value) return null;
  const cut = value.indexOf("#");
  const ms = toMs(cut < 0 ? value : value.slice(0, cut));
  return ms === null ? null : { ms, id: cut < 0 ? "" : value.slice(cut + 1) };
};
const cursorText = ({ ms, id }) => `${new Date(ms).toISOString()}${id ? `#${id}` : ""}`;
const compareCursor = (a, b) => (a.ms - b.ms) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const entryCursor = (time, id) => ({ ms: toMs(time) ?? 0, id: String(id ?? "") });

// Things the Supervisor did on its own that changed something, worth a line.
// Its reviews, idle reports and status checks are bookkeeping, and the
// owner's own actions are not news to the owner.
const OWN_ACTIONS = [
  [/^precedent:/, "Handled using your earlier decision"],
  [/^resume$/, "Resumed a stalled session"],
  [/^unblock-snag$/, "Unblocked a stuck session"],
  [/^unblock-dependency$/, "Coordinated an external blocker unblock"],
  [/^context-request$/, "Asked an agent for missing context"],
  [/^merge-ready$/, "Flagged a pull request ready to merge"],
  [/^auto-merge$|^merge$/, "Merged a pull request"],
  [/^auto[-_]/, "Handled automatically"]
];
const DID_SOMETHING = new Set(["sent", "done", "merged", "queued"]);

export function ownAction(action) {
  if (!action || typeof action !== "object") return null;
  if (action.by === "owner" || String(action.playbook ?? "").startsWith("owner-")) return null;
  // The judge's own verdict record (including "wait" and "ask the owner")
  // is bookkeeping, not something done; the execution has its own record.
  if (action.kind === "judge" || action.kind === "review") return null;
  if (!DID_SOMETHING.has(String(action.status ?? ""))) return null;
  const playbook = String(action.playbook ?? action.kind ?? "");
  const match = OWN_ACTIONS.find(([re]) => re.test(playbook));
  if (!match) return null;
  // merge-ready "done" is a card being raised, which the decisions list covers.
  if (playbook === "merge-ready" && action.status !== "sent") return null;
  return {
    id: clean(action.id, 80),
    // When it was done: a proposal executed later keeps its id and `at`
    // but gets `finishedAt`.
    at: clean(action.finishedAt ?? action.at, 40) || null,
    kind: playbook.split(":")[0].slice(0, 40),
    summary: clean(action.detail ?? action.reason, 200) || match[1],
    label: match[1],
    threadKey: clean(action.threadKey, 200) || null,
    prRef: clean(action.prRef, 100) || null
  };
}

function outcomeOf(item) {
  if (!item || typeof item !== "object" || item.outcomeVerified !== true) return null;
  if (item.state !== "done" && item.followThroughState !== "done") return null;
  const evidence = (Array.isArray(item.evidenceLinks) ? item.evidenceLinks : []).find((e) => e && (e.verified || e.url)) ?? null;
  return {
    id: clean(item.id, 80),
    goal: clean(item.goal, 200),
    project: clean(item.project, 80) || null,
    prRef: clean(item.prRef, 100) || null,
    verifiedAt: clean(item.verifiedAt ?? item.updatedAt, 40) || null,
    verifiedBy: clean(item.verifiedBy, 40) || null,
    evidence: evidence ? { kind: clean(evidence.kind, 30) || null, ref: clean(evidence.ref, 120) || null, url: clean(evidence.url, 300) || null } : null
  };
}

function decisionOf(card, question) {
  const choices = [card.primaryAction?.label, card.secondaryAction?.label, ...(Array.isArray(card.options) ? card.options : [])]
    .filter((l) => typeof l === "string" && l.trim()).map((l) => clean(l, 60));
  const items = Array.isArray(card.questionItems) ? card.questionItems : [];
  return {
    cardId: clean(card.id, 120),
    questionId: clean(card.questionId, 120) || null,
    revision: cardRevision(card, question),
    headline: clean(card.decisionHeadline ?? card.headline, 200),
    project: clean(card.project, 80) || null,
    kind: clean(card.kind, 40) || null,
    prRef: clean(card.prRef, 100) || null,
    headSha: clean(card.headSha, 40) || null,
    recommendation: clean(card.recommendation, 240) || null,
    choices: [...new Set(choices)].slice(0, 5),
    openItems: items.filter((it) => !["delivered", "queued"].includes(String(it?.state?.status ?? ""))).length || null,
    risky: card.risky === true
  };
}

/// Builds the catch-up from live state, Active Work items and what the owner
/// last saw ({ at, revisions: { cardId: revision } } or null). `activeWork`
/// null means it could not be read: no outcomes, and the outcome cursor
/// stays where it was, so nothing verified meanwhile is skipped.
/// Where to start reading verified outcomes for the next catch-up: the
/// outcome cursor's time (inclusive; the cursor's id breaks ties), or the
/// first-look window.
/// The Supervisor's own executions after `after` (an "ISO#id" cursor), oldest
/// first, at most `limit`: read from the whole kept history, not the latest
/// state window, which bookkeeping records can fill. `full`: more follow.
export function catchUpActionsAfter(records, { after = null, limit = 50 } = {}) {
  const floor = cursorOf(after) ?? { ms: -Infinity, id: "" };
  const own = (Array.isArray(records) ? records : [])
    .map((record) => ({ record, shown: ownAction(record) })).filter((r) => r.shown)
    .filter((r) => compareCursor(entryCursor(r.shown.at, r.shown.id), floor) > 0)
    .sort((a, b) => compareCursor(entryCursor(a.shown.at, a.shown.id), entryCursor(b.shown.at, b.shown.id)));
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  return { actions: own.slice(0, max).map((r) => r.record), full: own.length > max };
}

/// Where the catch-up's action read starts.
export function catchUpActionsFrom(seen, now = Date.now()) {
  const cursor = cursorOf(seen?.actionsAt) ?? cursorOf(seen?.at);
  return cursor ? cursorText(cursor) : new Date(now - FIRST_LOOK_MS).toISOString();
}

export function catchUpOutcomesFrom(seen, now = Date.now()) {
  const cursor = cursorOf(seen?.outcomesAt) ?? cursorOf(seen?.at);
  // Time and id: goals verified at the same moment as the last one shown
  // but ordered after it are still read (Active Work's verifiedAfterId).
  return {
    verifiedSince: new Date(cursor ? cursor.ms : now - FIRST_LOOK_MS).toISOString(),
    verifiedAfterId: cursor?.id || null
  };
}

/// `outcomesComplete` false: `activeWork` is one full window of a longer
/// list, so the outcome cursor stops at the last one shown.
/// `actions`: the executions read past the saved cursor (catchUpActionsAfter);
/// null falls back to the state's latest actions. `actionsComplete` false:
/// more follow that read, so the action cursor stops at the last one shown.
export function buildCatchUp({ state = null, activeWork = [], seen = null, now = Date.now(), outcomesComplete = true, outcomesReadAt = null,
  actions: actionRecords = null, actionsComplete = true, actionsReadAt = null, actionsUnavailable = false } = {}) {
  const since = toMs(seen?.at);
  const floor = since ?? (now - FIRST_LOOK_MS);
  // Outcomes and actions each keep their own cursor: when more happened
  // than one look shows, the oldest unseen come first and the cursor stops
  // at the last one shown, so the rest come next time. Nothing is skipped.
  const outcomesFloor = cursorOf(seen?.outcomesAt) ?? { ms: floor, id: "" };
  const actionsFloor = cursorOf(seen?.actionsAt) ?? { ms: floor, id: "" };
  const revisions = seen?.revisions && typeof seen.revisions === "object" ? seen.revisions : {};
  const questions = new Map((Array.isArray(state?.questions) ? state.questions : []).filter((q) => q?.id).map((q) => [q.id, q]));
  const open = (Array.isArray(state?.cards) ? state.cards : [])
    .filter((c) => c && c.id && c.needsYou !== false && c.kind !== "preference" && c.kind !== "completed");
  const all = open.map((c) => decisionOf(c, questions.get(c.questionId ?? c.id) ?? null));
  const changed = all.filter((d) => revisions[d.cardId] !== d.revision);
  const outcomesRead = Array.isArray(activeWork);
  const outcomeKey = (o) => entryCursor(o.verifiedAt, o.id);
  const actionKey = (a) => entryCursor(a.at, a.id);
  const allOutcomes = (outcomesRead ? activeWork : []).map(outcomeOf).filter(Boolean)
    .filter((o) => compareCursor(outcomeKey(o), outcomesFloor) > 0)
    .sort((a, b) => compareCursor(outcomeKey(a), outcomeKey(b)));
  // Unavailable: the history could not be read; none shown, cursor kept.
  const allActions = (actionsUnavailable ? [] : (Array.isArray(actionRecords) ? actionRecords : (Array.isArray(state?.actions) ? state.actions : []))).map(ownAction).filter(Boolean)
    .filter((a) => compareCursor(actionKey(a), actionsFloor) > 0)
    .sort((a, b) => compareCursor(actionKey(a), actionKey(b)));
  const outcomes = allOutcomes.slice(0, OUTCOMES_MAX);
  const actions = allActions.slice(0, ACTIONS_MAX);
  const nowIso = new Date(now).toISOString();
  const bound = { ms: (Number.isFinite(outcomesReadAt) ? outcomesReadAt : now) - OUTCOME_READ_MARGIN_MS, id: "" };
  const laterOf = (a, b) => (compareCursor(a, b) >= 0 ? a : b);
  const outcomesAt = !outcomesRead
    ? cursorText(outcomesFloor)
    : ((allOutcomes.length > outcomes.length || (!outcomesComplete && outcomes.length))
      ? cursorText(outcomeKey(outcomes.at(-1)))
      : (outcomesComplete
        ? cursorText(laterOf(outcomes.length ? outcomeKey(outcomes.at(-1)) : outcomesFloor, bound))
        : cursorText(outcomesFloor)));
  // All shown and nothing more past the read: up to when the read began
  // (less the margin), never past something recorded while it ran.
  const actionsBound = { ms: (Number.isFinite(actionsReadAt) ? actionsReadAt - OUTCOME_READ_MARGIN_MS : now), id: "" };
  const actionsAt = actionsUnavailable ? cursorText(actionsFloor) : (allActions.length > actions.length || (!actionsComplete && actions.length))
    ? cursorText(actionKey(actions.at(-1)))
    : (actionsComplete
      ? (Number.isFinite(actionsReadAt) ? cursorText(laterOf(actions.length ? actionKey(actions.at(-1)) : actionsFloor, actionsBound)) : nowIso)
      : cursorText(actionsFloor));
  const decisions = changed.slice(0, DECISIONS_MAX);
  const parts = [];
  if (outcomes.length) parts.push(`${outcomes.length} verified finished`);
  if (actions.length) parts.push(`${actions.length} handled by Supervisor`);
  if (decisions.length) parts.push(`${decisions.length} decision${decisions.length === 1 ? "" : "s"} need${decisions.length === 1 ? "s" : ""} you`);
  const unchanged = all.length - changed.length;
  const summary = parts.length
    ? `${parts.join(" · ")}${unchanged ? ` (${unchanged} unchanged since you last looked)` : ""}.`
    : (unchanged ? `Nothing new since you last looked. ${unchanged} decision${unchanged === 1 ? "" : "s"} still waiting.` : "Nothing new since you last looked.");
  return {
    generatedAt: new Date(now).toISOString(),
    since: since ? new Date(since).toISOString() : null,
    summary,
    outcomes,
    actions,
    decisions,
    unchangedDecisions: unchanged,
    openDecisions: all.length,
    // Not shown this time for want of room; listed on the next look.
    moreOutcomes: allOutcomes.length - outcomes.length,
    // Active Work could not be read this time: outcomes come next look.
    ...(outcomesRead ? {} : { outcomesUnavailable: true }),
    moreActions: allActions.length - actions.length,
    // The Supervisor's history could not be read this time: next look.
    ...(actionsUnavailable ? { actionsUnavailable: true } : {}),
    // What a "seen" call records: the decisions this catch-up showed, and
    // those already seen at the same revision. Decisions cut off by the
    // limit are left out, so the next look still lists them.
    seenToken: {
      at: nowIso,
      outcomesAt,
      actionsAt,
      revisions: Object.fromEntries([...all.filter((d) => revisions[d.cardId] === d.revision), ...decisions].map((d) => [d.cardId, d.revision]))
    }
  };
}

export class CatchUpCursor {
  constructor({ dataDir = null } = {}) {
    this.file = dataDir ? path.join(dataDir, "fleet", "catch-up-seen.json") : null;
    this.memory = null;
  }

  read() {
    if (!this.file) return this.memory;
    const raw = readJsonFile(this.file, null);
    if (!raw || typeof raw !== "object" || typeof raw.at !== "string") return null;
    return {
      at: raw.at,
      outcomesAt: cursorOf(raw.outcomesAt) ? raw.outcomesAt : raw.at,
      actionsAt: cursorOf(raw.actionsAt) ? raw.actionsAt : raw.at,
      revisions: raw.revisions && typeof raw.revisions === "object" ? raw.revisions : {}
    };
  }

  /// Records what the owner saw. Never moves backwards: a slower device
  /// reporting an older look does not resurface what a newer one saw.
  markSeen({ at, outcomesAt = null, actionsAt = null, revisions } = {}) {
    const ms = toMs(at);
    if (ms === null) throw Object.assign(new Error("Pass the catch-up's seenToken.at."), { status: 400 });
    const current = this.read();
    if (current && (toMs(current.at) ?? 0) > ms) return current;
    const kept = {};
    for (const [id, rev] of Object.entries(revisions && typeof revisions === "object" ? revisions : {}).slice(0, SEEN_MAX)) {
      if (typeof id === "string" && id.length <= 120 && typeof rev === "string" && /^[0-9a-f]{1,64}$/.test(rev)) kept[id] = rev;
    }
    // The token's revisions replace the old record (closed decisions drop
    // out; it already carries those seen before at the same revision). Each
    // list's cursor only moves forward.
    const later = (given, previous) => {
      const g = cursorOf(given) ?? { ms, id: "" };
      const p = cursorOf(previous);
      return cursorText(p && compareCursor(p, g) > 0 ? p : g);
    };
    const next = {
      at: new Date(ms).toISOString(),
      outcomesAt: later(outcomesAt, current?.outcomesAt),
      actionsAt: later(actionsAt, current?.actionsAt),
      revisions: kept
    };
    if (!this.file) { this.memory = next; return next; }
    ensureDir(path.dirname(this.file));
    writeJsonAtomic(this.file, { version: 1, ...next });
    return next;
  }
}
