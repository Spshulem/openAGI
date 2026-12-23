import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isSupervisorActionableDirective, ownerPrincipal } from "../src/owner-authority.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { shouldHoldForContext } from "../src/fleet/decision-context.js";
import { FleetStore } from "../src/fleet/store.js";
import { decideThread } from "../src/fleet/policy.js";
import { REWRITE_ONLY_KINDS } from "../src/fleet/proactive-gate.js";
import { FleetSupervisor, settledAsk, shouldCloseSettledPrAgentCard } from "../src/fleet/supervisor.js";
import { treatsPrAsOpen } from "../src/fleet/terminal-prs.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-spoken-paseo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("spoken dictation directives with fillers like 'like' auto-authorize fleet_send_message under session_messaging=auto while passive questions and vetoes stay gated", async () => {
  const dictatedPrompt =
    "Any blog post that we did not create should not be on our blog. I only want that reference there. " +
    "So like remove any we shouldn't have any duplicate so anything only the stuff that we've generated should be on our blog " +
    "and then anything That they were previously had can be on the guides or whatever is owned by Squarespace. " +
    "So let's like deduplicate that stuff. And then can we do like a performance? Like I'm looking at a report that someone sent " +
    "and they're claiming that our performance went up by like 25% over November. And I'm curious how much is that attributed to the guides?";

  assert.equal(isSupervisorActionableDirective(dictatedPrompt), true);

  // Additional spoken cleanup / report forms
  assert.equal(isSupervisorActionableDirective("Let's kind of consolidate those duplicate pages."), true);
  assert.equal(isSupervisorActionableDirective("Can you do like a quick performance report?"), true);
  assert.equal(isSupervisorActionableDirective("Those migrated posts should not be on our blog."), true);
  assert.equal(isSupervisorActionableDirective("I only want generated posts shown there."), true);

  // Passive questions & vetoes MUST stay false
  assert.equal(isSupervisorActionableDirective("what did the Strictly Explora agent say?"), false);
  assert.equal(isSupervisorActionableDirective("is anything actually working on their side?"), false);
  assert.equal(isSupervisorActionableDirective("don't touch the blog, just list duplicates"), false);
  assert.equal(isSupervisorActionableDirective("no, wait until I review it"), false);
  assert.equal(isSupervisorActionableDirective("can you list the posts on our blog?"), false);

  // End-to-end ToolRegistry gate under read-tainted turn with session_messaging: "auto"
  const sent = [];
  const pendingActions = new PendingActionStore();
  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  registry.register({
    name: "fleet_send_message",
    source: "fleet",
    needsConfirmation: true,
    sideEffects: true,
    supervisorAutoApprove: true,
    summarize: (args) => `Send to ${args.targetKey}`,
    handler: async (args) => {
      sent.push(args);
      return { ok: true, status: "sent" };
    }
  });

  const baseCtx = {
    sessionId: "devices:supervisor:main",
    __owner: ownerPrincipal("owner"),
    runtime: {
      fleetSupervisor: {
        store: {
          preferences: () => ({
            autoApprove: true,
            autoApproveCategories: { session_messaging: "auto" }
          })
        }
      }
    }
  };

  // Dictated directive runs immediately without awaiting_owner_confirmation
  const allowed = await registry.invoke(
    "fleet_send_message",
    { targetKey: "paseo:srv_YPz.explora", message: "Dedupe migrated blog posts into a PR and run a November performance report." },
    { ...baseCtx, __turn: { intent: dictatedPrompt, untrusted: true, isSupervisorThread: true, supervisorAutoApprove: true } }
  );
  assert.equal(allowed.ok, true);
  assert.equal(allowed.result.status, "sent");
  assert.equal(sent.length, 1);

  // Vetoed prompt stays gated
  const blocked = await registry.invoke(
    "fleet_send_message",
    { targetKey: "paseo:srv_YPz.explora", message: "Dedupe blog posts." },
    { ...baseCtx, __turn: { intent: "don't touch the blog, just list duplicates", untrusted: true, isSupervisorThread: true, supervisorAutoApprove: true } }
  );
  assert.equal(blocked.ok, true);
  assert.equal(blocked.result.status, "awaiting_owner_confirmation");
  assert.equal(sent.length, 1);
});

test("live interactive agent-card and prompt cards are never held by gateDecisionContext or shouldHoldForContext", async (t) => {
  const ctx = { askType: "decision", complete: false, missing: ["progress", "blocked"] };
  const now = Date.parse("2026-12-22T00:15:30.000Z");
  const req = { at: "2026-12-22T00:15:26.000Z", sent: true, missing: ["progress", "blocked"] };

  assert.equal(shouldHoldForContext({ kind: "agent-card", contextRequest: req }, ctx, now), false);
  assert.equal(shouldHoldForContext({ kind: "prompt", contextRequest: req }, ctx, now), false);
  assert.equal(shouldHoldForContext({ kind: "agent-ask", meta: { paseoPermissionId: "permission-123" }, contextRequest: req }, ctx, now), false);
  // Non-card agent-ask with incomplete context still holds when a context request was sent.
  assert.equal(shouldHoldForContext({ kind: "agent-ask", contextRequest: req }, ctx, now), true);

  const supervisor = new FleetSupervisor({
    dataDir: tempDir(t),
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });
  const gated = await supervisor.gateDecisionContext(
    {
      id: "fq_card_1",
      kind: "agent-card",
      threadKey: "paseo:srv.5c7b45cd",
      title: "Run where (2 open)",
      body: "Where should I run Steel?",
      options: ["My MacBook (Recommended)", "buildbot3", "Dismiss"],
      meta: { app: "paseo", paseoPermissionId: "permission-31a2" }
    },
    { byKey: new Map(), budgetLeft: 2, started: now }
  );
  assert.equal(gated.hold, false);
  assert.equal(gated.sent, false);
});

test("cardIntent and FleetStore preserve all structured multi-choice questions and options without clipping", (t) => {
  const now = Date.parse("2026-12-22T00:15:00.000Z");
  const thread = {
    key: "paseo:srv.5c7b45cd",
    kind: "paseo",
    title: "Kudos integration questions & call reply",
    repo: "buildbetter-app/docs",
    agentStatus: "waiting",
    lastActivityAt: new Date(now).toISOString(),
    meta: {
      pendingCard: {
        app: "paseo",
        cardId: "permission-31a2",
        requestId: "permission-31a2",
        at: new Date(now).toISOString(),
        items: [
          {
            itemId: "permission-31a2:0",
            header: "Run where",
            question: "Where should I run the Steel browser and impersonate.sh?",
            options: ["My MacBook (Recommended)", "buildbot3", "Another SSH host"],
            multiSelect: false,
            freeText: true,
            at: new Date(now).toISOString()
          },
          {
            itemId: "permission-31a2:1",
            header: "Sign-in",
            question: "Should I use the same sign-in as before (Melanie in Kudos production)?",
            options: ["Same as before (Recommended)", "Different account"],
            multiSelect: false,
            freeText: true,
            at: new Date(now).toISOString()
          }
        ]
      }
    }
  };
  const decision = decideThread(
    { state: "needs-human", reason: "agent asks: question card", ask: { topic: "decision", card: thread.meta.pendingCard } },
    thread,
    { now, mode: "auto" }
  );
  assert.equal(decision.question.kind, "agent-card");
  assert.match(decision.question.body, /Where should I run the Steel browser/);
  assert.match(decision.question.body, /Sign-in: Should I use the same sign-in as before/);
  assert.match(decision.question.body, /1\. Same as before \(Recommended\)/);
  assert.match(decision.question.body, /2\. Different account/);
  assert.equal(decision.question.meta.items.length, 2);

  // Store must persist meta.items as structured objects and keep paseoPermissionId + projectPriority even with >12 keys
  const store = new FleetStore({ dir: tempDir(t) });
  const saved = store.upsertQuestion({
    ...decision.question,
    meta: {
      ...decision.question.meta,
      extra1: "a",
      extra2: "b",
      extra3: "c",
      projectPriority: "high"
    }
  });
  assert.equal(Array.isArray(saved.meta.items), true);
  assert.equal(saved.meta.items.length, 2);
  assert.equal(saved.meta.items[1].question, "Should I use the same sign-in as before (Melanie in Kudos production)?");
  assert.deepEqual(saved.meta.items[1].options, ["Same as before (Recommended)", "Different account"]);
  assert.equal(saved.meta.paseoPermissionId, "permission-31a2");
  assert.equal(saved.meta.projectPriority, "high");
});

test("agent_question_card is rewrite-only (guaranteed delivery) and newly surfaced Paseo agent-card posts once to Supervisor chat", async (t) => {
  assert.equal(REWRITE_ONLY_KINDS.has("agent_question_card"), true);

  const dataDir = tempDir(t);
  const posted = [];
  const dedupeSeen = new Set();
  const now = Date.parse("2026-12-22T00:20:00.000Z");
  const waitingThread = {
    key: "paseo:srv.5c7b45cd",
    kind: "paseo",
    id: "5c7b45cd",
    title: "Kudos integration questions & call reply",
    repo: "buildbetter-app/docs",
    agentStatus: "waiting",
    lastActivityAt: new Date(now).toISOString(),
    lastAgentAt: new Date(now).toISOString(),
    lastAgentText: "Waiting for your answer.",
    prRefs: [],
    openTasks: [],
    meta: {
      serverId: "srv",
      pendingCard: {
        app: "paseo",
        cardId: "perm-1",
        requestId: "perm-1",
        at: new Date(now).toISOString(),
        items: [
          { itemId: "perm-1:0", header: "Run where", question: "Where should I run Steel?", options: ["My MacBook (Recommended)", "buildbot3"], multiSelect: false, freeText: true, at: new Date(now).toISOString() },
          { itemId: "perm-1:1", header: "Sign-in", question: "Use same sign-in?", options: ["Same as before", "Different"], multiSelect: false, freeText: true, at: new Date(now).toISOString() }
        ]
      }
    }
  };
  const supervisor = new FleetSupervisor({
    dataDir,
    config: { mode: "auto", paseo: { enabled: true }, review: { enabled: false } },
    deps: {
      now: () => now,
      getSupervisorChatMessages: () => [],
      listCodexThreads: async () => [],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      listPaseoThreads: async () => [waitingThread],
      listWorkbenchThreads: async () => [],
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      probeBuildBot3: async () => null,
      checkLb: async () => null,
      fetchPrStates: async () => new Map(),
      fetchPrProbes: async () => new Map(),
      fetchPrStateLite: async () => null,
      listOpenPrsForRepo: async () => [],
      executor: {
        deliver: async () => ({ status: "sent", route: "paseo-send", detail: "ok" }),
        probe: async () => ({ mode: "paseo", ready: true, detail: "ok", apps: {} })
      }
    }
  });
  supervisor.postSupervisorChatUpdate = async (content, opts = {}) => {
    if (opts.dedupeKey && dedupeSeen.has(opts.dedupeKey)) {
      return { posted: false, deduped: true };
    }
    if (opts.dedupeKey) dedupeSeen.add(opts.dedupeKey);
    posted.push({ content, opts });
    return { posted: true };
  };

  await supervisor.tick({ now });
  await supervisor.tick({ now: now + 30_000 });

  assert.equal(posted.length, 1, `expected exactly 1 deduped chat post, got ${posted.length}`);
  assert.equal(posted[0].opts.metadata.kind, "agent_question_card");
  assert.match(posted[0].content, /Kudos integration questions/);
  assert.match(posted[0].content, /\*\*Question 1:\*\* Where should I run Steel\?/);
  assert.match(posted[0].content, /\*\*Question 2:\*\* Use same sign-in\?/);
  assert.match(posted[0].content, /My MacBook \(Recommended\)/);
  assert.match(posted[0].content, /Same as before/);
  assert.match(posted[0].content, /Pick an option below/);
  assert.equal(Array.isArray(posted[0].opts.metadata.decisionCards), true);
  assert.equal(posted[0].opts.metadata.decisionCards.length, 2);
  assert.deepEqual(
    posted[0].opts.metadata.decisionCards[0].options.map((o) => o.reply),
    ["Question 1: 1", "Question 1: 2"]
  );
  assert.equal(posted[0].opts.metadata.decisionCards[0].options[0].style, "primary");
  assert.deepEqual(
    posted[0].opts.metadata.decisionCards[1].options.map((o) => o.reply),
    ["Question 2: 1", "Question 2: 2"]
  );
});

test("treatsPrAsOpen detects unmerged/in-this-PR phrasing in options and meta.items, and false once merged", () => {
  const ref = "buildbetter-app/buildbetter#12547";
  assert.equal(
    treatsPrAsOpen(
      {
        title: "Scale Wave PR 1 — Unlimited streaming",
        body: "How should I handle this review thread before merging #12475?",
        options: [
          "1. Accept a separate UI follow-up",
          "2. Keep the PR unmerged until the UI owner fixes it",
          "3. Authorize a narrow picker fix and browser QA in this PR"
        ]
      },
      ref
    ),
    true
  );

  // Also caught via meta.items options even when body/options omit it
  assert.equal(
    treatsPrAsOpen(
      {
        title: "Scope question",
        body: "How should I proceed?",
        options: ["Follow up"],
        meta: {
          items: [
            {
              question: "Pick one",
              options: ["Authorize a narrow picker fix in this PR", "Defer"]
            }
          ]
        }
      },
      ref
    ),
    true
  );

  // Explicitly merged text never matches treatsPrAsOpen
  assert.equal(
    treatsPrAsOpen(
      {
        title: "Scale Wave PR 1",
        body: "#12547 is already merged; follow up?",
        options: ["Keep the PR unmerged until fixed"]
      },
      ref
    ),
    false
  );

  assert.equal(treatsPrAsOpen({ title: "x", body: "Keep the PR unmerged" }, null), false);
});

test("shouldCloseSettledPrAgentCard and reapGhostQuestions auto-close merged-PR zombie agent-cards while keeping live deploy and open-PR cards", async (t) => {
  const scaleWaveCard = {
    id: "fq_fcd1db2d7a624a2e",
    kind: "agent-card",
    prRef: "buildbetter-app/buildbetter#12547",
    threadKey: "paseo:srv_YPz-2GSDPtzJ.c0c6a983-67e3-45f3-a39b-ea8350dc8d34",
    title: "Scale Wave PR 1 — Unlimited streaming",
    body: "Codex found that the existing picker counts sampled page IDs. How should I handle this review thread before merging #12475? 2. Keep the PR unmerged until the UI owner fixes it 3. Authorize a narrow picker fix and browser QA in this PR",
    options: [
      "1. Accept a separate UI follow-up",
      "2. Keep the PR unmerged until the UI owner fixes it",
      "3. Authorize a narrow picker fix in this PR"
    ],
    createdAt: "2026-12-23T00:47:12.002Z",
    agentAskedAt: "2026-12-22T05:32:13.526Z",
    meta: { paseoPermissionId: "permission-call_f0792f355de14abdad30875974991fc4" }
  };
  const stalePendingThread = {
    key: scaleWaveCard.threadKey,
    kind: "paseo",
    meta: { pendingCard: { requestId: "permission-call_f0792f355de14abdad30875974991fc4" } }
  };
  const merged12547 = { ref: "buildbetter-app/buildbetter#12547", state: "MERGED", mergedAt: "2026-12-22T18:00:00.000Z" };
  // Closes even with stale pendingCard because wording treats the PR as unmerged
  assert.equal(shouldCloseSettledPrAgentCard(scaleWaveCard, { settledPr: merged12547, thread: stalePendingThread }), "#12547 already merged");
  assert.equal(settledAsk(scaleWaveCard, { pr: merged12547, thread: stalePendingThread }), "#12547 already merged");

  // Closes #12499 cards with no active Paseo prompt
  const bobCard = {
    id: "fq_b917767a37774599",
    kind: "agent-card",
    prRef: "buildbetter-app/buildbetter#12499",
    threadKey: "paseo:srv_YPz-2GSDPtzJ.273046e6-98a3-4f52-a621-41050cf6bdae",
    title: "Coordinate the authorized BoB releas: Staging infra (2 open)",
    body: "Should these two staging settings be applied so the release can deploy?",
    options: ["Apply both (Recommended)", "Ask the PR authors first", "Hold everything", "Dismiss"],
    createdAt: "2026-12-22T08:57:23.265Z",
    agentAskedAt: "2026-12-21T09:54:51.434Z",
    meta: { paseoPermissionId: "permission-c8500780-daa2-4ceb-b4e5-6d31a4b49b05" }
  };
  const merged12499 = { ref: "buildbetter-app/buildbetter#12499", state: "MERGED", mergedAt: "2026-12-21T12:00:00.000Z" };
  assert.equal(
    shouldCloseSettledPrAgentCard(bobCard, { settledPr: merged12499, thread: { key: bobCard.threadKey, kind: "paseo", meta: {} } }),
    "#12499 already merged (no active prompt)"
  );

  // Keeps open a live post-merge deploy prompt (active prompt + asked after merge + deploy ask)
  const liveDeployCard = {
    ...bobCard,
    id: "fq_live_deploy",
    agentAskedAt: "2026-12-21T14:00:00.000Z",
    createdAt: "2026-12-21T14:00:00.000Z",
    body: "#12499 is already merged. Ready to deploy to staging?"
  };
  const liveThread = {
    key: bobCard.threadKey,
    kind: "paseo",
    meta: { pendingCard: { requestId: bobCard.meta.paseoPermissionId } }
  };
  assert.equal(shouldCloseSettledPrAgentCard(liveDeployCard, { settledPr: merged12499, thread: liveThread }), null);
  assert.equal(settledAsk(liveDeployCard, { pr: merged12499, thread: liveThread }), null);

  // Keeps open an OPEN PR card (#12446)
  const openSlackCard = {
    id: "fq_f650d211cfa34db7",
    kind: "agent-card",
    prRef: "buildbetter-app/buildbetter#12446",
    threadKey: "paseo:srv_YPz-2GSDPtzJ.140f03c3-0be2-4276-a59e-41a1dc12fb44",
    title: "Fix Slack marketplace submission",
    body: "Which supported replacement should I use for the Marketplace Review app?",
    options: ["Use Staging", "Restore Testing", "Dismiss"],
    meta: { paseoPermissionId: "permission-call_5ad7a04637454635bebb7f8fad17e481" }
  };
  const open12446 = { ref: "buildbetter-app/buildbetter#12446", state: "OPEN" };
  assert.equal(shouldCloseSettledPrAgentCard(openSlackCard, { settledPr: open12446, thread: null }), null);

  // End-to-end reapGhostQuestions check
  const supervisor = new FleetSupervisor({
    dataDir: tempDir(t),
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });
  const qScale = supervisor.store.upsertQuestion({ ...scaleWaveCard, dedupeKey: "card:1" });
  const qBob = supervisor.store.upsertQuestion({ ...bobCard, dedupeKey: "card:2" });
  const qSlack = supervisor.store.upsertQuestion({ ...openSlackCard, dedupeKey: "card:3" });

  const prs = new Map([
    [merged12547.ref, merged12547],
    [merged12499.ref, merged12499],
    [open12446.ref, open12446]
  ]);
  const byKey = new Map([
    [stalePendingThread.key, stalePendingThread],
    [bobCard.threadKey, { key: bobCard.threadKey, kind: "paseo", meta: {} }]
  ]);

  const reaped = supervisor.reapGhostQuestions({ prs, byKey, now: Date.parse("2026-12-23T01:00:00.000Z") });
  const reapedIds = reaped.map((r) => r.id).sort();
  assert.deepEqual(reapedIds, [qScale.id, qBob.id].sort());
  const openIds = supervisor.store.openQuestions().map((q) => q.id);
  assert.deepEqual(openIds, [qSlack.id]);
});

test("Paseo multi-question agent-card answerQuestionItems batches partial answers and dispatches directly via expectedPermissionId without queueing", async (t) => {
  const deliveries = [];
  let sendOwnerMessageCalls = 0;
  const threadKey = "paseo:srv_abc.slack-review";
  const permId = "permission-call_slack_1";
  const supervisor = new FleetSupervisor({
    dataDir: tempDir(t),
    config: { paseo: { enabled: true } },
    deps: {
      getSupervisorChatMessages: () => [],
      executor: {
        deliver: async (args) => {
          deliveries.push(args);
          return { status: "sent", route: "paseo-send", detail: "Answered Paseo question directly" };
        }
      }
    }
  });
  supervisor.sendOwnerMessage = async () => {
    sendOwnerMessageCalls += 1;
    throw new Error("sendOwnerMessage must not be called for Paseo permission agent-card");
  };
  supervisor.lastThreads.set(threadKey, {
    key: threadKey,
    kind: "paseo",
    id: "slack-review",
    agentStatus: "waiting",
    meta: { serverId: "srv_abc", pendingCard: { requestId: permId } }
  });
  const q = supervisor.store.upsertQuestion({
    dedupeKey: "card:slack-multi",
    kind: "agent-card",
    threadKey,
    title: "Fix Slack marketplace submission (2 open)",
    body: "Which replacement? Can I prepare the change?",
    options: ["Use Staging", "Restore Testing", "Dismiss"],
    meta: { app: "paseo", paseoPermissionId: permId, cardId: permId }
  });
  // Seed a stale queuedOwnerMessages entry linked to this question to verify cleanup.
  supervisor.store.enqueueOwnerMessage({
    threadKey,
    message: "stale partial answer",
    source: "owner-answer",
    questionId: q.id
  });
  const card = {
    questionId: q.id,
    threadKey,
    questionItems: [
      { itemId: `${permId}:0`, index: 1, label: "Replacement", question: "Which replacement?", options: ["Staging", "Testing"] },
      { itemId: `${permId}:1`, index: 2, label: "Prepare PR", question: "Prepare the Staging change?", options: ["Yes", "No"] }
    ],
    questionItemsSummary: { totalQuestions: 2 }
  };

  // Partial answer: saved locally as queued without calling sendOwnerMessage or executor.deliver.
  const partial = await supervisor.answerQuestionItems(q, card, {
    items: [{ itemId: `${permId}:0`, answer: "Staging" }]
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.status, "queued");
  assert.equal(sendOwnerMessageCalls, 0);
  assert.equal(deliveries.length, 0);
  assert.equal(supervisor.store.question(q.id).status, "open");
  assert.equal(supervisor.store.question(q.id).meta.itemAnswers[`${permId}:0`].status, "queued");
  assert.equal(supervisor.store.question(q.id).meta.itemAnswers[`${permId}:0`].handoffKey, undefined);

  // Completing the remaining answer dispatches both together via executor.deliver.
  const done = await supervisor.answerQuestionItems(supervisor.store.question(q.id), card, {
    items: [{ itemId: `${permId}:1`, answer: "Yes, prepare it" }]
  });
  assert.equal(done.ok, true);
  assert.equal(done.status, "delivered");
  assert.equal(sendOwnerMessageCalls, 0);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].expectedPermissionId, permId);
  assert.equal(deliveries[0].ownerChoice, "1: Staging\n2: Yes, prepare it");
  assert.equal(deliveries[0].message, "1: Staging\n2: Yes, prepare it");
  assert.equal(supervisor.store.question(q.id).status, "answered");
  assert.equal(supervisor.store.queuedOwnerMessages().filter((m) => m.questionId === q.id).length, 0);
});

test("Paseo multi-question agent-card answered in one call delivers immediately and closes", async (t) => {
  const deliveries = [];
  const threadKey = "paseo:srv_abc.bob-multi";
  const permId = "permission-call_bob_2";
  const supervisor = new FleetSupervisor({
    dataDir: tempDir(t),
    config: { paseo: { enabled: true } },
    deps: {
      getSupervisorChatMessages: () => [],
      executor: {
        deliver: async (args) => {
          deliveries.push(args);
          return { status: "sent", route: "paseo-send", detail: "Answered Paseo question directly" };
        }
      }
    }
  });
  const q = supervisor.store.upsertQuestion({
    dedupeKey: "card:bob-multi",
    kind: "agent-card",
    threadKey,
    title: "BoB staging/prod keys (2 open)",
    body: "Staging and prod key choices",
    options: ["Apply both", "Hold", "Dismiss"],
    meta: { app: "paseo", paseoPermissionId: permId, cardId: permId }
  });
  const card = {
    questionId: q.id,
    threadKey,
    questionItems: [
      { itemId: `${permId}:0`, index: 1, label: "Staging", question: "Apply both?", options: ["Apply both", "Hold"] },
      { itemId: `${permId}:1`, index: 2, label: "Prod", question: "Prod key?", options: ["Confirm", "Revert"] }
    ],
    questionItemsSummary: { totalQuestions: 2 }
  };
  const res = await supervisor.answerQuestionItems(q, card, {
    items: [
      { itemId: `${permId}:0`, answer: "Apply both" },
      { itemId: `${permId}:1`, answer: "Confirm" }
    ]
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "delivered");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].expectedPermissionId, permId);
  assert.equal(deliveries[0].ownerChoice, "1: Apply both\n2: Confirm");
  assert.equal(supervisor.store.question(q.id).status, "answered");
});

test("syncWorkBlockers suppresses and auto-resolves duplicate work-blocker on a thread waiting on an open agent-card", (t) => {
  const threadKey = "paseo:srv_abc.slack-waiting";
  const sup = new FleetSupervisor({
    dataDir: tempDir(t),
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });
  sup.lastThreads.set(threadKey, {
    key: threadKey,
    kind: "paseo",
    agentStatus: "waiting",
    state: "needs-human"
  });
  sup.activeWork.trackWork({
    goal: "Restore Slack Marketplace review environment",
    theme: "Slack Marketplace review",
    project: "BuildBetter",
    state: "blocked",
    pinned: true,
    urgency: "high",
    owner: { kind: "human", threadKey },
    blocker: "Testing was retired; need a replacement.",
    nextAction: "Pick Staging or restore Testing."
  });

  // Before an agent-card exists, work-blocker is opened normally.
  sup.syncWorkBlockers();
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "work-blocker").length, 1);

  // Once an open agent-card exists on the same waiting thread, syncWorkBlockers resolves the duplicate.
  sup.store.upsertQuestion({
    dedupeKey: "card:slack-waiting",
    kind: "agent-card",
    threadKey,
    title: "Slack marketplace replacement",
    body: "Use Staging or restore Testing?",
    options: ["Use Staging", "Restore Testing", "Dismiss"],
    meta: { app: "paseo", paseoPermissionId: "permission-slack-wait" }
  });
  sup.syncWorkBlockers();
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "work-blocker").length, 0);
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "agent-card").length, 1);
});
