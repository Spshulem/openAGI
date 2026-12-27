import crypto from "node:crypto";
import { sharedSessionId } from "./shared-conversations.js";
import { sealPushEnvelope } from "./mobile-push-envelope.js";

// Lock-screen Live Activity and "needs you" alerts for paired iPhones, sent
// through the push relay (relay/) as sealed envelopes the relay cannot read.
// See docs/superpowers/specs/2026-10-15-ios-supervisor-push-design.md.
//
// Driven by the same bus the dashboard's SSE uses: a "fleet" tick or an
// outreach change schedules one pass, which reads the supervisor's state and,
// per registration, starts/updates/ends the activity and alerts new open
// questions. Everything here is best-effort and must never throw into the
// supervisor or the route that triggered it: a relay outage costs a push,
// not a tick.
export const PUSH_RELAY_DEFAULT = "https://push.openagi.sh";

export const PUSH_TIMING = Object.freeze({
  debounceMs: 2_000,
  // Apple budgets Live Activity updates; a busy fleet must not burn them.
  updateEveryMs: 20_000,
  endAfterIdleMs: 2 * 60_000,
  dismissAfterMs: 15 * 60_000,
  // Apple ends a Live Activity at 8 h; restarting first keeps it on screen.
  restartAfterMs: 7.5 * 60 * 60_000,
  staleAfterMs: 30 * 60_000
});

// The pending-action pair covers queued approvals; a chat card is announced
// to nobody, so PendingActionStore.watch reports it instead.
const EVENTS = ["fleet", "outreach", "outreach-resolved", "pending-action", "pending-action-resolved", "coding-approval"];
// Attention first; a blocked session must not disappear from the overview.
const GROUPS = ["you", "blocked", "working", "waiting"];
const ROWS_MAX = 3;
const ROW_TITLE_MAX = 60;
const WAITING_ON_MAX = 40;
const ALERT_TITLE_MAX = 100;
const ALERT_BODY_MAX = 220;
const ALERT_OPTIONS_MAX = 3;
const ALERT_FALLBACK_TITLE = "Needs you";
// Same as Android's SupervisorAlerts.MAX_POSTS_PER_CHECK: a backlog drains
// over the following passes instead of five-plus pings at once.
const ALERTS_PER_PASS = 5;
// Same filter as Android: "dismiss" is the separate dismissal, "open thread"
// asks for the agent's own app, and "answer question" needs typed text (the
// Reply field), so posting any of them as a button answers nothing.
const NON_ACTIONS = new Set(["dismiss", "open thread", "answer question"]);
const APPROVAL_SUMMARY_MAX = 220;
// A backlog over the cap drains on a follow-up pass this long after.
const ALERT_BACKLOG_MS = 30_000;
const RETRY_MS = 30_000;
const OUTCOMES_READ_MS = 60_000;
// After a failed outcome read: try again, backing off to at most this.
const OUTCOMES_RETRY_MAX_MS = 10 * 60_000;
// The relay will not take this pass again; the phone must mint a new one.
const RENEW_ERRORS = new Set(["bad_pass", "pass_expired", "pass_revoked"]);
const SEALED_MAX = 3000;
const SEND_TIMEOUT_MS = 15_000;
const REPORTED_MAX = 50;

/// Cap a display string; the ellipsis counts toward the cap and the cut never
/// halves a surrogate pair (the same rule as Android's SupervisorAlerts.cap).
export function capText(value, max) {
  if (value.length <= max) return value;
  let end = max - 1;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${value.slice(0, end).trimEnd()}…`;
}

const isoOrNull = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);
const sinceMs = (row) => (row.since ? Date.parse(row.since) : -Infinity);

/// The activity plaintext (kind "activity") from FleetSupervisor.getState().
/// Counts are disjoint session counts, not a count of questions.
export function buildActivity(state, now = new Date()) {
  const threads = Array.isArray(state?.snapshot?.threads) ? state.snapshot.threads : [];
  const questions = Array.isArray(state?.questions) ? state.questions : [];
  const cards = Array.isArray(state?.cards) ? state.cards : [];
  const questionByThread = new Map();
  for (const q of questions) {
    if (!q || q.status !== "open" && q.status !== undefined) continue;
    if (q.needsYou === false) continue;
    const keys = Array.isArray(q.threadKeys) && q.threadKeys.length ? q.threadKeys : (q.threadKey ? [q.threadKey] : []);
    for (const tk of keys) {
      if (tk && !questionByThread.has(tk)) questionByThread.set(tk, q);
    }
  }
  const cardByThread = new Map();
  for (const c of cards) {
    if (!c || c.needsYou === false) continue;
    const keys = Array.isArray(c.threadKeys) && c.threadKeys.length ? c.threadKeys : (c.threadKey ? [c.threadKey] : []);
    for (const tk of keys) {
      if (tk && !cardByThread.has(tk)) cardByThread.set(tk, c);
    }
  }
  const cleanLabel = (raw, max) => {
    if (typeof raw !== "string") return "";
    const trimmed = raw.replace(/\s+/g, " ").trim();
    return trimmed ? capText(trimmed, max) : "";
  };
  const projectLabel = (thread) => {
    const raw = thread?.project || thread?.repo || thread?.workspace || "";
    if (typeof raw !== "string") return "";
    const clean = raw.replace(/^#/, "").trim();
    if (!clean) return "";
    return capText(clean.includes("/") ? clean.split("/").pop() : clean, 32);
  };
  const harnessLabel = (thread) => {
    const raw = thread?.harness || thread?.source || thread?.provider || thread?.kind || "";
    return typeof raw === "string" && raw.trim() ? capText(raw.trim().toLowerCase(), 16) : null;
  };

  const PLACEHOLDER_DETAILS = new Set(["your answer", "owner", "waiting", "needs you", "review", "answer", "pending"]);
  const UNSAFE_QUICK_ACTION_RE = /(?:merge|deploy|delete|remove|push|send_email|email|payment|charge|billing|transfer|submit|publish|prod)/i;
  const SAFE_QUICK_OPS = new Set(["dismiss", "defer", "later", "nudge", "retry", "fix_ci", "primary", "answer"]);
  const cleanDetail = (raw, max) => {
    const cleaned = cleanLabel(raw, max);
    return cleaned && !PLACEHOLDER_DETAILS.has(cleaned.toLowerCase()) ? cleaned : "";
  };
  const safeQuickAction = (card) => {
    if (!card || card.usesLiveMerge || card.hasQuestionWalkthrough) return null;
    const actions = Array.isArray(card.primaryActions) && card.primaryActions.length
      ? card.primaryActions
      : (Array.isArray(card.actions) ? card.actions : []);
    for (const action of actions) {
      if (!action || action.destructive || action.needsCustomInput) continue;
      const op = typeof action.op === "string" ? action.op.trim().toLowerCase() : "";
      const label = typeof action.label === "string" ? action.label.trim() : "";
      const value = typeof action.value === "string" ? action.value.trim() : label;
      if (!op || !label || label.length > 20 || !SAFE_QUICK_OPS.has(op)) continue;
      if (UNSAFE_QUICK_ACTION_RE.test(`${op} ${label} ${value}`)) continue;
      return { label, op, value };
    }
    return null;
  };

  // `ci`: of the waiting sessions, those waiting on CI (not a fifth group).
  const counts = { you: 0, working: 0, waiting: 0, blocked: 0, ci: 0 };
  const rows = [];
  const seen = new Set();
  for (const thread of threads) {
    const group = thread?.watch?.group;
    if (!GROUPS.includes(group)) continue;
    const key = typeof thread.key === "string" ? thread.key : "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    counts[group] += 1;
    if (group === "waiting" && (thread.state === "waiting-ci" || String(thread.pr?.ci?.state).toLowerCase() === "pending")) counts.ci += 1;
    const title = (typeof thread.title === "string" ? thread.title.trim() : "") || key || "Untitled";
    const q = questionByThread.get(key) ?? null;
    const card = cardByThread.get(key) ?? null;
    const project = projectLabel(thread) || cleanLabel(q?.project ?? card?.project, 32) || null;
    const harness = harnessLabel(thread);
    const prNumber = Number.isFinite(Number(thread?.pr?.number)) ? Number(thread.pr.number) : null;
    const ciChecks = thread?.pr?.ci;
    const progressTotal = Number.isFinite(Number(ciChecks?.total)) && Number(ciChecks.total) > 0
      ? Number(ciChecks.total)
      : (Number.isFinite(Number(thread?.progressTotal)) && Number(thread.progressTotal) > 0 ? Number(thread.progressTotal) : null);
    const progressDone = progressTotal !== null
      ? Math.max(0, Math.min(progressTotal, Number(ciChecks?.passed ?? thread?.progressDone ?? 0) || 0))
      : null;

    let step = "";
    if (group === "you") {
      step = cleanDetail(card?.decisionHeadline || q?.decisionHeadline || card?.summary || card?.headline || q?.title, 90)
        || cleanDetail(thread.watch.waitingOn, 90)
        || (prNumber ? `PR #${prNumber}` : "");
    } else if (group === "working") {
      const toolLabel = typeof thread?.currentTool === "string" ? thread.currentTool : (thread?.lastTool ? `Tool: ${thread.lastTool}` : "");
      step = cleanDetail(thread?.currentStep || thread?.activeGoal || toolLabel || thread?.pr?.title || thread?.branch || thread?.reason, 90)
        || (prNumber ? `Working on PR #${prNumber}` : "Working");
    } else if (group === "blocked") {
      step = cleanDetail(thread.reason || thread.blockers?.[0] || thread.watch.waitingOn, 90);
    } else if (group === "waiting") {
      if (prNumber && progressTotal !== null) {
        step = `PR #${prNumber} · checks ${progressDone}/${progressTotal}`;
      } else if (prNumber) {
        const ciState = typeof ciChecks?.state === "string" ? ciChecks.state.toLowerCase() : "";
        step = ciState ? `PR #${prNumber} · CI ${ciState}` : `Waiting on PR #${prNumber}`;
      } else {
        step = cleanDetail(thread.watch.waitingOn || thread.reason, 90);
      }
    }
    const baseWaiting = cleanDetail(thread.watch.waitingOn, WAITING_ON_MAX);
    const waitingOn = baseWaiting || (step ? capText(step, WAITING_ON_MAX) : null);
    const questionId = (group === "you" && typeof (q?.id ?? card?.questionId) === "string") ? (q?.id ?? card?.questionId) : null;
    const cardId = (group === "you" && typeof card?.id === "string" && card.id) ? card.id : null;
    const quick = group === "you" ? safeQuickAction(card) : null;
    rows.push({
      key,
      title: capText(title, ROW_TITLE_MAX),
      group,
      waitingOn: waitingOn ? capText(waitingOn, WAITING_ON_MAX) : null,
      since: isoOrNull(thread.watch.since),
      ...(project ? { project } : {}),
      ...(step ? { step } : {}),
      ...(harness ? { harness } : {}),
      ...(questionId ? { questionId } : {}),
      ...(cardId ? { cardId } : {}),
      ...(quick ? { primaryLabel: quick.label, primaryOp: quick.op, primaryValue: quick.value, canQuickAct: true } : {}),
      ...(progressTotal !== null ? { progressDone, progressTotal } : {})
    });
  }
  rows.sort((a, b) => {
    const byGroup = GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group);
    if (byGroup) return byGroup;
    const x = sinceMs(a);
    const y = sinceMs(b);
    return x === y ? 0 : y > x ? 1 : -1;
  });
  const topRows = rows.slice(0, ROWS_MAX);
  const lead = topRows[0] ?? null;
  const headline = counts.you > 0
    ? "Needs you"
    : counts.blocked > 0
      ? "Blocked"
      : counts.working > 0
        ? "Working"
        : counts.waiting > 0
          ? "Waiting"
          : "Agent sessions";
  return {
    at: now.toISOString(), counts, rows: topRows,
    headline,
    ...(lead?.questionId ? { topQuestionId: lead.questionId } : {}),
    ...(lead?.key ? { topThreadKey: lead.key } : {}),
    // Sending a push does not mean the underlying scan is fresh.
    observedAt: isoOrNull(state?.snapshot?.at) ?? isoOrNull(state?.lastTickAt),
    // An unreachable Paseo host is not a sourceErrors entry: its prefix is
    // listed and its previous rows are carried forward as if current.
    partial: Boolean(state?.lastError) || Object.values(state?.snapshot?.sourceErrors ?? {}).some(Boolean)
      || (Array.isArray(state?.snapshot?.unknownPrefixes) && state.snapshot.unknownPrefixes.length > 0)
  };
}

export function alertOptions(options) {
  if (!Array.isArray(options)) return [];
  const kept = options.filter((option) => typeof option === "string" && option.trim()
    && !NON_ACTIONS.has(option.trim().toLowerCase()));
  return [...new Set(kept)].slice(0, ALERT_OPTIONS_MAX);
}

/// Whether POST /fleet/api/questions/:id takes { reply } for this question
/// (src/fleet/routes.js): the agent's own ask, or a suggestion whose "Answer
/// question" carries the text as its clarification.
export function acceptsReply(question) {
  if (question?.canReply === true) return true;
  return question?.kind === "suggestion" && Array.isArray(question.options) && question.options.includes("Answer question");
}

/// The alert plaintext (kind "alert") for one open question. Options pass
/// through untouched: the answer route accepts only an exact option string.
/// canReply asks the phone for a Reply text field.
export const PRIVATE_ALERT = Object.freeze({ title: "Supervisor needs you", body: "Open OpenAGI to review it." });
export const PRIVATE_OUTCOME = Object.freeze({ title: "Finished and verified", body: "Open OpenAGI to see what finished." });
export const OUTCOME_PREFIX = "outcome:";

/// Active Work items whose outcome is verified done, oldest first (the order
/// their alerts go out in).
export function verifiedOutcomes(items) {
  return (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it.id === "string" && it.id && it.outcomeVerified === true
      && (it.state === "done" || it.followThroughState === "done") && Number.isFinite(Date.parse(it.verifiedAt ?? "")))
    .sort((a, b) => (Date.parse(a.verifiedAt) - Date.parse(b.verifiedAt)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const OUTCOMES_WINDOW = 60;

/// A verified outcome as an alert plaintext (envelope kind "alert", so the
/// relay is unchanged). `outcome: true` and the "outcome:" id tell a new app
/// to show it with no buttons and open the catch-up; an older app would show
/// a plain alert, but older apps never register outcomes: true.
export function buildOutcomeAlert(item, { previews = "full" } = {}) {
  const questionId = `${OUTCOME_PREFIX}${item.id}`;
  if (previews !== "full") return { questionId, ...PRIVATE_OUTCOME, options: [], threadKey: null, canReply: false, private: true, outcome: true };
  const goal = typeof item.goal === "string" ? item.goal.trim() : "";
  const evidence = (Array.isArray(item.evidenceLinks) ? item.evidenceLinks : []).find((e) => e?.ref || e?.url);
  const by = item.verifiedBy === "owner" ? "Confirmed by you" : "Verified";
  return {
    questionId,
    title: capText(goal ? `Done: ${goal}` : "Finished and verified", ALERT_TITLE_MAX),
    body: capText([by, item.prRef ?? evidence?.ref ?? null].filter(Boolean).join(" · "), ALERT_BODY_MAX),
    options: [],
    threadKey: null,
    canReply: false,
    outcome: true
  };
}
export const PRIVATE_APPROVAL = "An action is waiting for your approval. Open OpenAGI to review it.";

/// Private previews omit card text, custom options and thread context.
/// The id still opens the exact item.
export function buildAlert(question, { previews = "full", approvals = false } = {}) {
  if (previews !== "full") {
    // Only fixed permission vocabulary, never arbitrary labels or broader
    // grants. The phone confirms the exact choice against the live card.
    const options = approvals && ["agent-card", "prompt", "approval", "permission"].includes(question.kind)
      && Array.isArray(question.options)
      ? alertOptions(question.options.filter(option => typeof option === "string" && /^(allow|allow once|approve|deny)$/i.test(option))) : [];
    return { questionId: question.id, ...PRIVATE_ALERT, options, threadKey: null, canReply: false, private: true };
  }
  const clean = (raw) => typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  const rawTitle = clean(question?.decisionHeadline) || clean(question?.title);
  const project = clean(question?.project).replace(/^#/, "");
  const prRef = clean(question?.prRef);
  const prefix = [project, prRef].filter(Boolean).join(" · ");
  const title = prefix && rawTitle && !rawTitle.toLowerCase().includes(prefix.toLowerCase())
    ? `${prefix} — ${rawTitle}`
    : (rawTitle || prefix || ALERT_FALLBACK_TITLE);
  const body = clean(question?.decisionFact) || clean(question?.body);
  return {
    questionId: question.id,
    title: capText(title, ALERT_TITLE_MAX),
    body: capText(body, ALERT_BODY_MAX),
    options: alertOptions(question.options),
    threadKey: typeof question.threadKey === "string" ? question.threadKey : null,
    canReply: acceptsReply(question)
  };
}

/// A pending action the owner has to decide: a queued approval or a chat
/// card's spoken code. An owner-mode record already ran on the owner's word.
export function approvalNeedsOwner(action) {
  return typeof action?.id === "string" && Boolean(action.id) && action.status === "pending" && action.mode !== "owner";
}

/// The approval plaintext (kind "approval"). The phone shows it with Approve
/// and Deny, and both go through the same authenticated approve/deny routes
/// as its Inbox; nothing in here authorizes anything.
export function buildApproval(action, { previews = "full" } = {}) {
  const summary = typeof action?.summary === "string" ? action.summary.trim() : "";
  const tool = typeof action?.toolName === "string" && action.toolName ? action.toolName : "a tool";
  return {
    actionId: action.id,
    summary: previews === "full" ? capText(summary || `Run ${tool}`, APPROVAL_SUMMARY_MAX) : PRIVATE_APPROVAL,
    code: typeof action.confirmCode === "string" && action.confirmCode ? action.confirmCode : null
  };
}

// A new scan refreshes the stale deadline even if no session changed group.
// The delivery timestamp alone never causes another push.
const contentHash = (activity) =>
  crypto.createHash("sha256").update(JSON.stringify({ counts: activity.counts, rows: activity.rows, observedAt: activity.observedAt, partial: activity.partial })).digest("hex");
const activeCount = (activity) => GROUPS.reduce((sum, group) => sum + (activity.counts[group] ?? 0), 0);

export class MobilePush {
  constructor({
    store,
    supervisor = null,
    pendingActions = null,
    events = null,
    chatStore = null,
    relayUrl = PUSH_RELAY_DEFAULT,
    fetch = globalThis.fetch,
    // The supervisor's clock when it has one (tests pin it), else the wall clock.
    now = () => (typeof supervisor?.now === "function" ? supervisor.now() : Date.now()),
    timers = { setTimeout, clearTimeout },
    timing = PUSH_TIMING,
    log = (line) => console.warn(line)
  }) {
    this.store = store;
    this.supervisor = supervisor;
    this.pendingActions = pendingActions;
    this.events = events;
    this.chatStore = chatStore;
    this.messagePreview = (messageId) => {
      if (!this.chatStore || typeof messageId !== "string") return null;
      const parts = messageId.split(":");
      if (parts[0] !== "message" || parts.length !== 4) return null;
      const [, thread, conversationId, digest] = parts;
      if (!thread || !conversationId || !digest) return null;
      let sessionId;
      try {
        sessionId = sharedSessionId(thread, conversationId);
      } catch {
        return null;
      }
      const session = this.chatStore.getSession?.(sessionId);
      if (!Array.isArray(session?.messages)) return null;
      const msg = [...session.messages].reverse().find((m) => (
        m
        && m.role === "assistant"
        && typeof m.id === "string"
        && crypto.createHash("sha256").update(sessionId).update(m.id).digest("hex").slice(0, 24) === digest
      ));
      if (!msg || typeof msg.content !== "string") return null;
      const cleanBody = msg.content.replace(/\s+/g, " ").trim();
      if (!cleanBody) return null;
      const rawTitle = typeof session?.metadata?.title === "string" && session.metadata.title.trim()
        ? session.metadata.title.trim()
        : "Supervisor";
      return { title: rawTitle, body: cleanBody, threadKey: null };
    };
    this.relayUrl = String(relayUrl || PUSH_RELAY_DEFAULT).replace(/\/+$/, "");
    this.fetch = fetch;
    this.now = now;
    this.timers = timers;
    this.timing = timing;
    this.log = log;
    // nodeId -> { pass, startedAt, lastHash, lastSentAt, lastYou, idleSince }.
    // Only startedAt is persisted (push.json); after a restart the rest is
    // rebuilt from it, and the next pass updates rather than starts.
    this.live = new Map();
    this.generations = new Map();
    this.reported = new Set();
    this.listener = () => this.changed();
    // Only newly appended shared replies, not copied conversations,
    // queue revisions, owner echoes or a second alert for a decision.
    this.messageListener = event => {
      if (!event?.messageId || !event.conversationId || !chatStore) return;
      try {
        const session = sharedSessionId(event.thread, event.conversationId);
        const row = chatStore.getSession(session)?.messages?.at(-1);
        if (row?.id !== event.messageId || row.role !== "assistant" || !row.content?.trim()
            || row.metadata?.status === "failed" || row.metadata?.copied || row.metadata?.proactive
            || row.metadata?.decisionCards?.length || row.metadata?.pendingApprovals?.length) return;
        const digest = crypto.createHash("sha256").update(session).update(row.id).digest("hex").slice(0, 24);
        if (this.store.queueMessage(`message:${event.thread}:${event.conversationId}:${digest}`)) this.changed();
      } catch { this.report("could not read the new chat message"); }
    };
    this.subscribed = false;
    this.unwatch = null;
    this.stopped = false;
    this.debounceTimer = null;
    this.wakeTimer = null;
    this.flushing = null;
    this.again = false;
  }

  start() {
    this.stopped = false;
    if (!this.unwatch && typeof this.pendingActions?.watch === "function") this.unwatch = this.pendingActions.watch(this.listener);
    if (this.subscribed || !this.events?.on) return;
    for (const name of EVENTS) this.events.on(name, this.listener);
    this.events.on("conversation.updated", this.messageListener);
    if (this.store.list().some(r => r.pendingMessage)) this.changed();
    this.subscribed = true;
  }

  stop() {
    this.stopped = true;
    this.unwatch?.();
    this.unwatch = null;
    if (this.subscribed) {
      for (const name of EVENTS) this.events.off?.(name, this.listener);
      this.events.off?.("conversation.updated", this.messageListener);
      this.subscribed = false;
    }
    this.clearTimer("debounceTimer");
    this.clearTimer("wakeTimer");
    this.clearTimer("outcomesTimer");
  }

  /// Something the phone shows may have changed. One pass runs debounceMs
  /// after the first change of a burst.
  changed() {
    try {
      if (this.stopped) return;
      // Observe closes before debouncing delivery: a close and reopen may
      // otherwise collapse into a snapshot that still contains the same ID.
      let questions;
      try {
        const state = this.supervisor?.getState();
        if (state?.questionsAuthoritative !== false) questions = state?.questions;
      }
      catch (error) { this.report(`could not read supervisor state: ${error?.message ?? error}`); }
      if (Array.isArray(questions)) {
        const open = new Set(questions.filter((q) => (q?.status ?? "open") === "open").map((q) => q?.id));
        for (const registration of this.store.list()) {
          const notified = registration.notified.filter((id) => open.has(id));
          if (notified.length !== registration.notified.length) this.store.setNotified(registration.nodeId, notified);
        }
      }
      if (this.debounceTimer) return;
      this.debounceTimer = this.setTimer(() => {
        this.debounceTimer = null;
        void this.flush();
      }, this.timing.debounceMs);
    } catch (error) {
      this.report(`could not schedule: ${error?.message ?? error}`);
    }
  }

  /// The phone registered again. With a new pass (a rotated token, a
  /// reinstall) its old activity is not ours to update: syncActivity sees the
  /// pass differ and the next change starts a new one. The same pass (the
  /// phone's routine re-POST) keeps the activity as it is.
  registrationChanged(nodeId) {
    // The phone dismisses its Activity immediately. Forget it before the
    // debounce, even if the same pass opts back in before the next flush.
    if (this.store.get(nodeId)?.activities === false) this.forget(nodeId);
    this.changed();
  }

  forget(nodeId) {
    this.generations.set(nodeId, (this.generations.get(nodeId) ?? 0) + 1);
    this.live.delete(nodeId);
  }

  /// The owner revoked the phone, so the phone never ends its own activity.
  /// Ended here, best effort, before the registration (and with it the only
  /// way to reach that activity) is dropped. Never rejects.
  async endActivity(registration) {
    if (!registration || registration.renew || registration.activities === false || registration.noLiveActivity) return;
    const live = this.live.get(registration.nodeId);
    if (live?.pass !== registration.pass && !registration.activity?.startedAt) return;
    let state = null;
    try { state = this.supervisor.getState(); } catch { /* end it empty */ }
    const now = this.now();
    try {
      await this.sendActivity(registration, "activity-end", buildActivity(state, new Date(now)), { dismissAt: this.epoch(now) });
    } catch (error) {
      this.report(`could not end ${registration.nodeId}'s Live Activity: ${error?.message ?? error}`);
    }
  }

  /// Run a pass now. Overlapping calls coalesce into one more pass; the
  /// promise never rejects.
  flush() {
    if (this.flushing) {
      this.again = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again && !this.stopped);
      } catch (error) {
        this.report(`pass failed: ${error?.message ?? error}`);
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  async pass() {
    if (this.stopped) return;
    const registrations = this.store.list();
    if (!registrations.length) {
      this.live.clear();
      this.clearTimer("wakeTimer");
      return;
    }
    // A supervisor that cannot be read (or whose questions are not
    // authoritative) skips its alerts and activity, never the approvals.
    let state = null;
    let fleet = Boolean(this.supervisor);
    if (fleet) {
      try {
        state = this.supervisor.getState();
      } catch (error) {
        this.report(`could not read supervisor state: ${error?.message ?? error}`);
        fleet = false;
      }
    }
    if (state?.questionsAuthoritative === false) fleet = false;
    const approvals = this.readApprovals();
    if (!fleet && !approvals && !registrations.some(r => r.pendingMessage)) return;

    const now = this.now();
    const activity = buildActivity(state, new Date(now));
    const questions = Array.isArray(state?.questions)
      ? state.questions.filter((q) => typeof q?.id === "string" && q.id && (q.status ?? "open") === "open")
      : null;
    let wakeAt = null;
    const wakeBy = (due) => { if (due !== null && (wakeAt === null || due < wakeAt)) wakeAt = due; };
    for (const registration of registrations) {
      if (this.stopped) return;
      const generation = this.generations.get(registration.nodeId) ?? 0;
      const isCurrent = () => {
        const current = this.store.get(registration.nodeId);
        return !this.stopped && generation === (this.generations.get(registration.nodeId) ?? 0)
          && current?.pass === registration.pass && current?.key === registration.key;
      };
      if (!isCurrent()) continue;
      // Waiting for the phone to bring a new pass (POST /mobile/push answers
      // it renew: true); nothing more is sent with this one.
      if (registration.renew) {
        this.live.delete(registration.nodeId);
        continue;
      }
      const asks = await this.sendApprovals(registration, approvals, isCurrent);
      if (asks.backlog) wakeBy(now + ALERT_BACKLOG_MS);
      if (asks.stop) continue;
      const message = this.store.get(registration.nodeId)?.pendingMessage;
      if (message && registration.messages && registration.alerts) {
        let msgTitle = "OpenAGI";
        let msgBody = "A message is waiting for you.";
        let msgThreadKey = null;
        if (registration.previews === "full" && typeof this.messagePreview === "function") {
          try {
            const preview = this.messagePreview(message);
            if (preview && typeof preview === "object") {
              if (typeof preview.title === "string" && preview.title.trim()) msgTitle = capText(preview.title.trim(), ALERT_TITLE_MAX);
              if (typeof preview.body === "string" && preview.body.trim()) msgBody = capText(preview.body.trim(), ALERT_BODY_MAX);
              if (typeof preview.threadKey === "string" && preview.threadKey.trim()) msgThreadKey = preview.threadKey.trim();
            }
          } catch { /* fallback to generic message copy */ }
        }
        const plain = { questionId: message, title: msgTitle, body: msgBody,
          options: [], threadKey: msgThreadKey, canReply: Boolean(msgThreadKey) };
        const result = await this.send(registration, { type: "alert",
          sealed: sealPushEnvelope(registration.key, "alert", plain), collapseId: "message:" + message.split(":").at(-1) });
        if (!isCurrent()) continue;
        if (result === "error") wakeBy(now + RETRY_MS);
        else if (result === "ok") this.store.sentMessage(registration.nodeId, message);
        if (result === "gone" || result === "renew") continue;
      }
      if (!fleet) continue;
      const alerts = await this.sendAlerts(registration, questions, isCurrent);
      if (alerts.backlog) wakeBy(now + ALERT_BACKLOG_MS);
      if (alerts.stop) continue;
      wakeBy(await this.syncActivity(registration, activity, now, isCurrent));
    }
    this.scheduleWake(wakeAt);
    // Verified outcomes on their own: reading them can mean a slow request
    // to the fleet computer, which must never hold up approvals or
    // question alerts (sent above).
    if (fleet) this.kickOutcomes();
  }

  // stop: the registration is gone or needs a new pass. backlog: open
  // questions are left over the per-pass cap.
  async sendAlerts(registration, questions, isCurrent) {
    if (!isCurrent()) return { stop: true, backlog: false };
    if (!questions) return { stop: false, backlog: false };
    const open = new Set(questions.map((q) => q.id));
    // Pruned to open ids, so a question that closes and reopens alerts again.
    const notified = this.store.get(registration.nodeId).notified.filter((id) => open.has(id));
    this.store.setNotified(registration.nodeId, notified);
    // Permission affects delivery, not the history of questions that closed.
    if (registration.alerts === false || registration.questions === false) {
      return { stop: false, backlog: false };
    }
    // A question back from the owner's Later (snoozedAt) simply reappears: the
    // owner saw it before choosing Later, so it never alerts.
    const unsent = [...new Map(questions.filter((q) => !notified.includes(q.id) && q.needsYou !== false && !q.snoozedAt).map((q) => [q.id, q])).values()];
    const fresh = unsent.slice(0, ALERTS_PER_PASS);
    let sent = 0;
    for (const question of fresh) {
      const result = await this.send(registration, { type: "alert", sealed: this.sealAlert(registration.key, question, registration.previews, registration.approvals), collapseId: question.id });
      if (!isCurrent()) return { stop: true, backlog: false };
      if (result === "gone" || result === "renew") return { stop: true, backlog: false };
      // Retry unsent questions even if no new fleet event arrives.
      if (result !== "ok") break;
      // A watched event can prune a closed question while the relay is
      // answering. Never restore the pre-send snapshot over that pruning.
      const current = this.store.get(registration.nodeId).notified;
      const latest = this.supervisor.getState();
      if (latest?.questions?.some((q) => q.id === question.id && (q.status ?? "open") === "open")) {
        this.store.setNotified(registration.nodeId, [...new Set([...current, question.id])]);
      }
      sent += 1;
    }
    return { stop: false, backlog: unsent.length > sent };
  }

  /// Reads verified outcomes and sends their alerts, apart from the pass.
  /// One run at a time; `outcomesTask` is its promise.
  kickOutcomes() {
    if (this.stopped) return this.outcomesTask;
    if (this.outcomesTask) {
      // A read is in flight and may have been answered before whatever
      // prompted this call: read again once it is done.
      this.outcomesRerun = true;
      return this.outcomesTask;
    }
    this.outcomesRerun = false;
    this.outcomesTask = (async () => {
      try {
        const registrations = this.store.list();
        const outcomes = await this.readOutcomes(registrations);
        if (!outcomes) {
          // Not read (the fleet computer out of reach, say): look again, so a
          // verification is never left unalerted for want of another event.
          if (this.outcomesReadFailed && !this.stopped) {
            this.outcomesFailures = (this.outcomesFailures ?? 0) + 1;
            const delay = Math.min(OUTCOMES_RETRY_MAX_MS, ALERT_BACKLOG_MS * 2 ** Math.min(this.outcomesFailures - 1, 5));
            this.clearTimer("outcomesTimer");
            this.outcomesTimer = this.setTimer(() => {
              this.outcomesTimer = null;
              void this.kickOutcomes();
            }, delay);
          }
          return;
        }
        this.outcomesFailures = 0;
        let backlog = false;
        for (const registration of registrations) {
          if (this.stopped) return;
          const generation = this.generations.get(registration.nodeId) ?? 0;
          const isCurrent = () => {
            const current = this.store.get(registration.nodeId);
            return !this.stopped && generation === (this.generations.get(registration.nodeId) ?? 0)
              && current?.pass === registration.pass && current?.key === registration.key && !current?.renew;
          };
          const result = await this.sendOutcomes(registration, outcomes, isCurrent);
          backlog ||= result.backlog;
        }
        // Served from the cache: an outcome verified since the last read is
        // not in it. Look again when the cache runs out; a backlog sooner.
        // A full window: more are waiting past it; read on soon.
        if (this.outcomesRead?.full && !this.outcomesFromCache) backlog = true;
        const recheckAt = backlog ? this.now() + ALERT_BACKLOG_MS
          : (this.outcomesFromCache ? this.outcomesRead.at + OUTCOMES_READ_MS : null);
        if (recheckAt !== null && !this.stopped) {
          this.clearTimer("outcomesTimer");
          this.outcomesTimer = this.setTimer(() => {
            this.outcomesTimer = null;
            void this.kickOutcomes();
          }, Math.max(0, recheckAt - this.now()));
        }
      } catch (error) {
        this.report(`outcome alerts failed: ${error?.message ?? error}`);
      } finally {
        this.outcomesTask = null;
        // A rerun read within the cache's life is served from the cache, and
        // that schedules a fresh read when the cache runs out.
        if (this.outcomesRerun && !this.stopped) void this.kickOutcomes();
      }
    })();
    return this.outcomesTask;
  }

  // Verified outcomes, read only when some phone takes them. Null when they
  // cannot be read (that says nothing about what finished).
  async readOutcomes(registrations) {
    this.outcomesFromCache = false;
    // True only when a read was tried and failed (not: no phone wants them).
    this.outcomesReadFailed = false;
    // Phones waiting for a new pass are sent nothing, so their position
    // never moves; they must not hold the others back.
    const opted = registrations.filter((r) => r.outcomes === true && r.alerts !== false && !r.renew);
    if (!opted.length) return null;
    if (typeof this.supervisor?.getActiveWork !== "function") return null;
    // From the earliest point any phone still needs (its last alerted
    // outcome, or when it opted in), oldest first: a window never drops
    // outcomes not alerted yet.
    // Each phone's position is its last alerted outcome's time and id, so
    // outcomes sharing a verification time are never skipped or re-read.
    const starts = opted.map((r) => (r.outcomesThrough
      ? { ms: Date.parse(r.outcomesThrough), id: r.outcomesThroughId ?? "" }
      : { ms: Date.parse(r.outcomesSince ?? ""), id: "" })).filter((c) => Number.isFinite(c.ms));
    if (!starts.length) return null;
    const earliest = starts.reduce((a, b) => ((b.ms < a.ms || (b.ms === a.ms && b.id < a.id)) ? b : a));
    const verifiedSince = new Date(earliest.ms).toISOString();
    const verifiedAfterId = earliest.id;
    const cacheKey = `${verifiedSince}#${verifiedAfterId}`;
    // On a main, Active Work is a request to the fleet computer; passes can
    // come every few seconds, outcomes need not.
    const now = this.now();
    if (this.outcomesRead && this.outcomesRead.since === cacheKey && now - this.outcomesRead.at < OUTCOMES_READ_MS) {
      this.outcomesFromCache = true;
      return this.outcomesRead.value;
    }
    try {
      const work = await this.supervisor.getActiveWork({
        limit: OUTCOMES_WINDOW, includeDone: true, verifiedOnly: true, verifiedSince,
        ...(verifiedAfterId ? { verifiedAfterId } : {})
      });
      const value = verifiedOutcomes(work?.items);
      this.outcomesRead = { at: now, since: cacheKey, value, full: value.length >= OUTCOMES_WINDOW };
      return value;
    } catch (error) {
      this.report(`could not read verified outcomes: ${error?.message ?? error}`);
      this.outcomesReadFailed = true;
      return null;
    }
  }

  // One alert per verified outcome per phone, only for outcomes verified
  // after the phone opted in. The same per-pass cap as questions.
  async sendOutcomes(registration, outcomes, isCurrent) {
    if (!isCurrent()) return { stop: true, backlog: false };
    if (!outcomes || registration.outcomes !== true || registration.alerts === false) return { stop: false, backlog: false };
    const since = Date.parse(registration.outcomesSince ?? "");
    if (!Number.isFinite(since)) return { stop: false, backlog: false };
    const current = this.store.get(registration.nodeId);
    const notified = new Set(current?.outcomesNotified ?? []);
    // This phone's own position (last alerted outcome's time and id): a read
    // that starts further back for another phone never replays its alerts,
    // even past the last 200 notified ids.
    const throughMs = Date.parse(current?.outcomesThrough ?? "");
    const throughId = current?.outcomesThroughId ?? "";
    const pastCursor = (it) => {
      if (!Number.isFinite(throughMs)) return true;
      const ms = Date.parse(it.verifiedAt);
      return ms > throughMs || (ms === throughMs && it.id > throughId);
    };
    const unsent = outcomes.filter((it) => Date.parse(it.verifiedAt) > since && !notified.has(it.id) && pastCursor(it));
    const fresh = unsent.slice(0, ALERTS_PER_PASS);
    let sent = 0;
    for (const item of fresh) {
      const plain = buildOutcomeAlert(item, { previews: registration.previews });
      const result = await this.send(registration, { type: "alert", sealed: sealPushEnvelope(registration.key, "alert", plain), collapseId: plain.questionId });
      if (!isCurrent()) return { stop: true, backlog: false };
      if (result === "gone" || result === "renew") return { stop: true, backlog: false };
      if (result !== "ok") break;
      const current = this.store.get(registration.nodeId)?.outcomesNotified ?? [];
      // Sent oldest first, so this phone's read position only moves forward.
      this.store.setOutcomesNotified(registration.nodeId, [...current, item.id], item.verifiedAt, item.id);
      sent += 1;
    }
    return { stop: false, backlog: unsent.length > sent };
  }

  // Pending actions waiting on the owner, oldest first, or null when they
  // cannot be read (that says nothing about which were decided).
  readApprovals() {
    if (typeof this.pendingActions?.list !== "function") return null;
    try {
      return this.pendingActions.list({ status: "pending" }).filter(approvalNeedsOwner).reverse();
    } catch (error) {
      this.report(`could not read pending actions: ${error?.message ?? error}`);
      return null;
    }
  }

  // The approval twin of sendAlerts. One alert per card id: a card the agent
  // raises again with the same arguments is the same card (enqueue reuses
  // it), so it is never alerted twice.
  async sendApprovals(registration, approvals, isCurrent) {
    if (!isCurrent()) return { stop: true, backlog: false };
    if (!approvals) return { stop: false, backlog: false };
    const pending = new Set(approvals.map((a) => a.id));
    const notified = this.store.get(registration.nodeId).approvalsNotified.filter((id) => pending.has(id));
    this.store.setApprovalsNotified(registration.nodeId, notified);
    if (registration.alerts === false || registration.approvals !== true) return { stop: false, backlog: false };
    const unsent = [...new Map(approvals.filter((a) => !notified.includes(a.id)).map((a) => [a.id, a])).values()];
    const fresh = unsent.slice(0, ALERTS_PER_PASS);
    let sent = 0;
    for (const action of fresh) {
      const result = await this.send(registration, { type: "alert", sealed: this.sealApproval(registration.key, action, registration.previews), collapseId: action.id });
      if (!isCurrent()) return { stop: true, backlog: false };
      if (result === "gone" || result === "renew") return { stop: true, backlog: false };
      if (result !== "ok") break;
      // A card decided while the relay answered is pruned on the next pass.
      const current = this.store.get(registration.nodeId).approvalsNotified;
      this.store.setApprovalsNotified(registration.nodeId, [...current, action.id]);
      sent += 1;
    }
    return { stop: false, backlog: unsent.length > sent };
  }

  // Returns when the next pass is due for this registration, or null.
  async syncActivity(registration, activity, now, isCurrent) {
    if (!isCurrent()) return null;
    const { nodeId } = registration;
    const t = this.timing;
    if (registration.activities === false || registration.noLiveActivity) {
      this.live.delete(nodeId);
      this.store.setActivity(nodeId, registration.pass, null);
      return null;
    }
    let live = this.live.get(nodeId) ?? null;
    if (live && live.pass !== registration.pass) {
      this.live.delete(nodeId);
      live = null;
    }
    if (!live) {
      // Read fresh, not from the pass's snapshot: an end earlier in this pass
      // (the 7.5 h restart) has already cleared it.
      const saved = this.store.get(nodeId);
      const startedAt = saved?.pass === registration.pass ? Date.parse(saved.activity?.startedAt ?? "") : NaN;
      if (Number.isFinite(startedAt)) {
        // A daemon restart: the phone still shows the activity we started.
        // What it shows is unknown, so the next pass updates it at once.
        live = { pass: registration.pass, startedAt, lastHash: null, lastSentAt: -Infinity, lastYou: Infinity, idleSince: null };
        this.live.set(nodeId, live);
      }
    }
    const isDirect = registration.activityMode === "direct";
    const active = activeCount(activity);
    const hash = contentHash(activity);
    const observedAt = Date.parse(activity.observedAt ?? "");
    const staleAt = this.epoch(Number.isFinite(observedAt) ? observedAt + t.staleAfterMs : now);

    if (!live) {
      if (active === 0) return null;
      const result = isDirect
        ? await this.sendActivity(registration, "activity-update", activity, { staleAt, priority: 10 })
        : await this.sendActivity(registration, "activity-start", activity, { staleAt });
      if (!isCurrent()) return null;
      if (result !== "ok") return result === "error" ? now + RETRY_MS : null;
      this.live.set(nodeId, { pass: registration.pass, startedAt: now, lastHash: hash, lastSentAt: now, lastYou: activity.counts.you, idleSince: null });
      this.store.setActivity(nodeId, registration.pass, { startedAt: new Date(now).toISOString() });
      return isDirect ? null : now + t.restartAfterMs;
    }

    if (!isDirect && active > 0 && now - live.startedAt >= t.restartAfterMs) {
      const ended = await this.sendActivity(registration, "activity-end", activity, { dismissAt: this.epoch(now) });
      if (!isCurrent()) return null;
      if (ended !== "ok") return now + RETRY_MS;
      this.live.delete(nodeId);
      this.store.setActivity(nodeId, registration.pass, null);
      return this.syncActivity(registration, activity, now, isCurrent);
    }

    if (active === 0) {
      live.idleSince ??= now;
      if (now - live.idleSince >= t.endAfterIdleMs) {
        const ended = await this.sendActivity(registration, "activity-end", activity, { dismissAt: this.epoch(now + t.dismissAfterMs) });
        if (!isCurrent()) return null;
        if (ended !== "ok") return now + RETRY_MS;
        this.live.delete(nodeId);
        this.store.setActivity(nodeId, registration.pass, null);
        return null;
      }
    } else {
      live.idleSince = null;
    }

    let due = active === 0
      ? live.idleSince + t.endAfterIdleMs
      : (isDirect ? null : live.startedAt + t.restartAfterMs);
    if (hash !== live.lastHash) {
      const nextAllowed = live.lastSentAt + t.updateEveryMs;
      if (now >= nextAllowed) {
        const rose = activity.counts.you > live.lastYou;
        const result = await this.sendActivity(registration, "activity-update", activity, {
          staleAt,
          ...(rose ? { priority: 10 } : {})
        });
        if (!isCurrent()) return null;
        if (result === "ok") Object.assign(live, { lastHash: hash, lastSentAt: now, lastYou: activity.counts.you });
        else if (result === "error") due = due === null ? now + RETRY_MS : Math.min(due, now + RETRY_MS);
      } else {
        // The trailing send: the wake pass reads the latest state then.
        due = due === null ? nextAllowed : Math.min(due, nextAllowed);
      }
    }
    return due;
  }

  sendActivity(registration, type, activity, extra) {
    let plain = activity;
    let sealed = sealPushEnvelope(registration.key, "activity", plain);
    if (sealed.length > SEALED_MAX) {
      // Shed optional verbose fields first so all rows still fit inside APNs 4 KB budget.
      plain = {
        ...plain,
        rows: plain.rows.map(({ key, title, group, waitingOn, since, questionId }) => ({
          key, title, group, waitingOn: waitingOn ? capText(waitingOn, WAITING_ON_MAX) : null, since,
          ...(questionId ? { questionId } : {})
        }))
      };
      sealed = sealPushEnvelope(registration.key, "activity", plain);
    }
    while (sealed.length > SEALED_MAX && plain.rows.length) {
      plain = { ...plain, rows: plain.rows.slice(0, -1) };
      sealed = sealPushEnvelope(registration.key, "activity", plain);
    }
    return this.send(registration, { type, sealed, ...extra });
  }

  sealAlert(key, question, previews = "full", approvals = false) {
    const plain = buildAlert(question, { previews, approvals });
    const sealed = sealPushEnvelope(key, "alert", plain);
    // Title and body are capped; only many long options can overflow. The
    // alert still says the supervisor needs the owner, and a tap opens it.
    return sealed.length > SEALED_MAX ? sealPushEnvelope(key, "alert", { ...plain, options: [] }) : sealed;
  }

  sealApproval(key, action, previews = "full") {
    return sealPushEnvelope(key, "approval", buildApproval(action, { previews }));
  }

  // "ok" | "gone" | "renew" | "error". Never throws, never logs a body.
  async send(registration, body) {
    // One overlong or non-header-safe ID would otherwise be rejected on
    // every retry, indefinitely blocking the rest of that alert batch.
    if (body.collapseId && !/^[\x21-\x7e]{1,64}$/.test(body.collapseId)) {
      body = { ...body, collapseId: crypto.createHash("sha256").update(body.collapseId).digest("hex") };
    }
    const record = (result, error = null, apnsId = null) => {
      try {
        this.store.recordDelivery?.(registration.nodeId, registration.pass, {
          type: body.type, collapseId: body.collapseId, result, error, apnsId
        });
      } catch { this.report("could not save the push receipt"); }
    };
    let response;
    try {
      response = await this.fetch(`${this.relayUrl}/v1/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pass: registration.pass, ...body }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      });
    } catch (error) {
      record("error", "relay_unreachable");
      this.report(`relay unreachable: ${error?.message ?? error}`);
      return "error";
    }
    let json = null;
    try { json = await response.json(); } catch { /* not JSON */ }
    if (json?.gone === true) {
      record("gone", json.error || "gone", json.apnsId);
      // Only the device token going means the phone is gone. A gone Live
      // Activity channel or start token leaves its alerts working.
      if (body.type === "alert") {
        this.dropGone(registration, json.error);
        return "gone";
      }
      this.alertsOnly(registration);
      return "error";
    }
    if (response.ok && json?.ok === true) {
      record("ok", null, json.apnsId);
      this.reported.clear();
      return "ok";
    }
    if (response.status === 400 && RENEW_ERRORS.has(json?.error)) {
      record("renew", json.error, json.apnsId);
      this.live.delete(registration.nodeId);
      try { this.store.markRenew(registration.nodeId, registration.pass); } catch (error) {
        this.report(`could not record a pass to renew: ${error?.message ?? error}`);
      }
      this.report(`relay refused ${registration.nodeId}'s pass (${json.error}); waiting for the phone to renew it`);
      return "renew";
    }
    // The pass was registered without a push-to-start token: alerts only.
    if (response.status === 400 && json?.error === "no_live_activity") {
      record("error", json.error, json.apnsId);
      this.alertsOnly(registration);
      return "error";
    }
    const code = typeof json?.error === "string" && /^[A-Za-z0-9_]{1,50}$/.test(json.error) ? json.error : `HTTP ${response.status}`;
    record("error", code, json?.apnsId);
    this.report(`relay refused ${body.type}: ${code}`);
    return "error";
  }

  alertsOnly(registration) {
    this.live.delete(registration.nodeId);
    try { this.store.markNoLiveActivity(registration.nodeId, registration.pass); } catch (error) {
      this.report(`could not record an alerts-only pass: ${error?.message ?? error}`);
    }
  }

  // Only the pass the send used: a phone that re-registered meanwhile keeps
  // its new registration.
  dropGone({ nodeId, pass, env }, reason) {
    if (this.live.get(nodeId)?.pass === pass) this.live.delete(nodeId);
    let removed = false;
    try {
      removed = this.store.removeIfPass(nodeId, pass);
    } catch (error) {
      this.report(`could not remove a gone registration: ${error?.message ?? error}`);
    }
    if (removed) {
      const code = ["BadDeviceToken", "Unregistered", "apns_410"].includes(reason) ? reason : "gone";
      this.log(`[openagi] mobile push: APNs rejected alert (${env}, ${code}); removed registration`);
    }
  }

  scheduleWake(at) {
    this.clearTimer("wakeTimer");
    if (at === null || this.stopped) return;
    this.wakeTimer = this.setTimer(() => {
      this.wakeTimer = null;
      void this.flush();
    }, Math.max(0, at - this.now()));
  }

  setTimer(fn, ms) {
    const handle = this.timers.setTimeout(fn, ms);
    handle?.unref?.();
    return handle;
  }

  clearTimer(name) {
    if (this[name]) this.timers.clearTimeout(this[name]);
    this[name] = null;
  }

  // APNs stale-date and dismissal-date are UNIX seconds.
  epoch(ms) {
    return Math.floor(ms / 1000);
  }

  // One line per distinct problem until a send succeeds again.
  report(message) {
    if (this.reported.has(message)) return;
    if (this.reported.size >= REPORTED_MAX) this.reported.clear();
    this.reported.add(message);
    this.log(`[openagi] mobile push: ${message}`);
  }
}
