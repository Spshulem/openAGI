// One merge attempt per pull request at a time, across every card that
// names it. The owner's Merge and Admin Merge both run here: a second click,
// or a click on a duplicate card for the same PR, joins the attempt already
// running and gets its outcome, instead of starting another or doing nothing.
// Each attempt keeps its last outcome (pending, merged, or halted with
// GitHub's or the preflight's exact reason) so every card for that PR, on
// every surface, can say what happened. In memory only: GitHub stays the
// source of truth, and the action log keeps the history.
import { randomBytes } from "node:crypto";

// A finished attempt is shown on its PR's open cards for this long.
export const MERGE_ATTEMPT_SHOWN_MS = 6 * 60 * 60_000;
const MAX_TRACKED = 200;
const DETAIL_MAX = 600;

// "Owner/Repo#12" and "owner/repo#12" are one PR.
export function mergeAttemptKey(prRef) {
  const m = /^\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\s*$/.exec(String(prRef ?? ""));
  return m ? `${m[1].toLowerCase()}#${Number(m[2])}` : null;
}

function outcomeStatus(outcome) {
  const status = String(outcome?.status ?? "");
  if (status === "merged" || status === "already_merged") return "merged";
  if (status === "preview") return "previewed";
  if (status === "watching_ci" || status === "queued_when_green") return "watching";
  return "halted";
}

export class MergeAttempts {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.byPr = new Map();
    // Admin Merge previews are read-only and joined among themselves only.
    this.previews = new Map();
  }

  // The attempt (running or finished) for this PR, or null.
  get(prRef) {
    const key = mergeAttemptKey(prRef);
    return key ? this.byPr.get(key) ?? null : null;
  }

  running(prRef) {
    const attempt = this.get(prRef);
    return attempt?.status === "pending" ? attempt : null;
  }

  // Runs fn once per PR at a time. A caller arriving while it runs joins it:
  // { attempt, outcome, joined }. fn's own throw finishes the attempt as
  // halted and is rethrown to the caller that started it.
  async run(prRef, { kind, headSha = null, questionId = null, by = null } = {}, fn) {
    const key = mergeAttemptKey(prRef);
    if (!key) return { attempt: null, outcome: await fn(null), joined: false };
    const current = this.byPr.get(key);
    if (current?.status === "pending") return this.join(current, questionId);
    const attempt = {
      id: `ma_${randomBytes(6).toString("hex")}`,
      prRef: String(prRef).trim(),
      kind,
      headSha: headSha ? String(headSha) : null,
      by,
      questionIds: questionId ? [questionId] : [],
      clicks: 1,
      status: "pending",
      startedAt: new Date(this.now()).toISOString(),
      finishedAt: null,
      reason: null,
      detail: null,
      retryAt: null,
      actionId: null
    };
    this.byPr.set(key, attempt);
    this.trim();
    attempt.promise = (async () => fn(attempt))();
    try {
      const outcome = await attempt.promise;
      this.finish(attempt, outcome);
      return { attempt, outcome, joined: false };
    } catch (error) {
      this.finish(attempt, { status: "halted", reason: "supervisor_error", detail: String(error?.message ?? error ?? "error") });
      throw error;
    }
  }

  async join(attempt, questionId) {
    attempt.clicks += 1;
    if (questionId && !attempt.questionIds.includes(questionId)) attempt.questionIds.push(questionId);
    try {
      return { attempt, outcome: await attempt.promise, joined: true };
    } catch (error) {
      return { attempt, outcome: { ok: false, status: "halted", reason: "supervisor_error", detail: String(error?.message ?? error ?? "error") }, joined: true };
    }
  }

  // Admin Merge preview: one live preflight per PR at a time; a second
  // preview click shares its answer.
  async preview(prRef, fn) {
    const key = mergeAttemptKey(prRef);
    if (!key) return { outcome: await fn(), joined: false };
    const running = this.previews.get(key);
    if (running) return { outcome: await running, joined: true };
    const promise = (async () => fn())();
    this.previews.set(key, promise);
    try {
      return { outcome: await promise, joined: false };
    } finally {
      if (this.previews.get(key) === promise) this.previews.delete(key);
    }
  }

  // A preview's refusal is the PR's latest outcome too (no merge ran), so a
  // card can say why Admin Merge was not offered; a running merge is never
  // overwritten by it.
  notePreview(prRef, outcome, { questionId = null } = {}) {
    const key = mergeAttemptKey(prRef);
    if (!key || this.byPr.get(key)?.status === "pending") return null;
    const attempt = {
      id: `ma_${randomBytes(6).toString("hex")}`,
      prRef: String(prRef).trim(),
      kind: "admin_merge_preview",
      headSha: outcome?.plan?.headSha ?? null,
      by: "owner",
      questionIds: questionId ? [questionId] : [],
      clicks: 1,
      status: "pending",
      startedAt: new Date(this.now()).toISOString(),
      finishedAt: null,
      reason: null,
      detail: null,
      retryAt: null,
      actionId: null
    };
    this.finish(attempt, outcome);
    this.byPr.set(key, attempt);
    this.trim();
    return attempt;
  }

  finish(attempt, outcome) {
    attempt.status = outcomeStatus(outcome);
    attempt.finishedAt = new Date(this.now()).toISOString();
    attempt.reason = outcome?.reason ?? (attempt.status === "merged" ? outcome?.status ?? "merged" : null);
    attempt.detail = String(outcome?.detail ?? "").slice(0, DETAIL_MAX) || null;
    attempt.retryAt = outcome?.retryAt ?? null;
    if (outcome?.headRefOid || outcome?.plan?.headSha) attempt.headSha = outcome.headRefOid ?? outcome.plan.headSha;
  }

  // What a card shows for its PR: the running attempt, or the last one
  // while it is recent. JSON-safe.
  view(prRef) {
    const attempt = this.get(prRef);
    if (!attempt) return null;
    if (attempt.status !== "pending") {
      const finished = Date.parse(attempt.finishedAt ?? "");
      if (!Number.isFinite(finished) || this.now() - finished > MERGE_ATTEMPT_SHOWN_MS) return null;
    }
    return {
      id: attempt.id,
      prRef: attempt.prRef,
      kind: attempt.kind,
      status: attempt.status,
      headSha: attempt.headSha,
      clicks: attempt.clicks,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
      reason: attempt.reason,
      retryAt: attempt.retryAt,
      detail: attempt.status === "pending" ? pendingDetail(attempt) : attempt.detail,
      questionIds: [...attempt.questionIds],
      actionId: attempt.actionId
    };
  }

  trim() {
    while (this.byPr.size > MAX_TRACKED) this.byPr.delete(this.byPr.keys().next().value);
  }
}

function pendingDetail(attempt) {
  const what = attempt.kind === "admin_merge" ? "Admin Merge" : "Merge";
  const at = String(attempt.startedAt ?? "").slice(11, 16);
  const head = attempt.headSha ? ` at ${String(attempt.headSha).slice(0, 7)}` : "";
  return `${what} of ${attempt.prRef}${head} is running (started ${at} UTC): checking the PR live on GitHub first. Its result will show here.`;
}
