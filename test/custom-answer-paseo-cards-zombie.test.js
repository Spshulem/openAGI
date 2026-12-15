import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CARD_EXCLUSIONS } from "../src/fleet/contracts.js";
import { classifyThread } from "../src/fleet/classify.js";
import { HandoffWatchStore, STALL_REPORT_MS, evaluateHandoffWatch } from "../src/fleet/handoff-watch.js";
import { deliverPaseo } from "../src/fleet/paseo-delivery.js";
import { decideThread } from "../src/fleet/policy.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createPaseoSource, paseoThread } from "../src/fleet/sources/paseo.js";
import { FleetStore, READY_PR_HEAD_HOLD_MS, normalizePrRefKey } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-hub-track2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(start = Date.parse("2026-12-10T12:00:00.000Z")) {
  let ms = start;
  const fn = () => ms;
  fn.advance = (delta) => { ms += delta; };
  fn.set = (next) => { ms = next; };
  return fn;
}

function makeJsonBody(obj) {
  return async () => obj;
}

function makeUrl(p) {
  return new URL(`http://localhost${p}`);
}

function makeSupervisor(t, { now = makeClock(), threads = [], prs = new Map(), activeWorkItems = [], delivered = [], runtime = null } = {}) {
  const dir = tempDir(t);
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: {
      mode: "auto",
      ownerName: "Spencer",
      paseo: { enabled: true },
      limits: {}
    },
    runtime,
    deps: {
      now,
      listCodexThreads: async () => [],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      listPaseoThreads: async () => threads,
      listWorkbenchThreads: async () => [],
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      probeBuildBot3: async () => null,
      checkLb: async () => null,
      fetchPrStates: async (refs) => new Map(refs.map((r) => [r, prs.get(r)]).filter(([, v]) => Boolean(v))),
      fetchPrProbes: async () => new Map(),
      fetchPrStateLite: async (ref) => prs.get(ref) ?? null,
      listOpenPrsForRepo: async () => [],
      executor: {
        deliver: async (args) => {
          delivered.push(args);
          return { status: "sent", route: args.route ?? "paseo-send", detail: "Delivered in test" };
        },
        probe: async () => ({ mode: "paseo", ready: true, detail: "ok", apps: {} })
      },
      judgeProactiveUpdate: async ({ candidateText }) => ({ send: true, text: candidateText, agentReviewed: true, modelCalled: false })
    }
  });
  if (activeWorkItems.length > 0) {
    supervisor.activeWork.getActiveWork = () => ({ items: activeWorkItems });
  }
  return { supervisor, dir, now };
}

test("routes.js + answerWithCustomText: accepts customAnswer, freeText, reply, and non-option answer without 400/409", async (t) => {
  const delivered = [];
  const { supervisor } = makeSupervisor(t, { delivered });
  const route = createFleetRoute({ supervisor });

  // Case 1: Question with no threadKey + customAnswer
  const q1 = supervisor.store.upsertQuestion({
    dedupeKey: "custom:no-thread:1",
    kind: "infra",
    title: "Needs decision",
    body: "Pick one",
    options: ["Restart", "Later"]
  });
  const res1 = await route("POST", `/fleet/api/questions/${q1.id}`, makeUrl(`/fleet/api/questions/${q1.id}`), makeJsonBody({
    customAnswer: "Hold off until after the webinar at 4pm"
  }));
  assert.equal(res1.status, 200);
  assert.equal(res1.body.closed, true);
  assert.equal(supervisor.store.question(q1.id).status, "answered");
  assert.equal(supervisor.store.question(q1.id).answer, "Hold off until after the webinar at 4pm");

  // Case 2: Non-option { answer } (> 200 chars, up to 2000) routes to answerWithCustomText
  const q2 = supervisor.store.upsertQuestion({
    dedupeKey: "custom:long-answer:2",
    kind: "infra",
    title: "Another ask",
    options: ["Yes", "No"]
  });
  const longText = "Custom detailed instructions: " + "a".repeat(350);
  const res2 = await route("POST", `/fleet/api/questions/${q2.id}/answer`, makeUrl(`/fleet/api/questions/${q2.id}/answer`), makeJsonBody({
    answer: longText
  }));
  assert.equal(res2.status, 200);
  assert.equal(supervisor.store.question(q2.id).status, "answered");

  // Case 3: { freeText } with already-done intent immediately closes
  const q3 = supervisor.store.upsertQuestion({
    dedupeKey: "custom:done:3",
    kind: "agent-ask",
    threadKey: "paseo:local.a1",
    title: "Should I refund invoice?",
    options: ["Refund", "Skip"]
  });
  const res3 = await route("POST", `/fleet/api/questions/${q3.id}`, makeUrl(`/fleet/api/questions/${q3.id}`), makeJsonBody({
    freeText: "Already refunded it myself, don't worry"
  }));
  assert.equal(res3.status, 200);
  assert.equal(res3.body.closed, true);
  assert.equal(supervisor.store.question(q3.id).status, "answered");
  assert.equal(delivered.length, 0, "already-done intent closes immediately without dispatching to agent");

  // Case 4: { reply } when canReply is false still succeeds via answerWithCustomText (no 409)
  const q4 = supervisor.store.upsertQuestion({
    dedupeKey: "custom:canreply-false:4",
    kind: "limit",
    threadKey: "paseo:local.a2",
    title: "Hit limit",
    options: ["Switch model", "Later"]
  });
  supervisor.lastThreads.set("paseo:local.a2", {
    key: "paseo:local.a2",
    kind: "paseo",
    id: "a2",
    title: "Worker A2",
    agentStatus: "idle",
    meta: { serverId: "local", workspaceId: "ws1", paseoCwd: "/tmp/ws1" }
  });
  const res4 = await route("POST", `/fleet/api/questions/${q4.id}`, makeUrl(`/fleet/api/questions/${q4.id}`), makeJsonBody({
    reply: "Switch to Sonnet and finish the migration"
  }));
  assert.equal(res4.status, 200);
  assert.equal(supervisor.store.question(q4.id).status, "answered");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].queue, true, "delivers with queueIfBusy: true");

  // Case 5: Empty or >2000 char payloads return 400 "Pick one of the question's options."
  const q5 = supervisor.store.upsertQuestion({
    dedupeKey: "custom:validation:5",
    kind: "infra",
    title: "Validate empty",
    options: ["Yes", "No"]
  });
  const emptyRes = await route("POST", `/fleet/api/questions/${q5.id}`, makeUrl(`/fleet/api/questions/${q5.id}`), makeJsonBody({ answer: "   " }));
  assert.equal(emptyRes.status, 400);
  assert.equal(emptyRes.body.error, "Pick one of the question's options.");
  const tooLongRes = await route("POST", `/fleet/api/questions/${q5.id}`, makeUrl(`/fleet/api/questions/${q5.id}`), makeJsonBody({ customAnswer: "x".repeat(2001) }));
  assert.equal(tooLongRes.status, 400);
  assert.equal(tooLongRes.body.error, "Pick one of the question's options.");
});

test("answerWithCustomText preserves MERGE_ANSWER_RE safety guard on ready & mergeAsk cards, and actCard reply delegates to it", async (t) => {
  const { supervisor } = makeSupervisor(t);

  const readyQ = supervisor.store.upsertQuestion({
    dedupeKey: "ready:acme/app#42",
    kind: "ready",
    prRef: "acme/app#42",
    askedHead: "aaa111",
    title: "PR #42 ready",
    options: ["Check PR", "skip"]
  });
  const refused = await supervisor.answerWithCustomText(readyQ.id, "merge");
  assert.equal(refused.ok, false);
  assert.equal(refused.closed, false);
  assert.equal(refused.delivery.outcome, "refused");
  assert.equal(supervisor.store.question(readyQ.id).status, "open", "ready card must remain open when user types merge");

  const mergeAskQ = supervisor.store.upsertQuestion({
    dedupeKey: "ask:paseo:local.m1:1",
    kind: "agent-ask",
    threadKey: "paseo:local.m1",
    prRef: "acme/app#43",
    mergeAsk: true,
    title: "Ready to merge #43?",
    options: ["Wait", "Skip"]
  });
  const refusedMergeAsk = await supervisor.answerWithCustomText(mergeAskQ.id, "merge now");
  assert.equal(refusedMergeAsk.ok, false);
  assert.equal(refusedMergeAsk.closed, false);
  assert.equal(supervisor.store.question(mergeAskQ.id).status, "open");

  // actCard op: "reply" delegates to answerWithCustomText (handles already-done even with no threadKey)
  const actRes = await supervisor.actCard(readyQ.id, { op: "reply", value: "already merged it manually" });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.closed, true);
  assert.equal(supervisor.store.question(readyQ.id).status, "answered");
});

test("store.js PR #20 zombie suppression: 30-day hold per (normalized prRef, askedHead), re-opens only on strictly newer headSha", (t) => {
  const now = makeClock();
  const store = new FleetStore({ dir: tempDir(t), now });
  assert.equal(normalizePrRefKey("  Acme/App#20 "), "acme/app#20");
  assert.equal(READY_PR_HEAD_HOLD_MS, 30 * 24 * 60 * 60 * 1000);

  const q1 = store.upsertQuestion({
    dedupeKey: "ready:Acme/App#20",
    kind: "ready",
    prRef: "Acme/App#20",
    askedHead: "deadbeef1",
    title: "PR #20 ready",
    options: ["Check PR", "skip"]
  });
  store.dismissQuestion(q1.id);

  // 10 days later, same PR (different case) and same headSha -> suppressed!
  now.advance(10 * 24 * 60 * 60 * 1000);
  const zombie1 = store.upsertQuestion({
    dedupeKey: "ready:acme/app#20",
    kind: "ready",
    prRef: "acme/app#20",
    askedHead: "deadbeef1",
    title: "PR #20 ready",
    options: ["Check PR", "skip"]
  });
  assert.equal(zombie1.suppressed, true);
  assert.equal(zombie1.id, q1.id);

  // 29 days total, stale re-synthesis with missing askedHead -> still suppressed!
  now.advance(19 * 24 * 60 * 60 * 1000);
  const zombieNoHead = store.upsertQuestion({
    dedupeKey: "ready:ACME/APP#20",
    kind: "ready",
    prRef: "ACME/APP#20",
    title: "PR #20 ready",
    options: ["Check PR", "skip"]
  });
  assert.equal(zombieNoHead.suppressed, true);

  // Review-closed ready card for same PR + same headSha -> also suppressed for 30 days!
  const qReview = store.upsertQuestion({
    dedupeKey: "ready:acme/app#21",
    kind: "ready",
    prRef: "acme/app#21",
    askedHead: "bead1111",
    title: "PR #21 ready",
    options: ["Check PR", "skip"]
  });
  store.closeByReview(qReview.id, { category: "stale", reason: "owner asked to close" });
  now.advance(7 * 24 * 60 * 60 * 1000);
  const zombieReview = store.upsertQuestion({
    dedupeKey: "ready:Acme/App#21",
    kind: "ready",
    prRef: "Acme/App#21",
    askedHead: "bead1111",
    title: "PR #21 ready",
    options: ["Check PR", "skip"]
  });
  assert.equal(zombieReview.suppressed, true);

  // Strictly newer headSha lands -> re-opens cleanly!
  const freshHead = store.upsertQuestion({
    dedupeKey: "ready:acme/app#20",
    kind: "ready",
    prRef: "acme/app#20",
    askedHead: "cafebabe2",
    title: "PR #20 ready (new commit)",
    options: ["Check PR", "skip"]
  });
  assert.equal(freshHead.suppressed, undefined);
  assert.equal(freshHead.status, "open");
  assert.notEqual(freshHead.id, q1.id);
  assert.equal(freshHead.askedHead, "cafebabe2");
});

test("supervisor ActiveWork ready_pr synthesis never resurrects missing/closed/merged/non-green PRs and records terminalPrs", async (t) => {
  const now = makeClock();
  const prs = new Map([
    ["acme/app#20", { ref: "acme/app#20", state: "CLOSED", closedAt: "2026-12-10T10:00:00.000Z", headOid: "sha20", title: "Closed PR 20", ci: { state: "SUCCESS" } }],
    ["acme/app#21", { ref: "acme/app#21", state: "OPEN", isDraft: false, headOid: "sha21", title: "Red PR 21", ci: { state: "FAILURE" } }],
    ["acme/app#22", { ref: "acme/app#22", state: "OPEN", isDraft: false, headOid: "sha22", title: "Green PR 22", ci: { state: "SUCCESS" }, mergeable: "MERGEABLE", mergeState: "CLEAN", defaultBranch: "main", baseRef: "main" }]
  ]);
  // Running threads referencing these PRs populate `prs` in the scan without
  // directly raising policy ready cards, isolating the ActiveWork ready_pr synthesis path.
  const threads = [
    { key: "paseo:local.t20", kind: "paseo", id: "t20", title: "PR 20 thread", agentStatus: "running", prRefs: ["acme/app#20"], lastActivityAt: new Date(now()).toISOString(), meta: { serverId: "local", historyKnown: true } },
    { key: "paseo:local.t21", kind: "paseo", id: "t21", title: "PR 21 thread", agentStatus: "running", prRefs: ["acme/app#21"], lastActivityAt: new Date(now()).toISOString(), meta: { serverId: "local", historyKnown: true } },
    { key: "paseo:local.t22", kind: "paseo", id: "t22", title: "PR 22 thread", agentStatus: "running", prRefs: ["acme/app#22"], lastActivityAt: new Date(now()).toISOString(), meta: { serverId: "local", historyKnown: true } }
  ];
  const activeWorkItems = [
    // Stale ActiveWork claims #20 is OPEN + SUCCESS, but livePr is CLOSED
    { followThroughState: "ready_pr", prRef: "acme/app#20", prState: "OPEN", prCiState: "SUCCESS", goal: "PR 20" },
    // Stale ActiveWork claims #21 is OPEN + SUCCESS, but livePr CI is FAILURE
    { followThroughState: "ready_pr", prRef: "acme/app#21", prState: "OPEN", prCiState: "SUCCESS", goal: "PR 21" },
    // Stale ActiveWork claims #99 is OPEN + SUCCESS, but livePr is completely missing
    { followThroughState: "ready_pr", prRef: "acme/app#99", prState: "OPEN", prCiState: "SUCCESS", goal: "Missing PR 99" },
    // Live OPEN + SUCCESS PR #22 should synthesize with askedHead: "sha22"
    { followThroughState: "ready_pr", prRef: "acme/app#22", prState: "OPEN", prCiState: "SUCCESS", goal: "Green PR 22" }
  ];
  for (const [number, patch] of [
    [23, { baseRef: "merged-parent-branch" }],
    [24, { reviewDecision: "CHANGES_REQUESTED" }],
    [25, { unresolvedThreads: 1 }],
    [26, { gates: [{ name: "required", state: "FAILURE" }] }],
    [27, { mergeState: "UNKNOWN" }],
    [28, { mergeState: null, mergeable: null }]
  ]) {
    const ref = "acme/app#" + number;
    prs.set(ref, { ...prs.get("acme/app#22"), ref, headOid: "sha" + number, ...patch });
    threads.push({ ...threads[2], key: "paseo:local.t" + number, id: "t" + number, prRefs: [ref] });
    activeWorkItems.push({ followThroughState: "orphan_pr", prRef: ref, goal: "Green CI but not ready" });
  }
  const { supervisor } = makeSupervisor(t, { now, threads, prs, activeWorkItems });

  await supervisor.tick("test");
  const openReady = supervisor.store.openQuestions().filter((q) => q.kind === "ready");
  assert.deepEqual(openReady.map((q) => q.prRef), ["acme/app#22"]);
  assert.equal(openReady[0].dedupeKey, "ready:acme/app#22");
  assert.equal(openReady[0].askedHead, "sha22");

  // Dead PR #20 was recorded in terminalPrs
  const terminal = supervisor.store.terminalPrs();
  assert.equal(terminal["acme/app#20"]?.state, "CLOSED");
});

test("paseo.js + contracts.js + policy.js + paseo-delivery.js: interactive multi-item Paseo question cards & dismiss routing", async (t) => {
  assert.equal(CARD_EXCLUSIONS.has("history-unavailable"), true);

  // 1. extractPaseoPendingCard matches AskUserQuestion / request_user_input_async and aggregates across ALL questionPerms
  const agent = {
    id: "explora-1",
    title: "Strictly Explora SEO",
    status: "idle",
    updatedAt: "2026-12-10T11:55:00.000Z",
    pendingPermissions: [
      {
        id: "perm-gsc",
        kind: "tool",
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              id: "gsc",
              header: "Google Search Console",
              question: "Which GSC verification method should we use?",
              options: ["DNS TXT record", "HTML file", "Meta tag", "GA4 link", "Overflow 5th"]
            },
            {
              id: "sitemap",
              header: "Sitemap",
              question: "Submit sitemap immediately?",
              options: ["Yes", "No"]
            }
          ]
        }
      },
      {
        id: "perm-godaddy",
        kind: "question",
        name: "request_user_input_async",
        input: {
          questions: [
            {
              id: "godaddy",
              header: "GoDaddy DNS",
              question: "Should I update the GoDaddy CNAME now?",
              options: ["Update now", "Wait for review"]
            }
          ]
        }
      }
    ]
  };
  const thread = paseoThread(agent, "local", [], true);
  assert.equal(thread.agentStatus, "waiting");
  assert.equal(thread.meta.blockedOnOwner, false, "question-only permissions keep blockedOnOwner false for cardIntent");
  assert.equal(thread.meta.pendingCard?.requestId, "perm-gsc");
  assert.equal(thread.meta.pendingCard?.count, 2);
  assert.equal(thread.meta.pendingCard?.items.length, 2);
  assert.equal(thread.meta.pendingCard?.queuedPermissionCount, 1);

  // 2. policy.js keeps up to 4 inline options on active item EVEN when items.length > 1, includes "Dismiss", preserves freeText
  const classified = classifyThread(thread);
  const decision = decideThread(classified, thread, { mode: "auto", now: Date.now() });
  const cardQ = decision.cardQuestion ?? decision.question;
  assert.equal(cardQ.kind, "agent-card");
  assert.deepEqual(cardQ.options, ["DNS TXT record", "HTML file", "Meta tag", "GA4 link", "Dismiss"]);
  assert.equal(cardQ.meta.freeText, "1");
  assert.equal(cardQ.meta.items[0].freeText, true);

  // 3. createPaseoSource prioritizes live pendingPermissions / asyncQuestions and sets known = true even when history is not fetched
  const readIds = [];
  const agentsList = [
    { id: "idle-new", status: "idle", updatedAt: "2026-12-10T11:59:00.000Z", requiresAttention: true },
    { id: "has-perm", status: "idle", updatedAt: "2026-12-09T10:00:00.000Z", pendingPermissions: agent.pendingPermissions },
    { id: "has-async", status: "idle", updatedAt: "2026-12-08T10:00:00.000Z", persistence: { metadata: { asyncQuestions: [{ id: "q1", question: "Proceed?", options: ["Yes", "No"], resolution: null }, { id: "q2", question: "Resolved", resolution: "done" }] } } }
  ];
  const source = createPaseoSource({
    factory: () => ({
      connect: async () => {},
      hosts: { list: async () => ({ self: { serverId: "local" }, hosts: [] }) },
      agents: {
        list: async () => ({ entries: agentsList.map((a) => ({ agent: a })), pageInfo: { hasMore: false } }),
        ref: (id) => ({
          timeline: {
            refetch: async () => {
              readIds.push(id);
              return { agent: agentsList.find((a) => a.id === id), entries: [] };
            }
          }
        })
      },
      close: async () => {}
    })
  });
  const rows = await source({ paseo: { enabled: true, historyPerScan: 1 } });
  assert.deepEqual(readIds, ["has-perm"], "agent with pendingPermissions is fetched first");
  const asyncRow = rows.find((r) => r.id === "has-async");
  assert.equal(asyncRow.excluded, null, "agent with live asyncQuestions is never excluded as history-unavailable");
  assert.equal(asyncRow.meta.pendingCard.count, 1, "count equals unresolved items.length");

  // 4. paseo-delivery.js submits { behavior: "deny", message: "Dismissed by owner" } when dismissing a question permission
  const responses = [];
  const liveAgent = {
    id: "explora-1",
    status: "idle",
    cwd: "/tmp/explora",
    workspaceId: "ws-explora",
    pendingPermissions: [
      { id: "perm-gsc", kind: "question", input: { questions: [{ header: "GSC", question: "Pick method?" }] } }
    ]
  };
  const delivery = await deliverPaseo({
    config: { paseo: { enabled: true } },
    store: { dir: tempDir(t) },
    base: { playbook: "owner-answer" },
    thread: {
      key: "paseo:local.explora-1",
      kind: "paseo",
      id: "explora-1",
      meta: { serverId: "local", workspaceId: "ws-explora", paseoCwd: "/tmp/explora" }
    },
    text: "dismiss",
    ownerChoice: "Dismiss",
    expectedPermissionId: "perm-gsc",
    factory: () => ({
      connect: async () => {},
      hosts: { list: async () => ({ self: { serverId: "local" }, hosts: [] }) },
      agents: {
        ref: () => ({
          refresh: async () => {},
          current: () => liveAgent
        })
      },
      respondToPermission: async (agentId, requestId, response) => {
        responses.push({ agentId, requestId, response });
      },
      close: async () => {}
    })
  });
  assert.equal(delivery.status, "sent");
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0], {
    agentId: "explora-1",
    requestId: "perm-gsc",
    response: { behavior: "deny", message: "Dismissed by owner" }
  });
});

test("transfer dedup preserves live Paseo question cards, and handoff watch reports question cards & threads replies onto origin message", async (t) => {
  const now = makeClock();
  const appendedMessages = [];
  const delivered = [];
  const fakeSessionStore = {
    getSession: () => ({ messages: [] }),
    appendMessage: (_sid, msg) => {
      appendedMessages.push(msg);
      return { messages: [{ id: msg.id ?? "m_1", ...msg }] };
    }
  };
  const fakeCodingStore = {
    listChats: () => [
      {
        chatId: "chat_explora",
        executionState: "direct_owned",
        title: "Strictly Explora",
        executionBinding: { transferredFrom: "paseo", transferredExternalRef: "local.explora-1", provider: "claude" },
        metadata: { paseoAgentId: "explora-1", paseoServerId: "local" }
      },
      {
        chatId: "chat_quiet",
        executionState: "direct_owned",
        title: "Quiet Transferred",
        executionBinding: { transferredFrom: "paseo", transferredExternalRef: "local.quiet-2", provider: "claude" },
        metadata: { paseoAgentId: "quiet-2", paseoServerId: "local" }
      }
    ],
    readEvents: () => ({ events: [] })
  };

  const livePaseoThread = paseoThread({
    id: "explora-1",
    title: "Strictly Explora SEO",
    status: "running",
    activeTurn: { id: "turn-1" },
    updatedAt: new Date(now()).toISOString(),
    pendingPermissions: [{
      id: "perm-gsc",
      kind: "question",
      input: {
        questions: [{
          id: "gsc",
          header: "Google Search Console",
          question: "Which GSC verification method should we use?",
          options: ["DNS TXT record", "Meta tag"]
        }]
      }
    }]
  }, "local", [], true);

  const quietTransferredPaseoThread = paseoThread({
    id: "quiet-2",
    title: "Quiet Transferred",
    status: "idle",
    updatedAt: new Date(now()).toISOString()
  }, "local", [], true);

  const { supervisor } = makeSupervisor(t, {
    now,
    threads: [livePaseoThread, quietTransferredPaseoThread],
    delivered,
    runtime: {
      codingStore: fakeCodingStore,
      agentHost: { store: fakeSessionStore }
    }
  });

  // 1. Tick suppresses quiet transferred Paseo thread (count === 1) while preserving the transferred Paseo thread with live pendingCard!
  now.advance(49 * 60 * 60_000); // the same unresolved question is still returned by Paseo
  await supervisor.tick("test-transfer-preserve");
  assert.equal(supervisor.lastSuppressedPaseoCount, 1, "quiet transferred Paseo thread is suppressed, live card thread is preserved");
  assert.ok(supervisor.lastThreads.has("paseo:local.explora-1"));
  assert.equal(supervisor.lastThreads.has("paseo:local.quiet-2"), false);
  const cardQ = supervisor.store.openQuestions().find((q) => q.kind === "agent-card" && q.threadKey === "paseo:local.explora-1");
  assert.ok(cardQ, "live Paseo question card must surface in Needs You");

  // Dismissing Paseo agent-card best-effort routes "dismiss" to deliverToAsker
  const dismissRes = await supervisor.answerQuestion(cardQ.id, "Dismiss");
  assert.equal(dismissRes.question.status, "dismissed");
  assert.equal(delivered.some((d) => d.ownerChoice === "dismiss" && d.thread?.key === "paseo:local.explora-1"), true);

  // 2. HandoffWatchStore persists originMessageId/threadRootId/originTextSnippet and evaluateHandoffWatch reports question cards before running/stall
  const watch = supervisor.handoffWatches.register({
    threadKey: "coding:chat_explora",
    projectName: "Strictly Explora",
    ownerGoal: "Finish Google Search Console and GoDaddy setup",
    originMessageId: "msg_owner_123",
    threadRootId: "msg_root_100",
    originTextSnippet: "Finish GSC + GoDaddy setup",
    now: now()
  });
  assert.equal(watch.originMessageId, "msg_owner_123");
  assert.equal(watch.threadRootId, "msg_root_100");
  assert.equal(watch.originTextSnippet, "Finish GSC + GoDaddy setup");

  // Direct evaluateHandoffWatch check: even with agentStatus === "running" and no new reply, reports question card once and then waits (never stalls!)
  const runningCardDecision = evaluateHandoffWatch({
    watch,
    thread: { ...livePaseoThread, agentStatus: "running" },
    now: now()
  });
  assert.equal(runningCardDecision.action, "report_question_card");
  assert.match(runningCardDecision.message, /Which GSC verification method/);
  assert.match(runningCardDecision.message, /DNS TXT record/);

  // Once cardSig is recorded, even past STALL_REPORT_MS, evaluateHandoffWatch returns "wait" (never stall_nudge!)
  const waitDecision = evaluateHandoffWatch({
    watch: { ...watch, lastReportedCardSig: runningCardDecision.cardSig },
    thread: { ...livePaseoThread, agentStatus: "waiting" },
    now: now() + STALL_REPORT_MS + 60_000
  });
  assert.equal(waitDecision.action, "wait");

  // 3. reconcileHandoffWatches resolves coding:chat_explora -> preserved Paseo sibling with live pendingCard, posts threaded update, and keeps watch active!
  const fetchPayloads = [];
  const origPost = supervisor.postSupervisorChatUpdate.bind(supervisor);
  supervisor.postSupervisorChatUpdate = async (content, opts) => {
    fetchPayloads.push({ content, opts });
    return await origPost(content, opts);
  };
  const outcomes = await supervisor.reconcileHandoffWatches(supervisor.lastThreads);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].action, "report_question_card");
  assert.equal(fetchPayloads.length, 1);
  assert.equal(fetchPayloads[0].opts.replyToMessageId, "msg_owner_123");
  assert.equal(fetchPayloads[0].opts.threadRootId, "msg_root_100");
  assert.equal(fetchPayloads[0].opts.replyToText, "Finish GSC + GoDaddy setup");

  // Watch stays active with lastReportedCardSig set!
  const updatedWatch = supervisor.handoffWatches.get(watch.id);
  assert.equal(updatedWatch.status, "awaiting_reply");
  assert.equal(updatedWatch.lastReportedCardSig, outcomes[0].cardSig);
  assert.ok(updatedWatch.lastCardReportedAt);

  // Re-reconciling same card is a no-op (deduped by lastReportedCardSig)
  const secondOutcomes = await supervisor.reconcileHandoffWatches(supervisor.lastThreads);
  assert.equal(secondOutcomes.length, 0);
});

test("postSupervisorChatUpdate includes replyToMessageId, threadRootId, and replyToText in shared payload", async (t) => {
  const remotePayloads = [];
  const dir = tempDir(t);
  // Write a paired-node config so we can inspect the exact sharedMsgPayload sent over the wire
  fs.writeFileSync(path.join(dir, "node.json"), JSON.stringify({
    remote: "http://hub.example.test",
    ownerProxyToken: "tok_test"
  }));
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: { mode: "auto", ownerName: "Spencer" },
    deps: {
      judgeProactiveUpdate: async ({ candidateText }) => ({ send: true, text: candidateText, agentReviewed: true, modelCalled: false }),
      supervisorChatFetch: async (_url, init) => {
        remotePayloads.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ ok: true }) };
      }
    }
  });

  const res = await supervisor.postSupervisorChatUpdate("Worker finished the task.", {
    dedupeKey: "thread-test:1",
    replyToMessageId: "msg_orig_9",
    threadRootId: "msg_root_1",
    replyToText: "Please check GSC setup",
    metadata: { kind: "handoff-watch-result" }
  });
  assert.equal(res.posted, true);
  assert.equal(remotePayloads.length, 1);
  const msg = remotePayloads[0].messages[0];
  assert.equal(msg.replyToMessageId, "msg_orig_9");
  assert.equal(msg.threadRootId, "msg_root_1");
  assert.equal(msg.replyToText, "Please check GSC setup");
});
