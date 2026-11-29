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
const SEEN_MAX = 200;
const clean = (value, max = 240) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const toMs = (value) => { const ms = Date.parse(value ?? ""); return Number.isFinite(ms) ? ms : null; };

// Things the Supervisor did on its own that changed something, worth a line.
// Its reviews, idle reports and status checks are bookkeeping, and the
// owner's own actions are not news to the owner.
const OWN_ACTIONS = [
  [/^precedent:/, "Handled using your earlier decision"],
  [/^resume$/, "Resumed a stalled session"],
  [/^unblock-snag$/, "Unblocked a stuck session"],
  [/^context-request$/, "Asked an agent for missing context"],
  [/^merge-ready$/, "Flagged a pull request ready to merge"],
  [/^auto-merge$|^merge$/, "Merged a pull request"],
  [/^auto[-_]/, "Handled automatically"]
];
const DID_SOMETHING = new Set(["sent", "done", "merged", "queued"]);

function ownAction(action) {
  if (!action || typeof action !== "object") return null;
  if (action.by === "owner" || String(action.playbook ?? "").startsWith("owner-")) return null;
  if (!DID_SOMETHING.has(String(action.status ?? ""))) return null;
  const playbook = String(action.playbook ?? action.kind ?? "");
  const match = OWN_ACTIONS.find(([re]) => re.test(playbook));
  if (!match) return null;
  // merge-ready "done" is a card being raised, which the decisions list covers.
  if (playbook === "merge-ready" && action.status !== "sent") return null;
  return {
    id: clean(action.id, 80),
    at: clean(action.at ?? action.finishedAt, 40) || null,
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
export function buildCatchUp({ state = null, activeWork = [], seen = null, now = Date.now() } = {}) {
  const since = toMs(seen?.at);
  const floor = since ?? (now - FIRST_LOOK_MS);
  // Outcomes and actions each keep their own cursor: when more happened
  // than one look shows, the oldest unseen come first and the cursor stops
  // at the last one shown, so the rest come next time. Nothing is skipped.
  const outcomesFloor = toMs(seen?.outcomesAt) ?? floor;
  const actionsFloor = toMs(seen?.actionsAt) ?? floor;
  const revisions = seen?.revisions && typeof seen.revisions === "object" ? seen.revisions : {};
  const questions = new Map((Array.isArray(state?.questions) ? state.questions : []).filter((q) => q?.id).map((q) => [q.id, q]));
  const open = (Array.isArray(state?.cards) ? state.cards : [])
    .filter((c) => c && c.id && c.needsYou !== false && c.kind !== "preference" && c.kind !== "completed");
  const all = open.map((c) => decisionOf(c, questions.get(c.questionId ?? c.id) ?? null));
  const changed = all.filter((d) => revisions[d.cardId] !== d.revision);
  const outcomesRead = Array.isArray(activeWork);
  const allOutcomes = (outcomesRead ? activeWork : []).map(outcomeOf).filter(Boolean)
    .filter((o) => (toMs(o.verifiedAt) ?? 0) > outcomesFloor)
    .sort((a, b) => (toMs(a.verifiedAt) ?? 0) - (toMs(b.verifiedAt) ?? 0));
  const allActions = (Array.isArray(state?.actions) ? state.actions : []).map(ownAction).filter(Boolean)
    .filter((a) => (toMs(a.at) ?? 0) > actionsFloor)
    .sort((a, b) => (toMs(a.at) ?? 0) - (toMs(b.at) ?? 0));
  const outcomes = allOutcomes.slice(0, OUTCOMES_MAX);
  const actions = allActions.slice(0, ACTIONS_MAX);
  const nowIso = new Date(now).toISOString();
  const outcomesAt = !outcomesRead
    ? new Date(outcomesFloor).toISOString()
    : (allOutcomes.length > outcomes.length ? outcomes.at(-1).verifiedAt : nowIso);
  const actionsAt = allActions.length > actions.length ? actions.at(-1).at : nowIso;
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
      outcomesAt: typeof raw.outcomesAt === "string" ? raw.outcomesAt : raw.at,
      actionsAt: typeof raw.actionsAt === "string" ? raw.actionsAt : raw.at,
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
      const g = toMs(given) ?? ms;
      const p = toMs(previous);
      return new Date(p !== null && p > g ? p : g).toISOString();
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
