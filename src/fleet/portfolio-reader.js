// A raw portfolio is hundreds of KB. Paginate before the provider clips the
// JSON. Keep each decision intact and bind continuations to the same read.
import { randomUUID } from "node:crypto";
import { TOOL_OUTPUT_MAX_CHARS } from "../context-trim.js";
import { redactSecrets } from "./contracts.js";

const BUDGET = TOOL_OUTPUT_MAX_CHARS - 2500;
// A full fleet audit may need several model/tool turns. Keep the immutable
// page snapshot alive long enough for the next cursor to arrive; the source
// portfolio itself is still a point-in-time read and is never silently mixed
// with a later scan.
export const PORTFOLIO_CURSOR_TTL_MS = 30 * 60 * 1000;
const size = value => JSON.stringify(value).length;
const clip = (s, n) => {
  if (typeof s !== "string" || !s.trim()) return undefined;
  const t = redactSecrets(s.trim());
  if (t.length <= n) return t;
  return t.slice(0, Math.floor(n * 0.6)) + " […] " + t.slice(-Math.floor(n * 0.4));
};
const links = (xs, limit = 3) => (xs ?? []).map(x => typeof x === "string" ? x : x?.url)
  .filter(s => s && s.length <= 320).slice(0, limit);
const lines = xs => xs?.length ? xs.slice(0, 3).map(s => clip(s, 230)) : undefined;

function decision(q, p) {
  const v = q.decisionView;
  const s = v?.status;
  const options = v?.decision?.options?.map(o => ({
    option: clip(o.label ?? o.value, 100), consequence: clip(o.consequence, 140),
    ...(o.recommended ? { recommended: true } : {})
  })) ?? q.options;
  return {
    questionId: q.id, project: p.name, priority: p.priority, title: q.title,
    goal: clip(v?.goal?.text ?? q.goal, 360), askedAt: q.agentAskedAt ?? q.createdAt,
    checked: clip(q.checked, 360),
    reported: lines(s?.done), blocked: lines(s?.blocked), unverified: lines(s?.unverified),
    decision: clip(v?.decision?.question ?? q.body, 480),
    separateQuestions: q.questionItems?.map(i => ({ question: clip(i.question, 320), status: i.state?.status })),
    options: options?.length ? options : undefined,
    recommendation: clip(v ? v.recommendation?.label : q.recommendation, 210),
    why: clip(v?.recommendation?.why, 260),
    recommendationSource: q.recommendationSource ?? undefined,
    evidence: links(q.evidence ?? v?.evidence), media: links(q.media ?? v?.media),
    agent: clip(q.originalMessage, 680),
    source: !q.originalMessage ? "unavailable" : q.originalMessageTruncated ? "excerpt"
      : q.originalMessage.length > 680 ? "preview" : "full"
  };
}

function records(p) {
  const rows = [];
  const seen = new Set();
  for (const project of p.projects) {
    for (const q of project.openQuestions ?? []) {
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      rows.push({ decision: decision(q, project) });
    }
  }
  for (const o of p.orphanedDecisions ?? []) rows.push({ orphan: o });
  for (const x of p.projects) {
    const c = x.counts ?? {};
    rows.push({ project: {
      name: x.name, priority: x.priority, pinned: x.pinned, stage: x.stage ?? x.status,
      goal: clip(x.goal, 170), status: clip(x.stageReason ?? x.headline, 180),
      running: c.running, blocked: c.blocked, stalled: c.stalled, needsYou: c.needsYou,
      needsFollowUp: x.needsFollowUp, goalStatus: x.goalStatus, lastActivity: x.latestActivityAt,
      evidenceUrls: x.pinned ? links(x.evidenceUrls) : undefined,
      recentMedia: x.pinned ? links(x.recentMedia) : undefined
    } });
  }
  for (const x of p.shippedLast24h ?? []) rows.push({ shippedLast24h: x });
  for (const x of p.projects) {
    for (const b of x.blockedItems ?? []) rows.push({ blocker: {
      project: x.name, title: b.title, why: clip(b.reason, 200), state: b.state,
      failureKind: b.failureKind, threadKey: b.threadKey
    } });
  }
  return rows;
}

// For explicit source reads return only this question, never a substitute
// from another thread. Account for JSON escaping even for control characters.
function sourceDetail(p, id) {
  const project = p.projects.find(p => p.openQuestions?.some(q => q.id === id));
  const q = project?.openQuestions.find(q => q.id === id);
  if (!q) return { questionId: id, error: "No open question with that id in this portfolio." };
  const view = q.decisionView;
  const { agent: _preview, ...record } = decision(q, project);
  const out = {
    ...record, threadKey: q.threadKey, originalMessage: clip(q.originalMessage, 12000),
    originalMessageTruncated: Boolean(q.originalMessageTruncated || q.originalMessage?.length > 12000),
    decision: view?.decision?.question ?? record.decision,
    options: view?.decision?.options?.map(({ value, label, consequence, recommended }) => ({ value, label, consequence, recommended })) ?? q.options,
    why: view?.recommendation?.why ?? record.why,
    separateQuestions: q.questionItems?.map(i => ({
      question: i.question, status: i.state?.status,
      options: i.options, recommendation: i.recommendation, evidence: links(i.evidence, 6)
    })),
    evidence: links(q.evidence ?? view?.evidence, 6), media: links(q.media ?? view?.media, 6)
  };
  out.source = !out.originalMessage ? "unavailable" : out.originalMessageTruncated ? "excerpt" : "full";
  if (out.originalMessage) {
    for (let n = 10000; size(out) > BUDGET && n >= 1000; n -= 1000) {
      out.originalMessage = clip(q.originalMessage, n);
      out.originalMessageTruncated = true;
      out.source = "excerpt";
    }
  }
  // If all the detail and a source excerpt cannot fit in one tool result,
  // return the complete main decision and explicitly label the partial items.
  if (size(out) > BUDGET && out.separateQuestions?.length) {
    out.separateQuestions = out.separateQuestions.map(({ question, status }) => ({ question: clip(question, 400), status }));
    out.separateQuestionsTruncated = true;
  }
  return out;
}

export function portfolioReader(supervisor) {
  const snapshots = new Map();
  return async (args = {}, context = {}) => {
    const now = Date.now();
    for (const [key, s] of snapshots) if (s.until < now) snapshots.delete(key);
    const session = context?.sessionId ?? null;
    let key, snapshot, offset = 0;
    if (args.cursor) {
      const [token, start] = args.cursor.split(":");
      key = token;
      snapshot = snapshots.get(key);
      offset = Number(start);
      if (!snapshot || session !== snapshot.session || !Number.isSafeInteger(offset) ||
          offset < 0 || offset >= snapshot.pages.length) {
        return { error: "Portfolio cursor expired or invalid. Restart with limit 100; coverage is incomplete." };
      }
    } else {
      const p = await supervisor.getPortfolio({
        project: typeof args.project === "string" && args.project.trim() ? args.project.trim() : null,
        limit: Number.isInteger(args.limit) ? args.limit : 60
      });
      if (args.questionId) return sourceDetail(p, args.questionId);
      if (size(p) <= BUDGET || !Array.isArray(p.projects)) return p;
      key = randomUUID();
      const rows = records(p);
      const header = { at: p.snapshotAt ?? p.at, totals: p.totals, freshness: p.freshness?.status,
        projectsOmitted: Math.max(0, (p.summary?.totalProjects ?? p.projects.length) - p.projects.length),
        overdue: p.summary?.overduePinnedGoals?.slice(0, 30).map(g => clip(g.name ?? g.projectName ?? g.id, 80)),
        totalRecords: rows.length };
      // Precompute page boundaries so a scheduled run can use several
      // read-only calls in one model hop, and never split a decision.
      const pages = [[]];
      const capacity = BUDGET - size(header) - 1400;
      if (capacity < 2000) return { error: "Oversized portfolio metadata. Read by project; coverage is incomplete." };
      let used = 0;
      for (let r of rows) {
        if (size(r) + 1 > capacity) {
          r = { incomplete: true, questionId: r.decision?.questionId,
            project: clip(r.decision?.project ?? r.project?.name, 160),
            reason: "Oversized record. Read its source separately before advising." };
        }
        const length = size(r) + 1;
        if (used + length > capacity) {
          pages.push([]);
          used = 0;
        }
        pages.at(-1).push(r);
        used += length;
      }
      snapshot = { session, pages, header, until: now + PORTFOLIO_CURSOR_TTL_MS };
      if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value);
      snapshots.set(key, snapshot);
    }
    const { header, pages } = snapshot;
    const after = pages.slice(offset + 1);
    const cursors = after.slice(0, 10).map((_, i) => key + ":" + (offset + i + 1));
    return { ...header, page: offset + 1, pages: pages.length,
      remaining: after.reduce((n, items) => n + items.length, 0),
      nextCursor: cursors[0] ?? null, moreCursors: cursors,
      instructions: "Read each unseen moreCursors entry once using fleet_portfolio({cursor}) in parallel. Check pages and projectsOmitted before claiming coverage. Fetch previews with {questionId,limit:100}. Preserve each decision and caveat. A merge is not delivery.",
      records: pages[offset] };
  };
}
