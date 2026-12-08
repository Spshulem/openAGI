import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULTS, prUrlForRef, resolveFleetConfig } from "../src/fleet/contracts.js";
import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks } from "../src/fleet/playbooks.js";
import { reviewQuestions } from "../src/fleet/review.js";
import { FleetStore } from "../src/fleet/store.js";
import { PrReadCache } from "../src/fleet/pr-read-cache.js";
import { buildDecisionContext } from "../src/fleet/decision-context.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { createFleetRoute, slimHttpState } from "../src/fleet/routes.js";
import { FleetSupervisor, canReplyTo, settledAsk } from "../src/fleet/supervisor.js";

const NOW = Date.parse("2026-12-08T18:00:00.000Z");
const MIN = 60_000;
const ago = (ms) => new Date(NOW - ms).toISOString();

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-track-a-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSupervisor(t, { mode = "auto", delivery = "cli", runtime = null, deps = {}, config = {} } = {}) {
  const dir = tempDir(t);
  const delivered = [];
  const baseConfig = resolveFleetConfig(
    { OPENAGI_FLEET_STORAGE: "0", OPENAGI_FLEET_REVIEW: "0" },
    { home: dir, enabled: true, mode, delivery, limits: { ...DEFAULTS }, managerRef: "none", ...config }
  );
  const executor = deps.executor ?? {
    deliver: async (args) => {
      delivered.push(args);
      return { status: "sent", route: args.route, detail: `sent via ${args.route}`, actionId: null };
    },
    inFlight: () => [],
    whenIdle: async () => {}
  };
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: baseConfig,
    runtime,
    deps: {
      now: () => NOW,
      executor,
      ...deps
    }
  });
  return { supervisor, delivered, dir };
}

function makePr(overrides = {}) {
  return {
    ref: "Spshulem/openAGI#572",
    number: 572,
    repo: "Spshulem/openAGI",
    state: "OPEN",
    isDraft: false,
    title: "Fix needs-you reliability",
    headRef: "fix/needs-you",
    headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    reviewDecision: null,
    unresolvedThreads: 0,
    ci: { state: "SUCCESS", failing: [], pending: [] },
    gates: [],
    ...overrides
  };
}

function makeThread(overrides = {}) {
  return {
    key: "coding:chat-1",
    kind: "coding",
    id: "chat-1",
    title: "Needs You Reliability",
    workspace: "openAGI",
    repo: "Spshulem/openAGI",
    branch: "fix/needs-you",
    cwd: "/work/openAGI",
    agentStatus: "idle",
    live: true,
    archived: false,
    excluded: null,
    prRefs: ["Spshulem/openAGI#572"],
    lastActivityAt: ago(5 * MIN),
    lastAgentAt: ago(5 * MIN),
    lastAgentText: "PR #572 is ready.",
    lastAgentFull: "PR #572 is ready.",
    lastUserAt: ago(20 * MIN),
    lastUserText: "Please fix this PR",
    meta: { chatId: "chat-1", provider: "codex" },
    ...overrides
  };
}

// ============================================================================
// 1. Fix RISKY_NO_ROUTE blocking coding:* #needs-you buttons
// ============================================================================

test("1a. risky ask on coding:* delivers via coding-send using syntheticCodingThread fallback (no RISKY_NO_ROUTE)", async (t) => {
  const chats = new Map([
    ["chat-risky", {
      chatId: "chat-risky",
      title: "Release cut",
      executionState: "direct_owned",
      status: "idle",
      archivedAt: null,
      branch: "fix/release",
      prRefs: ["Spshulem/openAGI#572"],
      updatedAt: ago(2 * MIN),
      executionBinding: { provider: "codex", cwd: "/work/openAGI", hostNodeId: "local" }
    }],
    ["chat-archived", {
      chatId: "chat-archived",
      title: "Old release",
      executionState: "direct_owned",
      status: "idle",
      archivedAt: ago(1 * MIN),
      updatedAt: ago(2 * MIN),
      executionBinding: { provider: "codex", cwd: "/work/openAGI", hostNodeId: "local" }
    }]
  ]);
  const codingStore = {
    getChat: (id) => chats.get(id) ?? null,
    listAllChats: () => [...chats.values()]
  };
  const { supervisor, delivered } = makeSupervisor(t, {
    delivery: "cli",
    runtime: { codingStore }
  });

  // Thread is NOT in lastThreads or knownThreads — must resolve via syntheticCodingThread!
  const q = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-risky:1",
    kind: "agent-ask",
    threadKey: "coding:chat-risky",
    prRef: "Spshulem/openAGI#572",
    mergeAsk: true,
    title: "Deploy to production and merge PR #572?",
    body: "Ready to deploy to production and merge PR #572. Proceed?",
    options: ["yes", "no"],
    agentAskedAt: ago(2 * MIN)
  });

  const res = await supervisor.answerQuestion(q.id, "yes");
  assert.equal(res.question.status, "answered");
  assert.equal(res.delivery.status, "sent");
  assert.equal(res.delivery.route, "coding-send");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].route, "coding-send");
  assert.equal(delivered[0].thread.key, "coding:chat-risky");

  // Archived coding:* thread has !chosen (NOT downgraded by risky) -> returns noRouteDetail, NOT RISKY_NO_ROUTE!
  const qArchived = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-archived:1",
    kind: "agent-ask",
    threadKey: "coding:chat-archived",
    mergeAsk: true,
    title: "Delete staging DB?",
    body: "Should I delete the staging database?",
    options: ["yes", "no"],
    agentAskedAt: ago(2 * MIN)
  });
  const archRes = await supervisor.answerQuestion(qArchived.id, "yes");
  assert.equal(archRes.delivery.status, "blocked");
  assert.match(archRes.delivery.detail, /chat is archived/i);
  assert.doesNotMatch(archRes.delivery.detail, /risky ask/i);
});

test("1b. coding:* supports canReplyTo, inline agent-card answers, and queued risky answer drain", async (t) => {
  assert.equal(canReplyTo({ kind: "agent-card", threadKey: "coding:chat-card" }), true);
  assert.equal(canReplyTo({ kind: "prompt", threadKey: "coding:chat-card" }), true);
  assert.equal(canReplyTo({ kind: "agent-card", threadKey: "other:x", meta: { app: "coding" } }), true);

  const chat = {
    chatId: "chat-card",
    title: "Card chat",
    executionState: "direct_owned",
    status: "idle",
    archivedAt: null,
    updatedAt: ago(2 * MIN),
    executionBinding: { provider: "codex", cwd: "/work/openAGI" }
  };
  const codingStore = { getChat: (id) => (id === "chat-card" ? chat : null) };
  const { supervisor, delivered } = makeSupervisor(t, { delivery: "cli", runtime: { codingStore } });

  const cardQ = supervisor.store.upsertQuestion({
    dedupeKey: "card:coding:chat-card:1",
    kind: "agent-card",
    threadKey: "coding:chat-card",
    title: "Pick deployment target?",
    body: "Production or staging?",
    options: ["staging", "production"],
    meta: { app: "coding", cardId: "c1" },
    agentAskedAt: ago(2 * MIN)
  });

  const view = supervisor.questionView(cardQ, new Map());
  assert.equal(view.canReply, true);
  assert.equal(view.answerIn, "here");

  const ans = await supervisor.answerQuestion(cardQ.id, "staging");
  assert.equal(ans.question.status, "answered");
  assert.equal(ans.delivery.status, "sent");
  assert.equal(ans.delivery.route, "coding-send");

  // Queued risky answer (typedOnly: true) drains via coding-send
  const queuedQ = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-card:queued",
    kind: "agent-ask",
    threadKey: "coding:chat-card",
    title: "Merge to main?",
    body: "Should I merge to main?",
    options: ["yes", "no"],
    mergeAsk: true,
    agentAskedAt: ago(2 * MIN)
  });
  supervisor.store.queueAnswer(queuedQ.id, "yes", "Owner answer: yes.", { typedOnly: true });
  const codingThread = makeThread({ key: "coding:chat-card", id: "chat-card", lastAgentAt: ago(2 * MIN), lastUserAt: ago(10 * MIN) });
  const drain = await supervisor.deliverQueuedAnswers({
    byKey: new Map([["coding:chat-card", codingThread]]),
    started: NOW,
    cappedKinds: new Set(),
    asked: new Set(["ask:coding:chat-card:queued"]),
    decided: new Set(["coding:chat-card"]),
    sourceUnknown: () => false
  });
  assert.equal(drain.sent, 1);
  assert.equal(delivered.at(-1).route, "coding-send");
  assert.equal(supervisor.store.queuedAnswers().length, 0);
});

// ============================================================================
// 2. Eliminate duplicate open questions
// ============================================================================

test("2a. review.js settleDuplicates closes same-PR approval/merge duplicates and never stores contradictory duplicate reasons on kept cards", async () => {
  const qReady = {
    id: "fq_ready_572", dedupeKey: "ready:Spshulem/openAGI#572:aaa", kind: "ready",
    threadKey: "paseo:srv.a1", prRef: "Spshulem/openAGI#572",
    title: "openAGI #572 ready. Merge?", body: "All checks green.", options: ["merged", "later"],
    createdAt: ago(10 * MIN), status: "open"
  };
  const qAskMerge = {
    id: "fq_ask_572", dedupeKey: "ask:coding:c2:1", kind: "agent-ask", mergeAsk: true,
    threadKey: "coding:c2", prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: approve and merge?", body: "Both checks are green, please review and merge.", options: ["merge", "wait"],
    createdAt: ago(9 * MIN), status: "open"
  };
  const qAskReview = {
    id: "fq_rev_572", dedupeKey: "ask:coding:c3:1", kind: "agent-ask", mergeAsk: false,
    threadKey: "coding:c3", prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: reviewer approval needed", body: "Ready for your PR approval.", options: ["approve", "later"],
    createdAt: ago(8 * MIN), status: "open"
  };
  // Two unrelated non-PR asks on different threads: duplicate verdict downgraded to keep
  const qCred1 = {
    id: "fq_cred_1", dedupeKey: "ask:coding:c4:1", kind: "agent-ask",
    threadKey: "coding:c4", prRef: null,
    title: "Need AWS credentials", body: "Please sign in to AWS.", options: ["done", "later"],
    createdAt: ago(10 * MIN), status: "open"
  };
  const qCred2 = {
    id: "fq_cred_2", dedupeKey: "ask:coding:c5:1", kind: "agent-ask",
    threadKey: "coding:c5", prRef: null,
    title: "Need AWS credentials", body: "Please sign in to AWS.", options: ["done", "later"],
    createdAt: ago(9 * MIN), status: "open"
  };

  const verdicts = await reviewQuestions({
    questions: [qReady, qAskMerge, qAskReview, qCred1, qCred2],
    now: NOW,
    runModel: async () => ({
      reviews: [
        { id: "fq_ready_572", decision: "keep", category: "live", reason: "PR #572 waits on merge" },
        { id: "fq_ask_572", decision: "close", category: "duplicate", reason: "Same PR #572 merge ask as fq_ready_572", duplicateOf: "fq_ready_572" },
        { id: "fq_rev_572", decision: "close", category: "duplicate", reason: "This asks the same PR #572 approval as open question fq_ready_572", duplicateOf: "fq_ready_572" },
        { id: "fq_cred_1", decision: "keep", category: "live", reason: "needs creds" },
        { id: "fq_cred_2", decision: "close", category: "duplicate", reason: "This asks the same credentials question as open question fq_cred_1", duplicateOf: "fq_cred_1" }
      ]
    })
  });
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  assert.equal(byId.get("fq_ready_572").decision, "keep");
  assert.equal(byId.get("fq_ask_572").decision, "close");
  assert.equal(byId.get("fq_ask_572").duplicateOf, "fq_ready_572");
  assert.equal(byId.get("fq_rev_572").decision, "close");
  assert.equal(byId.get("fq_rev_572").duplicateOf, "fq_ready_572");
  // Downgraded non-PR cross-thread duplicate stays open with a clean kept reason (no contradictory fq_ reference!)
  assert.equal(byId.get("fq_cred_2").decision, "keep");
  assert.doesNotMatch(byId.get("fq_cred_2").reason, /open question fq_|asks the same|fq_cred_1/i);
});

test("2b. store.js _supersedeAgentAsk handles <= timestamps + null agentAskedAt, and upsertQuestion dedupes PR merge/approval asks", (t) => {
  let now = NOW;
  const store = new FleetStore({ dir: tempDir(t), now: () => now });

  // Same agentAskedAt with different dedupeKey on same thread -> supersedes in place
  const sameTs = ago(5 * MIN);
  const first = store.upsertQuestion({
    dedupeKey: "ask:coding:c1:hash1",
    kind: "agent-ask",
    threadKey: "coding:c1",
    title: "Pick strategy A or B?",
    body: "Should we use strategy A or B?",
    options: ["A", "B"],
    agentAskedAt: sameTs
  });
  const second = store.upsertQuestion({
    dedupeKey: "ask:coding:c1:hash2",
    kind: "agent-ask",
    threadKey: "coding:c1",
    title: "Pick strategy A or B?",
    body: "Should we use strategy A or B?",
    options: ["A", "B"],
    agentAskedAt: sameTs
  });
  assert.equal(second.id, first.id);
  assert.equal(second.superseded, true);
  assert.equal(store.openQuestions().length, 1);

  // Null agentAskedAt on the older open question falls back to createdAt and still supersedes when newer ask arrives
  now += MIN;
  const nullFirst = store.upsertQuestion({
    dedupeKey: "ask:coding:c2:old",
    kind: "agent-ask",
    threadKey: "coding:c2",
    title: "First question?",
    body: "First question?",
    options: ["yes", "no"],
    agentAskedAt: null
  });
  now += MIN;
  const nullSecond = store.upsertQuestion({
    dedupeKey: "ask:coding:c2:new",
    kind: "agent-ask",
    threadKey: "coding:c2",
    title: "Updated question?",
    body: "Updated question?",
    options: ["yes", "no"],
    agentAskedAt: new Date(now).toISOString()
  });
  assert.equal(nullSecond.id, nullFirst.id);
  assert.equal(nullSecond.superseded, true);

  // Cross-thread PR merge/approval dedupe on same canonical prRef (case-insensitive)
  const prAsk1 = store.upsertQuestion({
    dedupeKey: "ask:coding:c3:pr",
    kind: "agent-ask",
    mergeAsk: true,
    threadKey: "coding:c3",
    prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: ready to merge?",
    body: "Both checks green, approve and merge?",
    options: ["merge", "later"],
    agentAskedAt: new Date(now).toISOString()
  });
  now += MIN;
  const prAsk2 = store.upsertQuestion({
    dedupeKey: "ready:spshulem/openagi#572:head1",
    kind: "ready",
    threadKey: "coding:c4",
    prRef: "spshulem/openagi#572",
    title: "openAGI #572 ready. Merge?",
    body: "CI green.",
    options: ["merged", "later"]
  });
  assert.notEqual(prAsk2.id, prAsk1.id);
  assert.equal(store.question(prAsk1.id).status, "resolved");
  assert.match(store.question(prAsk1.id).resolveReason, /superseded by/i);
  assert.equal(store.openQuestions().filter((q) => /#572$/i.test(q.prRef ?? "")).length, 1);
});

test("2c. supervisor.getState() marks deck-deduped questions needsYou: false and aligns snapshot.counts.needsYou", async (t) => {
  const { supervisor } = makeSupervisor(t);
  // Seed two open questions directly in store for the same PR so cards.js dedupes the second out of deck.cards
  const q1 = supervisor.store.upsertQuestion({
    dedupeKey: "ready:Spshulem/openAGI#800:h1",
    kind: "ready",
    threadKey: "coding:t1",
    prRef: "Spshulem/openAGI#800",
    title: "openAGI #800 ready. Merge?",
    body: "CI green.",
    options: ["merged", "later"]
  });
  // Push a second raw open question directly to simulate legacy duplicate state loaded from disk
  supervisor.store.state.questions.push({
    id: "fq_legacy_dup_800",
    dedupeKey: "ask:coding:t2:800",
    kind: "agent-ask",
    mergeAsk: true,
    threadKey: "coding:t2",
    prRef: "Spshulem/openAGI#800",
    title: "openAGI #800: ready to merge?",
    body: "Merge PR #800?",
    options: ["merge", "later"],
    status: "open",
    createdAt: ago(15 * MIN),
    updatedAt: ago(15 * MIN),
    lastAskedAt: ago(15 * MIN),
    expiresAt: new Date(NOW + 12 * 3600_000).toISOString()
  });
  supervisor.store.recordSnapshot({
    at: new Date(NOW).toISOString(),
    reason: "test",
    mode: "auto",
    counts: { threads: 0, eligible: 0, inScope: 0, deferred: 0, sources: {}, byState: {}, byWatch: {}, needsYou: 2, actions: 0 },
    threads: []
  });

  const state = supervisor.getState();
  const liveCardCount = state.cards.filter((c) => c.needsYou !== false && c.kind !== "preference").length;
  const needsYouQuestionCount = state.questions.filter((q) => q.needsYou !== false).length;
  assert.equal(liveCardCount, 1);
  assert.equal(state.activeSummary.needsYou, 1);
  assert.equal(needsYouQuestionCount, 1);
  assert.equal(state.snapshot.counts.needsYou, 1);
  const dupProjected = state.questions.find((q) => q.id === "fq_legacy_dup_800");
  assert.equal(dupProjected.needsYou, false);
  assert.equal(state.questions.find((q) => q.id === q1.id).needsYou, true);
});

// ============================================================================
// 3. Live PR/CI failure detection & auto-nudge
// ============================================================================

test("3a. classifyThread classifies PR merge/approval asks with CI red / conflicts / behind / failed gate as pr-not-ready for auto-nudge", () => {
  const playbooks = loadPlaybooks();
  const askThread = makeThread({
    lastUserAt: ago(4 * 60 * MIN),
    lastActivityAt: ago(30 * MIN),
    lastAgentAt: ago(30 * MIN),
    lastAgentText: "PR #572 is up and both checks are green. Can you review and merge it?",
    lastAgentFull: "PR #572 is up and both checks are green. Can you review and merge it?"
  });

  for (const [label, prOver] of [
    ["CI red", { ci: { state: "FAILURE", failing: ["test-unit"], pending: [] } }],
    ["merge conflicts", { mergeState: "DIRTY", mergeable: "CONFLICTING" }],
    ["branch behind base", { mergeState: "BEHIND", mergeable: "MERGEABLE" }],
    ["failed required gate", { gates: [{ name: "verify", label: "BuildBot3", state: "FAILURE" }] }],
    ["cancelled required gate", { gates: [{ name: "verify", label: "BuildBot3", state: "CANCELLED" }] }],
    ["timed_out required gate", { gates: [{ name: "verify", label: "BuildBot3", state: "TIMED_OUT" }] }]
  ]) {
    const pr = makePr(prOver);
    const classified = classifyThread(askThread, { pr, now: NOW });
    assert.equal(classified.state, "pr-not-ready", `${label} should classify as pr-not-ready`);
    const decision = decideThread(classified, askThread, { pr, mode: "auto", now: NOW, playbooks });
    assert.equal(decision.action, "nudge", `${label} should trigger auto-nudge`);
    assert.equal(decision.playbook, "merge-ready");
  }

  // Unrelated credentials/prod ask MUST stay needs-human even when CI is red!
  const credsThread = makeThread({
    lastAgentText: "I need your AWS credentials / API key before I can run the test.",
    lastAgentFull: "I need your AWS credentials / API key before I can run the test."
  });
  const redPr = makePr({ ci: { state: "FAILURE", failing: ["test-unit"], pending: [] } });
  assert.equal(classifyThread(credsThread, { pr: redPr, now: NOW }).state, "needs-human");

  const prodThread = makeThread({
    lastAgentText: "Want me to deploy this to production now?",
    lastAgentFull: "Want me to deploy this to production now?"
  });
  assert.equal(classifyThread(prodThread, { pr: redPr, now: NOW }).state, "needs-human");
});

test("3b. settledAsk settles PR merge/approval agent-ask cards when notReady turns red, while keeping non-PR asks open", () => {
  const redPr = makePr({ ci: { state: "FAILURE", failing: ["ci-tests"], pending: [] } });
  const mergeAsk = {
    id: "fq_merge_ask",
    kind: "agent-ask",
    mergeAsk: true,
    prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: both checks are green, merge?",
    body: "Both checks are green. Ready to merge.",
    createdAt: ago(10 * MIN),
    agentAskedAt: ago(10 * MIN)
  };
  assert.equal(
    settledAsk(mergeAsk, { pr: redPr, notReady: "CI red: ci-tests", now: NOW }),
    "PR no longer ready: CI red: ci-tests"
  );

  const reviewAsk = {
    id: "fq_review_ask",
    kind: "agent-ask",
    mergeAsk: false,
    prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: ready for reviewer approval",
    body: "Both checks are green, please approve.",
    createdAt: ago(10 * MIN),
    agentAskedAt: ago(10 * MIN)
  };
  assert.equal(
    settledAsk(reviewAsk, { pr: redPr, notReady: "CI red: ci-tests", now: NOW }),
    "PR no longer ready: CI red: ci-tests"
  );

  // Unrelated credentials ask stays open even if PR CI is red
  const credsAsk = {
    id: "fq_creds",
    kind: "agent-ask",
    mergeAsk: false,
    prRef: "Spshulem/openAGI#572",
    title: "Need API key to test",
    body: "Please provide the API key credentials.",
    createdAt: ago(10 * MIN),
    agentAskedAt: ago(10 * MIN)
  };
  assert.equal(settledAsk(credsAsk, { pr: redPr, notReady: "CI red: ci-tests", now: NOW }), null);
});

test("3c. reconcileOpenQuestions refreshes coding:* threads from codingStore and probes live GitHub PR state", async (t) => {
  const chats = new Map([
    ["chat-arch", {
      chatId: "chat-arch",
      title: "Archived coding chat",
      executionState: "direct_owned",
      status: "idle",
      archivedAt: ago(1 * MIN),
      updatedAt: ago(1 * MIN)
    }],
    ["chat-ci", {
      chatId: "chat-ci",
      title: "CI broke coding chat",
      executionState: "direct_owned",
      status: "idle",
      archivedAt: null,
      prRefs: ["Spshulem/openAGI#572"],
      updatedAt: ago(2 * MIN)
    }]
  ]);
  const codingStore = {
    getChat: (id) => chats.get(id) ?? null,
    listAllChats: ({ includeArchived = false } = {}) => [...chats.values()].filter((c) => includeArchived || !c.archivedAt),
    readEvents: () => ({ events: [] })
  };
  let probedRefs = [];
  const { supervisor } = makeSupervisor(t, {
    runtime: { codingStore },
    deps: {
      fetchPrStates: async (refs) => {
        probedRefs = [...refs];
        return new Map([["Spshulem/openAGI#572", makePr({ ci: { state: "FAILURE", failing: ["unit"], pending: [] } })]]);
      }
    }
  });

  const qArch = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-arch:1",
    kind: "agent-ask",
    threadKey: "coding:chat-arch",
    title: "Pick option?",
    body: "Option A or B?",
    options: ["A", "B"],
    agentAskedAt: ago(10 * MIN)
  });
  const qCi = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-ci:1",
    kind: "agent-ask",
    mergeAsk: true,
    threadKey: "coding:chat-ci",
    prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: both checks are green, merge?",
    body: "Both checks passed, ready to merge.",
    options: ["merge", "later"],
    agentAskedAt: ago(10 * MIN)
  });

  const res = await supervisor.reconcileOpenQuestions({ force: true });
  assert.deepEqual(probedRefs, ["Spshulem/openAGI#572"]);
  assert.equal(supervisor.store.question(qArch.id).status, "resolved");
  assert.equal(supervisor.store.question(qArch.id).resolveReason, "session archived");
  assert.equal(supervisor.store.question(qCi.id).status, "resolved");
  assert.equal(supervisor.store.question(qCi.id).resolveReason, "PR no longer ready: CI red: unit");
  assert.equal(res.closed.length, 2);
});

test("3d. PrReadCache defaults pollMs to 90s while keeping idleProbeMs = 15m and probes open-question PRs at 90s", () => {
  const now = { value: 0 };
  const defaultCache = new PrReadCache({ now: () => now.value });
  assert.equal(defaultCache.pollMs, 90_000);
  assert.equal(defaultCache.idleProbeMs, 15 * MIN);

  // Even when configured with pollMs = 5m, an explicit open-question PR (waiting set) probes at 90s
  const configured = new PrReadCache({ now: () => now.value, pollMs: 5 * MIN, idleProbeMs: 15 * MIN });
  const ref = "Spshulem/openAGI#572";
  configured.store(ref, { ...makePr(), fingerprint: "fp1" });
  now.value = 89_000;
  assert.deepEqual(configured.plan([ref], { waiting: new Set([ref]) }).probe, []);
  now.value = 90_000;
  assert.deepEqual(configured.plan([ref], { waiting: new Set([ref]) }).probe, [ref]);
  // Without an open question, a clean PR still waits until 15m idleProbeMs
  assert.deepEqual(configured.plan([ref]).probe, []);
  now.value = 15 * MIN;
  assert.deepEqual(configured.plan([ref]).probe, [ref]);
});

// ============================================================================
// 4. Full Decision context + clickable prUrl everywhere
// ============================================================================

test("4a. DEFAULTS.bodyMax is 900 and decision-context preserves rich prose up to 600 chars", (t) => {
  assert.equal(DEFAULTS.bodyMax, 900);
  const store = new FleetStore({ dir: tempDir(t), now: () => NOW });
  const longBody = "Detailed context explaining why we need to choose between migrating the queue worker in place or introducing a dual-write phase with rollback safety checks. ".repeat(4).trim();
  assert.ok(longBody.length > 500 && longBody.length < 900);
  const q = store.upsertQuestion({
    dedupeKey: "ask:coding:c1:long",
    kind: "agent-ask",
    threadKey: "coding:c1",
    title: "Choose migration strategy?",
    body: longBody,
    options: ["in-place", "dual-write"]
  });
  assert.equal(q.body.length, longBody.length);

  const longDecision = "Should we migrate the background worker queue in place during the Sunday maintenance window with zero extra storage cost, or run a dual-write phase for 48 hours so we can verify parity and roll back instantaneously if anything regresses?";
  assert.ok(longDecision.length > 230);
  const longBlocked = "Blocked because enabling the dual-write phase requires choosing whether to accept temporary duplicate metric events in the analytics warehouse or pause metric ingestion until backfill completes across all shards.";
  assert.ok(longBlocked.length > 200);
  const ctx = buildDecisionContext({
    question: { ...q, reviewedAt: ago(1 * MIN) },
    reviewBrief: {
      decision: longDecision,
      currentState: longBlocked,
      recommendation: "Recommend dual-write with temporary metric dedupe key so rollback stays safe while keeping analytics accurate across every customer tenant during the migration window."
    }
  });
  assert.equal(ctx.decision, longDecision);
  assert.equal(ctx.blocked, longBlocked);
  assert.ok(ctx.recommendation.includes("during the migration window"));
});

test("4b. prUrlForRef populates clickable prUrl on questionView, buildSnapshot fallback, threadDetail fallback, and cards prMeta.url", async (t) => {
  assert.equal(prUrlForRef("Spshulem/openAGI#572"), "https://github.com/Spshulem/openAGI/pull/572");
  assert.equal(prUrlForRef("not-a-pr"), null);

  const { supervisor } = makeSupervisor(t);
  const q = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:c-url:1",
    kind: "agent-ask",
    threadKey: "coding:c-url",
    prRef: "Spshulem/openAGI#572",
    title: "openAGI #572: review?",
    body: "Please review #572.",
    options: ["approve", "later"]
  });

  // 1. questionView
  const qView = supervisor.questionView(q, new Map());
  assert.equal(qView.prUrl, "https://github.com/Spshulem/openAGI/pull/572");

  // 2. cards.js prUrl, decisionContext.sources (populated from prMeta.url), and resources
  const card = buildSupervisorCard(qView, {});
  assert.equal(card.prUrl, "https://github.com/Spshulem/openAGI/pull/572");
  assert.ok(card.decisionContext.sources.some((s) => s.url === "https://github.com/Spshulem/openAGI/pull/572"));
  assert.ok(card.resources.some((r) => r.url === "https://github.com/Spshulem/openAGI/pull/572"));

  // 3. threadDetail fallback when no live row exists
  const detail = supervisor.threadDetail("coding:c-url");
  assert.equal(detail.pr.ref, "Spshulem/openAGI#572");
  assert.equal(detail.pr.url, "https://github.com/Spshulem/openAGI/pull/572");

  // 4. buildSnapshot fallback when pr map is empty (PR unreadable)
  const snap = supervisor.buildSnapshot({
    started: NOW,
    finished: NOW,
    reason: "test",
    mode: "auto",
    threads: [makeThread({ key: "coding:c-url", prRefs: ["Spshulem/openAGI#572"] })],
    inScope: [makeThread({ key: "coding:c-url", prRefs: ["Spshulem/openAGI#572"] })],
    items: [{ thread: makeThread({ key: "coding:c-url", prRefs: ["Spshulem/openAGI#572"] }), classified: { state: "idle-no-pr", reason: "PR state unknown", blockers: [] }, pr: null }],
    decisions: [],
    manager: null,
    infra: {},
    storage: null,
    delivery: { mode: "cli", ready: true },
    sourceErrors: {}
  });
  assert.equal(snap.threads[0].pr.ref, "Spshulem/openAGI#572");
  assert.equal(snap.threads[0].pr.url, "https://github.com/Spshulem/openAGI/pull/572");
});

// ============================================================================
// 5. Slim /fleet/api/state HTTP payload
// ============================================================================

test("5. /fleet/api/state slims historical questions & reviewClosed (cap 25, strips contextSnapshot) and never leaks ledger or lastPrReads", async (t) => {
  const bigBlob = { agentSummary: "x".repeat(50_000), recentMessages: [{ role: "assistant", text: "y".repeat(50_000) }] };
  const fakeSupervisor = {
    getState: () => ({
      mode: "auto",
      enabled: true,
      ledger: { "codex:1": { nudges: [{ detail: "secret" }] } },
      lastPrReads: { "Spshulem/openAGI#1": { huge: true } },
      questions: [
        { id: "fq_open_1", status: "open", title: "Live open question", options: ["yes", "no"], contextSnapshot: bigBlob },
        ...Array.from({ length: 40 }, (_, i) => ({
          id: `fq_closed_${i}`,
          status: i % 2 === 0 ? "resolved" : "dismissed",
          title: `Old question ${i}`,
          answeredAt: new Date(NOW - (40 - i) * MIN).toISOString(),
          contextSnapshot: bigBlob
        }))
      ],
      reviewClosed: Array.from({ length: 35 }, (_, i) => ({
        id: `fq_rev_${i}`,
        status: "resolved",
        resolvedBy: "review",
        reviewCategory: "stale",
        reviewReason: "merged",
        answeredAt: new Date(NOW - i * MIN).toISOString(),
        contextSnapshot: bigBlob
      })),
      cards: []
    })
  };

  const route = createFleetRoute({ supervisor: fakeSupervisor });
  const res = await route("GET", "/fleet/api/state", new URL("http://localhost/fleet/api/state"), async () => ({}));
  assert.equal(res.status, 200);
  const body = res.body;
  assert.equal("ledger" in body, false, "ledger must never leak into HTTP state");
  assert.equal("lastPrReads" in body, false, "lastPrReads must never leak into HTTP state");

  const openQs = body.questions.filter((q) => q.status === "open");
  const closedQs = body.questions.filter((q) => q.status !== "open");
  assert.equal(openQs.length, 1);
  assert.equal(closedQs.length, 25, "historical questions capped to 25");
  // Kept the 25 most recent historical questions (indices 15..39)
  assert.equal(closedQs[0].id, "fq_closed_39");
  assert.ok(closedQs.every((q) => !("contextSnapshot" in q)), "historical questions omit bulky contextSnapshot");

  assert.equal(body.reviewClosed.length, 25, "reviewClosed capped to 25");
  assert.ok(body.reviewClosed.every((q) => !("contextSnapshot" in q)), "reviewClosed omits bulky contextSnapshot");

  // Direct unit check on slimHttpState
  const slimmed = slimHttpState({ ledger: {}, lastPrReads: new Map(), reviewClosed: [{ id: "r1", contextSnapshot: bigBlob }] });
  assert.equal("ledger" in slimmed, false);
  assert.equal("lastPrReads" in slimmed, false);
  assert.equal("contextSnapshot" in slimmed.reviewClosed[0], false);
});
