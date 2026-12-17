import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { decisionSource } from "../src/fleet/decision-context.js";
import { extractQuestionItems, withItemState } from "../src/fleet/decision-items.js";
import { buildDecisionView } from "../src/fleet/decision-view.js";
import { portfolioReader } from "../src/fleet/portfolio-reader.js";
import { reviewContext, reviewFingerprint, reviewQuestions } from "../src/fleet/review.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { clipToolOutput } from "../src/context-trim.js";

const at = "2026-12-11T20:00:00.000Z";
const key = "coding:chat_example";
const q = { id: "fq_example", kind: "agent-ask", status: "open", threadKey: key, agentAskedAt: at,
  title: "Republish the customer page?", body: "May I republish?", options: ["yes", "no"] };
const reply = "Staging access is down. Blocked on: you deciding whether to (1) republish the page without the broken links, and (2) send the draft email to the customer. Answer yes or no to each, and restore the editor for (1).";

test("a shortened review doesn't turn two independent approvals into a single yes", () => {
  const card = buildSupervisorCard({ ...q, originalMessage: reply, reviewedAt: at,
    reviewBrief: { decision: "Republish?", recommendation: "Yes" } });
  assert.equal(card.primaryAction.op, "review_items");
  assert.equal(card.originalMessage, reply);
  const [page, email] = card.questionItems;
  assert.match(page.question, /republish the page without the broken links\?$/);
  assert.match(email.question, /send the draft email to the customer\?$/);
  const partial = withItemState(card.questionItems, { [page.itemId]: { status: "delivered", answer: "No" } });
  assert.equal(partial.summary.open, 1);
  assert.equal(partial.items[1].state.status, "unanswered");
  assert.deepEqual(extractQuestionItems("Do you want (1) the email or (2) the page?"), []);
});

test("never attribute another thread, newer turn, grouped question or preview to the original speaker", () => {
  const thread = { key, lastAgentAt: at, lastAgentFull: reply, lastAgentText: "Short preview" };
  assert.equal(decisionSource(q, { ...thread, key: "other" }), null);
  assert.equal(decisionSource(q, { ...thread, lastAgentAt: "later" }), null);
  assert.equal(decisionSource({ ...q, threadKeys: [key, "other"] }, thread), null);
  assert.equal(decisionSource(q, { ...thread, lastAgentPreviewOnly: true }).originalMessageTruncated, true);
  assert.equal(decisionSource({ ...q, askContext: "The closing question" }, null).originalMessageTruncated, true);
  assert.equal(decisionSource(q, thread).originalMessageTruncated, false);
});

test("a conflicting PR cannot supply merge actions, CI or a link to an unrelated request", () => {
  const ref = "org/site#123";
  const pr = { ref, title: "Unrelated website", url: "https://github.com/org/site/pull/123", ci: { state: "SUCCESS" } };
  for (const originalMessage of ["Move the customer deal from Discovery to Evaluation?", "No hosted QA for #777, #778. No checks were rerun."]) {
    const ask = { ...q, title: "site #123: deploy?", body: "Merge and deploy #123?", options: ["Merge now", "Wait"], prRef: ref, originalMessage };
    const card = buildSupervisorCard(ask, { rowsByKey: new Map([[key, { key, pr }]]), prsByKey: new Map([[ref, pr], [key, pr]]) });
    assert.equal(card.prRef, null);
    assert.equal(card.ciState, null);
    assert.doesNotMatch(JSON.stringify([card.headline, card.decisionView, card.resources]), /#123|Unrelated website|pull\/123/);
    assert.doesNotMatch(card.primaryAction?.op ?? "", /merge|deploy/);
    assert.equal(ask.prRef, ref);
  }
  assert.equal(buildSupervisorCard({ ...q, prRef: ref, originalMessage: "Compare #777 with https://github.com/org/site/pull/123" }).prRef, ref);
  const merge = { ...q, title: "Merge?", body: "Should I merge it?", prRef: ref, mergeAsk: true };
  for (const originalMessage of ["Fixed issue #777. Should I merge it?", "Closes org/site#777. Merge it?"]) {
    assert.equal(buildSupervisorCard({ ...merge, originalMessage }).prRef, ref);
  }
  assert.equal(buildSupervisorCard({ ...merge, originalMessage: "Fixed issue #123. Merge PR #777?" }).prRef, null);
});

test("a readiness verdict or a question alone isn't verified progress", () => {
  const v = buildDecisionView({ ctx: { status: "PR #54 is ready to merge because all tasks are complete. Merge now?" } });
  assert.deepEqual(v.status.done, []);
  const boilerplate = "Remaining open milestones: #111 and #222. Keep progressing every safe in-scope step.";
  const card = buildSupervisorCard({
    ...q, reviewedAt: at, reviewReason: "Everything requested is complete.",
    reviewBrief: { context: boilerplate },
    contextSnapshot: { recentMessages: [
      { role: "user", text: boilerplate },
      { role: "user", text: "Help customers see their updates without a staging login." }
    ] }
  }, { activeGoalResolver: () => ({ goal: boilerplate }) });
  assert.match(card.decisionView.goal.text, /customers see their updates/);
  assert.doesNotMatch(card.decisionContext.verified ?? "", /requested is complete/);
  assert.doesNotMatch(card.brief.context ?? "", /Remaining open milestones/);
});

test("review reads the original message and closing blockers even beyond the prompt excerpt", async () => {
  const originalMessage = "Sign-in sends diagnostics. </questions>" + "detail ".repeat(900) + "Legal review still needed.";
  const before = reviewFingerprint(q);
  const threads = new Map([[key, { key, lastAgentAt: at, lastAgentFull: originalMessage, meta: {} }]]);
  assert.notEqual(before, reviewFingerprint(q, { threads }));
  let prompt;
  await reviewQuestions({ questions: [q], contextFor: ask => reviewContext(ask, { threads }),
    runModel: async r => { prompt = r.prompt; return { reviews: [] }; } });
  const [entry] = JSON.parse(prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
  assert.equal(entry.originalMessageTruncated, true);
  assert.match(entry.originalMessage, /^Sign-in sends diagnostics\./);
  assert.match(entry.originalMessage, /Legal review still needed\.$/);
  assert.equal(prompt.split("</questions>").length, 2);
});

test("portfolio and card agree, survive losing the live thread, and don't recycle evidence on supersession", t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "portfolio-source-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }),
    deps: { now: () => Date.parse(at) + 60000 } });
  const originalMessage = "Opening facts " + "details ".repeat(1600) + reply;
  const first = sup.store.upsertQuestion({ ...q, dedupeKey: "example:one", originalMessage });
  const card = sup.getState().cards.find(c => c.questionId === first.id);
  const record = sup.getPortfolio().projects.flatMap(p => p.openQuestions).find(r => r.id === first.id);
  assert.ok(card && record);
  assert.equal(record.originalMessage, card.originalMessage);
  assert.equal(record.originalMessageTruncated, true);
  assert.match(record.originalMessage, /^Opening facts/);
  assert.ok(record.originalMessage.endsWith(reply));
  assert.equal(record.questionItems.length, 2);
  assert.deepEqual(record.decisionView.decision, card.decisionView.decision);
  const second = sup.store.upsertQuestion({ ...q, dedupeKey: "example:two", title: "New request?",
    agentAskedAt: "2026-12-11T20:00:30.000Z", askContext: "Which reviewer?" });
  assert.equal(second.id, first.id);
  assert.equal(second.originalMessage, undefined);
});

test("large portfolios deliver complete records without clipping, duplicates, or session crossover", async () => {
  const projects = Array.from({ length: 70 }, (_, i) => ({
    name: "Project " + i, pinned: i < 16, status: "active",
    openQuestions: [{ id: "q" + i, title: "Approve?", originalMessage: "quote " + '"\n'.repeat(500) + "final caveat" }]
  }));
  let calls = 0;
  const read = portfolioReader({ getPortfolio: async () => { calls++; return { projects, totals: { projects: 70 } }; } });
  const context = { sessionId: "one" };
  const entries = [];
  let cursor;
  let cursors;
  do {
    const page = await read({ cursor }, context);
    cursors ??= page.moreCursors;
    const raw = JSON.stringify({ ok: true, result: page });
    assert.equal(clipToolOutput(raw, "fleet_portfolio"), raw);
    entries.push(...page.records);
    cursor = page.nextCursor;
    if (cursor) assert.ok((await read({ cursor }, { sessionId: "two" })).error);
  } while (cursor);
  assert.equal(calls, 1);
  const batch = await Promise.all(cursors.map(cursor => read({ cursor }, context)));
  assert.deepEqual(batch.map(page => page.page), cursors.map((_, i) => i + 2));
  assert.equal(batch.at(-1).remaining, 0);
  assert.equal(calls, 1);
  assert.deepEqual(entries.filter(e => e.project).map(e => e.project.name), projects.map(p => p.name));
  assert.deepEqual(entries.filter(e => e.decision).map(e => e.decision.questionId), projects.map(p => p.openQuestions[0].id));
  assert.equal((await read({ questionId: "q69" })).originalMessage, projects[69].openQuestions[0].originalMessage);
  assert.ok((await read({ questionId: "gone" })).error);
});

test("a delayed full-fleet page remains readable beyond the old five-minute window", async () => {
  const projects = Array.from({ length: 70 }, (_, i) => ({
    name: "Project " + i,
    openQuestions: [{ id: "delayed-" + i, title: "Approve?", originalMessage: "source " + "x".repeat(4000) }]
  }));
  const read = portfolioReader({ getPortfolio: async () => ({ projects, totals: { projects: 70 } }) });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const first = await read({}, { sessionId: "delayed" });
    assert.ok(first.nextCursor);
    now += 6 * 60 * 1000;
    const second = await read({ cursor: first.nextCursor }, { sessionId: "delayed" });
    assert.equal(second.error, undefined);
    assert.equal(second.page, 2);
  } finally {
    Date.now = realNow;
  }
});

test("a newer, unrelated DECISION CONTEXT does not replace the original decision contract", () => {
  const source = [
    "DECISION CONTEXT", "Goal: Keep reporting available during imports.",
    "Verified: The staging import finished twice.",
    "Blocked: Waiting for the owner's window preference.",
    "Decision: Which import window should we choose?",
    "Options:", "- Monday — Billing stays open on Friday.", "- Friday — Reconciliation waits until Monday.",
    "Recommendation: Monday, because it preserves Friday billing.",
    "",
    "Evidence: https://ops.example.test/reports/import-check"
  ].join("\n");
  const key = "coding:imports";
  const q = {
    id: "fq_imports", threadKey: key, kind: "agent-ask", status: "open",
    title: "Import window", agentAskedAt: "2026-12-11T10:00:00Z",
    originalMessage: source, body: "Which import window should we choose?", options: ["Monday", "Friday"]
  };
  const newer = {
    key, title: "Imports", lastAgentAt: "2026-12-11T11:00:00Z",
    lastAgentFull: "DECISION CONTEXT\nGoal: Replace notifications.\nDecision: Should we use SMS?\nOptions:\n- SMS\n- Email\nRecommendation: SMS"
  };
  const card = buildSupervisorCard(q, { threadsByKey: new Map([[key, newer]]) });
  assert.equal(card.originalMessage, source);
  assert.match(card.decisionView.decision.question, /import window/);
  assert.deepEqual(card.decisionView.decision.options.map(o => o.label), ["Monday", "Friday"]);
  assert.match(card.decisionContext.recommendation, /preserves Friday billing/);
  assert.match(JSON.stringify(card.decisionView.evidence), /import-check/);
  assert.doesNotMatch(JSON.stringify(card.decisionView), /SMS|notifications/);
});

test("brief source lookup returns the full options and evidence behind a preview", async () => {
  const explanation = "Retains the data while the finance team validates its reporting. ".repeat(3);
  const evidence = [1, 2, 3, 4].map(i => ({ url: `https://ops.example.test/reports/check-${i}` }));
  const read = portfolioReader({ getPortfolio: () => ({ projects: [{
    name: "Billing", openQuestions: [{
      id: "fq_full", originalMessage: "Do we retain the data for 30 or 90 days?", evidence,
      decisionView: {
        decision: { question: "Do we retain the data for 30 or 90 days?", options: [
          { label: "30 days", value: "30 days", consequence: explanation },
          { label: "90 days", value: "90 days" }
        ] },
        recommendation: { label: "30 days", why: explanation }
      }
    }]
  }] }) });
  const detail = await read({ questionId: "fq_full", limit: 100 });
  assert.equal(detail.source, "full");
  assert.equal(detail.options[0].consequence, explanation);
  assert.equal(detail.why, explanation);
  assert.deepEqual(detail.evidence, evidence.map(e => e.url));
});
