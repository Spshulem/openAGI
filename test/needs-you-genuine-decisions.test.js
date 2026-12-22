// Needs You counts only genuine owner decisions.
// - The Supervisor's own follow-through (nudges made no progress, a goal
//   continuation hit its cap, sends keep failing) is reported, not counted.
//   A held provider failover, or any verified owner blocker, still counts.
// - A question's needsYou always equals its card's, and the live count
//   follows: Mac (question flags) and iPhone (cards) show the same number.
// - Finished notices can be cleared in one batch (filter "finished") that
//   never touches a card that waits on the owner; the approval gate for
//   batch card actions is unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { isSupervisorFollowThrough, needsOwnerDecision } from "../src/fleet/cards.js";
import { isFinishedNoticeCard, normalizeBatchCardsInput, selectBatchTargetCards } from "../src/fleet/coordinator.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { echoCheckinTurn } from "./support/checkin-turn.js";

const NOW = Date.parse("2026-12-02T05:00:00.000Z");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-you-genuine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: "0" }, { home: dir, mode: "observe", limits: { ...DEFAULTS }, managerRef: "none" });
  const acted = [];
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config,
    deps: {
      now: () => NOW,
      executor: { deliver: async () => ({ status: "sent" }), inFlight: () => [], whenIdle: async () => {} },
      notifier: { notifyQuestion: async () => ({ outreachId: null, pushed: false, skipped: "push-off" }) },
      readLivePeers: () => new Map(),
      listCodexThreads: async () => [], listClaudeThreads: async () => [], listConductorThreads: async () => [], listAntigravityThreads: async () => [],
      readCodexLbErrors: async () => [], findLocalHeavyVerification: async () => [],
      fetchPrStates: async () => new Map(), findPrForBranch: async () => null,
      probeBuildBot3: async () => ({ reachable: true, gate: { state: "ok" }, runs: [], timersDead: [], error: null }),
      checkLb: async () => ({ healthy: true, detail: "200" }),
      findManagerSession: () => null
    }
  });
  return { supervisor, dir, acted };
}

// The live mix that inflated the count on 2026-12-02 (shapes as the
// Supervisor makes them; text shortened).
test("Projects and Needs You keep a separate decision but do not count a matching review notice twice", t => {
  const { supervisor } = fixture(t);
  const row = { threadKey: "coding:alpha", prRef: "org/app#31" };
  const add = (kind, title, options, extra) => supervisor.store.upsertQuestion({
    ...row, dedupeKey: kind + title, kind, title, options, ...extra
  });
  const review = add("agent-ask", "Approve the merge?", ["approve", "hold"], { mergeAsk: true });
  const notice = add("completed", "Ready", ["Got it"], { body: "Blocked on an independent approving review." });
  const choice = add("agent-card", "Which region?", ["East", "West"], { meta: { cardId: "region" } });
  const release = add("agent-ask", "Which customers enter the preview first?", ["Design partners", "All customers"], {
    threadKey: "coding:release", body: "The preview is verified. Which customers should enter the preview first?"
  });
  const ids = supervisor.getPortfolio().projects.flatMap((p) => p.openQuestions.map(q => q.id));
  assert.ok(ids.includes(review.id));
  assert.ok(ids.includes(choice.id));
  assert.ok(ids.includes(release.id), "a separate choice on the same PR survives");
  assert.ok(!ids.includes(notice.id));
  assert.deepEqual(new Set(ids), new Set(supervisor.getState().cards.filter(c => c.needsYou).map(c => c.questionId)));
});

test("decision context does not borrow a neighboring assignment or the first of several goals", t => {
  const { supervisor } = fixture(t);
  const key = "coding:alpha";
  const entry = { owner: { threadKey:key }, state:"active", goal:"Verify the app on a device", prRef:"org/app#23" };
  supervisor.activeWork.state.items = [entry, { ...entry, goal:"Publish the release notes", prRef:"org/app#42" }];
  assert.equal(supervisor.decisionGoal(key, null), null);
  assert.equal(supervisor.decisionGoal(key, "org/app#42").goal, "Publish the release notes");
  assert.equal(supervisor.decisionGoal("coding:other", "org/app#42"), null);
  assert.equal(supervisor.decisionGoal(key, "org/app#25"), null);
});

function seed(store) {
  const ask = store.upsertQuestion({ dedupeKey: "ask:codex:a1:1", kind: "agent-ask", threadKey: "codex:a1", title: "buildbetter #9832: enable staging prereleases?", body: "Should I turn pre-releases back on?", options: ["turn it on", "leave it off"] });
  const goalStalled = store.upsertQuestion({ dedupeKey: "goal-stalled:tw_1:ev:0", kind: "stuck", threadKey: "codex:a2", title: "Bob unified chat: goal continuation sent 2× with no progress", body: "Sent 2×; still unverified.", options: ["keep going", "stop"], meta: { goalId: "tw_1" } });
  const stuck = store.upsertQuestion({ dedupeKey: "stuck:codex:a3:merge-ready:abc", kind: "stuck", threadKey: "codex:a3", title: "#9625 stuck. CI red: verification-certificate. Help?", body: "Agent answered the nudge; nothing new since.", options: ["keep going", "stop"] });
  const deliver = store.upsertQuestion({ dedupeKey: "deliver:group", kind: "deliver", threadKeys: ["codex:a4", "codex:a5"], title: "3 stopped. Nudges can't get through. Nudge them?", body: "Sends keep failing.", options: ["nudge", "later"], meta: { deliveryUncertain: "false" } });
  const failover = store.upsertQuestion({ dedupeKey: "failover-blocked:codex:a6:0", kind: "stuck", threadKey: "codex:a6", title: "Chat: provider failover held", body: "It needs a continuation; the Supervisor will not create one.", options: ["keep going", "stop"], meta: { failoverHeld: "ambiguous lookup" } });
  const done = store.upsertQuestion({ dedupeKey: "completed:paseo:srv.a7", kind: "completed", threadKey: "paseo:srv.a7", title: "Finished: docs refresh", body: "Published the refreshed API reference.", options: ["Got it"] });
  // A scan's snapshot (no scan here: the seeded chats do not exist, and a
  // scan would settle their questions as "left the scan").
  store.recordSnapshot({ at: new Date(NOW).toISOString(), counts: { threads: 0, needsYou: 0 }, threads: [] });
  return { ask, goalStalled, stuck, deliver, failover, done };
}

test("the Supervisor's own follow-through is not an owner decision; a held failover or a verified blocker still is", () => {
  const q = (kind, extra = {}) => ({ status: "open", kind, ...extra });
  assert.equal(needsOwnerDecision(q("agent-ask")), true);
  assert.equal(needsOwnerDecision(q("stuck", { dedupeKey: "goal-stalled:tw_1:x:0" })), false, "goal continuation cap");
  assert.equal(needsOwnerDecision(q("stuck", { dedupeKey: "stuck:codex:a:merge-ready:h" })), false, "nudges made no progress");
  assert.equal(needsOwnerDecision(q("deliver", { meta: { deliveryUncertain: "false" } })), false, "sends keep failing, none landed: the Supervisor retries");
  assert.equal(needsOwnerDecision(q("deliver", { meta: { deliveryUncertain: "true" } })), true, "a send that may have landed: only the owner resumes it");
  assert.equal(needsOwnerDecision(q("deliver", { body: "Sends keep failing: a (blocked.)" })), true, "no certainty recorded: the owner's");
  assert.equal(needsOwnerDecision(q("stuck", { dedupeKey: "failover-blocked:codex:a:0", meta: { failoverHeld: "x" } })), true, "held failover waits on the owner");
  assert.equal(needsOwnerDecision(q("stuck", { meta: { ownerBlocker: true } })), true, "verified owner blocker");
  assert.equal(needsOwnerDecision(q("deliver", { meta: { ownerBlocker: true } })), true);
  assert.equal(needsOwnerDecision(q("completed")), false);
  assert.equal(needsOwnerDecision(q("suggestion", { meta: { plan: { nextAction: "review" } } })), true, "a proposal to change the Supervisor still needs the owner");
  assert.equal(isSupervisorFollowThrough(q("stuck")), true);
  assert.equal(isSupervisorFollowThrough(q("agent-ask")), false);
});

test("ordinary recovery asks stay agent-owned while genuine owner gates remain in Needs You", () => {
  const recovery = (title, body, options = ["Retry", "Later"], meta = {}) => ({
    status: "open", kind: "agent-ask", title, body, options, meta
  });

  assert.equal(needsOwnerDecision(recovery(
    "Repair Bubblewrap sandbox",
    "The shell failed with a namespace error. Repair the workspace and resume the session."
  )), false, "shell/sandbox repair is recoverable");
  assert.equal(needsOwnerDecision(recovery(
    "Provider/model switch after failure",
    "The selected model is unavailable. Switch to a supported model and retry.",
    ["Switch model", "Try another provider", "Retry"],
    { errorKind: "model-limit" }
  )), false, "a supported model/provider fallback is recoverable");
  assert.equal(needsOwnerDecision(recovery(
    "Proxy auth recovery",
    "The provider has no available account for this model. Switch model or provider and retry.",
    ["Switch model", "Try another provider", "Retry"],
    { errorKind: "provider-auth" }
  )), false, "provider auth with a recorded fallback is recoverable");

  assert.equal(needsOwnerDecision(recovery(
    "Approve refund",
    "A refund will be issued to the customer.",
    ["Approve", "Decline"]
  )), true, "refund approval remains an owner gate");
  assert.equal(needsOwnerDecision(recovery(
    "Choose QA host",
    "Which approved build host should run device QA?",
    ["BuildBot3", "Mac"]
  )), true, "host selection remains an explicit owner choice");
  assert.equal(needsOwnerDecision({
    status: "open", kind: "ready", title: "PR ready", body: "Checks passed", options: ["Merge"]
  }), true, "ready cards remain visible");
  assert.equal(needsOwnerDecision({
    status: "open", kind: "prompt", title: "Allow shell command", body: "Permission required", options: ["Allow", "Deny"]
  }), true, "permission prompts remain visible");
});

test("generic session errors with a concrete safe continuation do not become owner blocks", () => {
  assert.equal(needsOwnerDecision({
    status: "open", kind: "session-error",
    title: "Bob unified chat: session hit an error",
    body: "I’ll pick up the verification and check whether the Canvas changes already shipped through a later PR.",
    options: ["Switch model", "Try another provider", "Retry", "Got it"],
    meta: { errorKind: "session-error", failedModel: "gpt-6.3-astra" }
  }), false);
  assert.equal(needsOwnerDecision({
    status: "open", kind: "session-error",
    title: "Session hit an error",
    body: "The session needs your credentials before it can continue.",
    options: ["Switch model", "Try another provider", "Retry", "Got it"],
    meta: { errorKind: "session-error" }
  }), true);
});

test("the count, the questions and the cards agree: only genuine decisions count", async (t) => {
  const { supervisor } = fixture(t);
  const seeded = seed(supervisor.store);
  const state = supervisor.getState();
  const byId = new Map(state.questions.map((q) => [q.id, q]));
  const cardById = new Map(state.cards.map((c) => [c.questionId, c]));
  // Each question's flag equals its card's.
  for (const q of state.questions) {
    const card = cardById.get(q.id);
    if (card) assert.equal(q.needsYou !== false, card.needsYou !== false, `${q.kind}: question and card agree`);
  }
  assert.equal(byId.get(seeded.ask.id).needsYou, true);
  assert.equal(byId.get(seeded.failover.id).needsYou, true);
  for (const key of ["goalStalled", "stuck", "deliver", "done"]) assert.equal(byId.get(seeded[key].id).needsYou, false, key);
  // Still listed (apart), still answerable: "keep going" stays on the card.
  assert.ok(cardById.get(seeded.goalStalled.id), "the follow-through card is still shown");
  // The live count is the number of questions that wait on the owner.
  assert.equal(state.snapshot.counts.needsYou, 2);
  assert.equal(state.questions.filter((q) => q.needsYou !== false).length, state.cards.filter((c) => c.needsYou !== false && c.kind !== "preference").length);
});

test("batch filter 'finished' selects only cards that wait on nobody, and only to dismiss or defer", () => {
  const cards = [
    { id: "c1", kind: "approval", needsYou: true },
    { id: "c2", kind: "completed", needsYou: false },
    { id: "c3", kind: "blocker", needsYou: false },
    { id: "c4", kind: "preference", needsYou: false },
    { id: "c5", kind: "merge_ready", needsYou: true }
  ];
  const picked = selectBatchTargetCards(cards, { normOp: "dismiss", normFilter: "finished" });
  assert.deepEqual(picked.map((c) => c.id), ["c2", "c3"]);
  // Explicit ids are filtered too: a decision among them is left alone.
  assert.deepEqual(selectBatchTargetCards(cards, { normOp: "dismiss", normFilter: "finished", explicitIds: ["c1", "c2"] }).map((c) => c.id), ["c2"]);
  assert.equal(isFinishedNoticeCard(cards[0]), false);
  assert.throws(() => normalizeBatchCardsInput({ op: "primary", filter: "finished" }), /only be dismissed or deferred/);
  assert.throws(() => normalizeBatchCardsInput({ op: "merge", filter: "finished" }), /only be dismissed or deferred/);
  assert.equal(normalizeBatchCardsInput({ op: "dismiss", filter: "finished" }).normFilter, "finished");
});

test("clearing finished notices through the Supervisor keeps the approval step and never clears a decision", async (t) => {
  const { supervisor, dir } = fixture(t);
  const seeded = seed(supervisor.store);
  const registry = new ToolRegistry();
  const pending = new PendingActionStore({ dir: path.join(dir, "pending") });
  registry.bindPendingActions(pending);
  registerFleetTools(registry, supervisor);
  // Approval boundary unchanged: an agent-driven batch still waits for confirmation.
  const queued = await registry.invoke("fleet_batch_cards", { op: "dismiss", filter: "finished" }, { sessionId: "ny" });
  assert.equal(queued.result.status, "awaiting_confirmation");
  const action = pending.get(queued.result.actionId);
  assert.match(action.args.summaryLabel, /^Clear 4 finished notices \(no decisions\)/);
  const pinned = new Set(action.args.cardIds);
  for (const key of ["goalStalled", "stuck", "deliver", "done"]) assert.ok([...pinned].some((id) => id.includes(seeded[key].id)), `${key} pinned`);
  assert.ok(![...pinned].some((id) => id.includes(seeded.ask.id) || id.includes(seeded.failover.id)), "no decision pinned");
  // Between approval and run, one pinned notice becomes a decision (a verified owner blocker).
  const stored = supervisor.store.state.questions.find((item) => item.id === seeded.stuck.id);
  stored.meta = { ...(stored.meta ?? {}), ownerBlocker: true };
  const executed = await registry.invoke(action.toolName, action.args, { ...action.context, __confirmed: true });
  assert.equal(executed.result.total, 4);
  assert.equal(executed.result.succeeded, 3);
  assert.equal(executed.result.halted, 1);
  assert.match(executed.result.results.find((r) => r.status === "skipped").detail, /now waits on you/);
  assert.equal(supervisor.store.question(seeded.stuck.id).status, "open", "the new decision was not cleared");
  assert.equal(supervisor.store.question(seeded.ask.id).status, "open");
  assert.equal(supervisor.store.question(seeded.failover.id).status, "open");
  for (const key of ["goalStalled", "deliver", "done"]) assert.notEqual(supervisor.store.question(seeded[key].id).status, "open", `${key} cleared`);
});

test("the owner's batch route accepts 'finished' and refuses it for anything but dismiss/defer", async (t) => {
  const { supervisor, dir } = fixture(t);
  const seeded = seed(supervisor.store);
  const route = createFleetRoute({ supervisor, dataDir: dir });
  const call = (body) => route("POST", "/fleet/api/cards/batch", new URL("http://localhost/fleet/api/cards/batch"), async () => body);
  const refused = await call({ op: "primary", filter: "finished" });
  assert.notEqual(refused.status, 200);
  const done = await call({ op: "dismiss", filter: "finished" });
  assert.equal(done.status, 200);
  assert.equal(supervisor.store.question(seeded.ask.id).status, "open");
  assert.equal(supervisor.store.question(seeded.failover.id).status, "open");
  assert.notEqual(supervisor.store.question(seeded.done.id).status, "open");
});

test("a card held while its agent supplies context is not counted, on the question either", (t) => {
  const { supervisor } = fixture(t);
  const q = supervisor.store.upsertQuestion({ dedupeKey: "ask:codex:h1:1", kind: "agent-ask", threadKey: "codex:h1", title: "Which way?", body: "Pick one.", options: ["a", "b"] });
  // The Supervisor asked the agent for context a minute ago (decision-context.js).
  const stored = supervisor.store.state.questions.find((item) => item.id === q.id);
  stored.contextRequest = { at: new Date(NOW - 60_000).toISOString(), sent: true, attempts: 1 };
  supervisor.store.recordSnapshot({ at: new Date(NOW).toISOString(), counts: { needsYou: 0 }, threads: [] });
  const state = supervisor.getState();
  const card = state.cards.find((c) => c.questionId === q.id);
  assert.equal(card.contextStatus, "requested");
  assert.equal(card.needsYou, false);
  assert.equal(state.questions.find((x) => x.id === q.id).needsYou, false, "the Mac reads the question's flag");
  assert.equal(state.snapshot.counts.needsYou, 0);
});

test("clearing finished notices never dismisses a decision held while its agent supplies context", async (t) => {
  const { supervisor } = fixture(t);
  const ask = supervisor.store.upsertQuestion({ dedupeKey: "ask:codex:h2:1", kind: "agent-ask", threadKey: "codex:h2", title: "Approve the staging deploy?", body: "Should I deploy to staging?", options: ["approve", "hold"] });
  const done = supervisor.store.upsertQuestion({ dedupeKey: "completed:paseo:srv.h3", kind: "completed", threadKey: "paseo:srv.h3", title: "Finished: docs refresh", body: "Published the refreshed API reference.", options: ["Got it"] });
  const stored = supervisor.store.state.questions.find((item) => item.id === ask.id);
  stored.contextRequest = { at: new Date(NOW - 60_000).toISOString(), sent: true, attempts: 1 };
  supervisor.store.recordSnapshot({ at: new Date(NOW).toISOString(), counts: { needsYou: 0 }, threads: [] });
  const card = supervisor.getState().cards.find((c) => c.questionId === ask.id);
  assert.equal(card.needsYou, false, "not counted while held");
  assert.equal(card.contextStatus, "requested");
  assert.equal(isFinishedNoticeCard(card), false, "but it is not a finished notice");
  await supervisor.batchActCards({ op: "dismiss", filter: "finished" });
  assert.equal(supervisor.store.question(ask.id).status, "open", "the held decision is still open");
  assert.notEqual(supervisor.store.question(done.id).status, "open", "the finished notice was cleared");
});

test("only current P0/P1 owner decisions interrupt main; routine review and recaps cannot return through Projects", async (t) => {
  const { supervisor } = fixture(t);
  supervisor.proactiveSupervisorChat = true;
  const posted = [];
  supervisor.postSupervisorChatUpdate = async (text) => { posted.push(text); return { posted: true }; };
  // The check-in's review turn, stubbed: it restates what it is handed.
  const reviews = [];
  supervisor.deps.checkinTurn = echoCheckinTurn({ calls: reviews });

  const ask = (key, priority, title, body, options, meta = {}) => supervisor.store.upsertQuestion({
    kind: "agent-ask", dedupeKey: key, threadKey: `coding:${key}`, title, body, options,
    meta: { priority, ...meta }, originalMessage: body, agentAskedAt: new Date(NOW - 60_000).toISOString(),
    contextSnapshot: { threadTitle: key, recentMessages: [{ role: "user", text: "Keep the reporting rollout moving." }] }
  });
  const important = ask("reporting", "P1", "Reporting: choose the data retention period",
    "The export is verified; it is blocked until you choose. Should we retain audit exports for 30 days or 90 days?",
    ["30 days", "90 days"]);
  const normal = ask("normal", "quiet", "Pick a default CSV delimiter?",
    "The build is complete and waiting on your choice. Pick comma or tab?", ["Comma", "Tab"]);
  const review = ask("review", "P0", "Review: assign an independent reviewer?",
    "CI passed; blocked on an independent approving review. Can you assign a reviewer?", ["Assign reviewer", "Hold"]);
  const recap = ask("recap", "P0", "Portfolio decision recap",
    "**Supervisor check-in: one decision needs you.**\nApprove a deployment?", ["Approve", "Hold"]);
  // A review-only row with no durable card must not be recreated as an owner ask.
  supervisor.store.recordSnapshot({
    at: new Date(NOW).toISOString(), counts: { needsYou: 0 },
    threads: [{ key: "coding:review-orphan", title: "Review queue", state: "needs-human",
      lastAgentText: "Can you assign an independent reviewer?" }],
    infra: {}, sourceErrors: {}
  });
  const visible = supervisor.getState().cards.filter(c => c.needsYou).map(c => c.questionId);
  assert.deepEqual(new Set(visible), new Set([important.id, normal.id]));
  const portfolio = supervisor.getPortfolio();
  assert.deepEqual(new Set(portfolio.projects.flatMap(p => p.openQuestions.map(q => q.id))), new Set([important.id, normal.id]));
  assert.equal(portfolio.summary.needsHumanDecisionCount, 2);
  assert.equal(portfolio.orphanedDecisions.length, 0);
  assert.equal(supervisor.store.question(review.id).status, "open");
  assert.equal(supervisor.store.question(recap.id).status, "open");

  const first = await supervisor.maybePostProactiveSupervisorDigest({ started: NOW });
  assert.equal(first.posted, true);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /30 days[\s\S]*90 days/i);
  assert.match(posted[0], /Open decision and original source/);
  assert.doesNotMatch(posted[0], /assign|delimiter|deployment/i);
  // Chosen by code before any review: the quiet ask, the reviewer's work and
  // the Supervisor's own recap never reach the turn that words the check-in.
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].candidates.length, 1);
  assert.doesNotMatch(reviews[0].text, /assign an independent reviewer|CSV delimiter|Approve a deployment/i);
  const second = await supervisor.maybePostProactiveSupervisorDigest({ started: NOW + 60_000 });
  assert.equal(second.posted, false);
  assert.equal(posted.length, 1);
  assert.equal(reviews.length, 1, "nothing new, so no second review");
  assert.equal(supervisor.store.question(important.id).status, "open");
});

test("reviewer work goes to the owning session without recording an owner answer", async (t) => {
  const { supervisor } = fixture(t);
  supervisor.setMode("auto", { syncAutoApprove: false });
  const thread = { key: "coding:review", kind: "coding", agentStatus: "idle" };
  const routed = [];
  supervisor.deps.executor.deliver = async (args) => { routed.push(args); return { status: "sent", route: args.route }; };
  const review = supervisor.store.upsertQuestion({
    kind: "agent-ask", dedupeKey: "reviewer-only", threadKey: thread.key,
    title: "Can you assign a reviewer?", body: "All tests ran. We still need an independent reviewer.",
    options: ["Assign reviewer", "Hold"]
  });
  const release = supervisor.store.upsertQuestion({
    kind: "agent-ask", dedupeKey: "review-and-release", threadKey: thread.key,
    title: "Assign a reviewer and authorize the release?",
    body: "Should we release after review?", options: ["Authorize release", "Hold"]
  });
  assert.equal(needsOwnerDecision(review), false);
  assert.equal(needsOwnerDecision(release), true);
  assert.equal(await supervisor.routeReviewerWork(review, thread, { started: NOW }), true);
  assert.equal(await supervisor.routeReviewerWork(release, thread, { started: NOW }), false);
  assert.equal(routed.length, 1);
  assert.match(routed[0].message, /grants no permission to merge/);
  assert.equal(supervisor.store.question(review.id).status, "resolved");
  assert.equal(supervisor.store.question(review.id).answer, null);
  assert.equal(supervisor.store.question(release.id).status, "open");
});
