import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry, readOrCreateIdentity } from "../src/node-registry.js";
import { writeNodeConfig } from "../src/cli-client.js";
import { isMainDataRoute } from "../src/main-data-router.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";
import { classifyThread } from "../src/fleet/classify.js";
import { buildSupervisorCard, isQuestionLiveForDeck } from "../src/fleet/cards.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { FleetSupervisor, settledAsk } from "../src/fleet/supervisor.js";

const NOW = Date.parse("2026-12-08T22:00:00.000Z");
const MIN = 60_000;
const ago = (ms) => new Date(NOW - ms).toISOString();

function tempDir(t, prefix = "openagi-pr579-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePr(overrides = {}) {
  return {
    ref: "buildbetter-app/buildbetter#11295",
    number: 11295,
    repo: "buildbetter-app/buildbetter",
    state: "OPEN",
    isDraft: false,
    title: "Fix OAuth production migration",
    headRef: "fix/oauth-migration",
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
    key: "coding:chat-11295",
    kind: "coding",
    id: "chat-11295",
    title: "Fix OAuth production migration",
    workspace: "buildbetter",
    repo: "buildbetter-app/buildbetter",
    branch: "fix/oauth-migration",
    cwd: "/work/buildbetter",
    agentStatus: "idle",
    live: true,
    archived: false,
    excluded: null,
    prRefs: ["buildbetter-app/buildbetter#11295"],
    lastActivityAt: ago(15 * MIN),
    lastAgentAt: ago(15 * MIN),
    lastAgentText: "PR #11295 is ready. Should I merge it?",
    lastAgentFull: "PR #11295 fixes the OAuth production migration. Ready to merge?",
    lastUserAt: ago(45 * MIN),
    lastUserText: "Please fix and ship PR #11295",
    meta: { chatId: "chat-11295", provider: "codex" },
    ...overrides
  };
}

function makeSupervisor(t, { mode = "auto", delivery = "cli", runtime = null, deps = {}, config = {} } = {}) {
  const dir = tempDir(t, "openagi-pr579-sup-");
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

// ============================================================================
// 1. 64<->13 Paired-Node Flip-Flop Prevention
// ============================================================================

test("1a. isMainDataRoute always routes every /fleet/api/* path to main while rejecting traversal; mobile allowlist covers new client routes and keeps admin-merge owner-only", () => {
  for (const [method, route] of [
    ["POST", "/fleet/api/cards/fq_123/admin-merge"],
    ["GET", "/fleet/api/cards/fq_123/merge-options"],
    ["POST", "/fleet/api/cards/fq_123/merge"],
    ["POST", "/fleet/api/questions/fq_123/answer"],
    ["GET", "/fleet/api/threads/paseo%3As1.a1/settings"],
    ["POST", "/fleet/api/threads/paseo%3As1.a1/settings"],
    ["GET", "/fleet/api/precedents"],
    ["GET", "/fleet/api/precedents/habits"],
    ["POST", "/fleet/api/precedents/mine"],
    ["POST", "/fleet/api/handoff-files"],
    ["GET", "/fleet/api/future-unlisted-route"]
  ]) {
    assert.equal(isMainDataRoute(method, route), true, `${method} ${route} must always proxy to main`);
  }

  for (const [method, route] of [
    ["GET", "/fleet/api/../control/restart"],
    ["POST", "/fleet/api//state"],
    ["GET", "/fleet/api/cards/../../etc/passwd"]
  ]) {
    assert.equal(isMainDataRoute(method, route), false, `${method} ${route} traversal must be refused`);
  }

  for (const [method, route] of [
    ["POST", "/fleet/api/questions/fq_123/answer"],
    ["GET", "/fleet/api/threads/paseo%3As1.a1/settings"],
    ["POST", "/fleet/api/threads/paseo%3As1.a1/settings"],
    ["POST", "/fleet/api/threads/paseo%3As1.a1/failover"],
    ["GET", "/fleet/api/precedents/habits"],
    ["POST", "/fleet/api/precedents/mine"],
    ["POST", "/fleet/api/handoff-files"],
    ["GET", "/fleet/api/goals"],
    ["GET", "/fleet/api/prs/audit"],
    ["GET", "/fleet/api/sessions/lifecycle"],
    ["POST", "/fleet/api/sessions/tag"],
    ["POST", "/fleet/api/active-work/tw_1/verify"]
  ]) {
    assert.equal(isMobileRouteAllowed(method, route), true, `${method} ${route} should be allowed for mobile`);
  }

  // Security invariant: admin-merge stays owner-only (never paired-phone).
  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/cards/fq_123/admin-merge"), false);
});

async function bootNode(t, { ownerToken, fleetSupervisor }) {
  const dataDir = tempDir(t, "openagi-pr579-node-");
  const runtime = createDurableRuntime({
    dataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false,
    modelProvider: {
      isConfigured: () => true,
      generate: async () => ({ text: "ok", provider: "test", model: "test", toolCalls: [] })
    }
  });
  runtime.fleetSupervisor = fleetSupervisor;
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  const app = createHostedInterface(runtime, {
    dataDir,
    nodeRegistry,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: ownerToken,
    nodeControlEnabled: false,
    fleetSupervisor
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
  });
  return { dataDir, runtime, nodeRegistry, app, url };
}

test("1b. paired desktop worker proxies admin-merge, thread settings, question answer, precedents/mine, and handoff-files to main and NEVER falls through to stale worker fleet state", async (t) => {
  const OWNER = "owner-secret-token";
  const PHONE = { id: `mobile:${randomUUID()}`, token: "p".repeat(43) };
  const WORKER_TOKEN = "w".repeat(43);
  const PROXY_TOKEN = "x".repeat(43);

  const mainSup = makeSupervisor(t).supervisor;
  const workerSup = makeSupervisor(t).supervisor;

  // Main has 2 cards; worker has 10 stale zombie cards (reproduces 13 <-> 64 flip-flop).
  const mainCard = mainSup.store.upsertQuestion({
    dedupeKey: "ready:acme/app#42:head1",
    kind: "ready",
    threadKey: "paseo:srv_main.a1",
    prRef: "acme/app#42",
    title: "acme #42 ready. Merge?",
    body: "CI green on main.",
    options: ["approved", "later"]
  });
  mainSup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv_main.a2:1",
    kind: "agent-ask",
    threadKey: "paseo:srv_main.a2",
    title: "Main decision #2",
    body: "Pick A or B?",
    options: ["A", "B"]
  });
  for (let i = 1; i <= 10; i += 1) {
    workerSup.store.upsertQuestion({
      dedupeKey: `ask:paseo:srv_zombie.z${i}:1`,
      kind: "agent-ask",
      threadKey: `paseo:srv_zombie.z${i}`,
      title: `Zombie local card #${i}`,
      body: "Stale local worker state",
      options: ["ok", "later"]
    });
  }

  // Stub methods so main handles all proxied routes cleanly without external I/O.
  mainSup.previewAdminMerge = async (cardId) => ({
    ok: false,
    status: "halted",
    reason: "review_required",
    detail: `Main evaluated admin-merge for ${cardId}`
  });
  mainSup.paseoSessionSettings = async (key) => ({ ok: true, settings: { threadKey: key, source: "main" } });
  mainSup.minePrecedentHistory = () => ({ habits: [{ id: "h1", source: "main" }] });
  mainSup.putHandoffFileChunk = async ({ sha256 }) => ({ id: sha256, complete: true, source: "main" });

  workerSup.previewAdminMerge = async () => { throw new Error("worker local previewAdminMerge must NEVER be called"); };
  workerSup.paseoSessionSettings = async () => { throw new Error("worker local paseoSessionSettings must NEVER be called"); };
  workerSup.minePrecedentHistory = () => { throw new Error("worker local minePrecedentHistory must NEVER be called"); };

  const main = await bootNode(t, { ownerToken: OWNER, fleetSupervisor: mainSup });
  const worker = await bootNode(t, { ownerToken: OWNER, fleetSupervisor: workerSup });

  const workerIdentity = readOrCreateIdentity(worker.dataDir);
  main.nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile", name: "Owner iPhone" });
  main.nodeRegistry.enroll(workerIdentity.nodeId, WORKER_TOKEN, {
    platform: "openagi",
    name: "Spencer Mac",
    ownerProxyToken: PROXY_TOKEN
  });
  writeNodeConfig({
    remote: main.url,
    token: null,
    nodeToken: WORKER_TOKEN,
    nodeEnrollmentConfirmed: true,
    ownerProxyToken: PROXY_TOKEN
  }, worker.dataDir);

  const ownerHeaders = { authorization: `Bearer ${OWNER}`, "content-type": "application/json", "x-openagi-client": "openagi-mac" };

  // 1. POST /fleet/api/cards/:id/admin-merge proxies to main and returns main's 2-card state (not worker's 10!).
  const adminRes = await fetch(`${worker.url}/fleet/api/cards/${mainCard.id}/admin-merge`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ preview: true })
  });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.headers.get("x-openagi-data-source"), "main");
  const adminBody = await adminRes.json();
  assert.match(adminBody.result.detail, /Main evaluated admin-merge/);
  assert.equal(adminBody.state.questions.filter((q) => q.status === "open").length, 2, "must return main's 2 questions, not worker's 10 zombie cards");

  // 2. GET /fleet/api/threads/:key/settings proxies to main.
  const settingsRes = await fetch(`${worker.url}/fleet/api/threads/paseo%3Asrv_main.a1/settings`, {
    headers: ownerHeaders
  });
  assert.equal(settingsRes.status, 200);
  assert.equal(settingsRes.headers.get("x-openagi-data-source"), "main");
  assert.equal((await settingsRes.json()).settings.source, "main");

  // 3. POST /fleet/api/precedents/mine proxies to main and returns main's state.
  const mineRes = await fetch(`${worker.url}/fleet/api/precedents/mine`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({})
  });
  assert.equal(mineRes.status, 200);
  assert.equal(mineRes.headers.get("x-openagi-data-source"), "main");
  const mineBody = await mineRes.json();
  assert.equal(mineBody.state.questions.filter((q) => q.status === "open").length, 2);

  // 4. POST /fleet/api/handoff-files proxies to main.
  const handoffRes = await fetch(`${worker.url}/fleet/api/handoff-files`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ sha256: "a".repeat(64), name: "note.txt", mimeType: "text/plain", size: 2, offset: 0, data: "aGk=" })
  });
  assert.equal(handoffRes.status, 200);
  assert.equal(handoffRes.headers.get("x-openagi-data-source"), "main");
  assert.equal((await handoffRes.json()).file.source, "main");

  // 5. POST /fleet/api/questions/:id/answer proxies to main.
  const ansRes = await fetch(`${worker.url}/fleet/api/questions/${mainCard.id}/answer`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ dismiss: true })
  });
  assert.equal(ansRes.status, 200);
  assert.equal(ansRes.headers.get("x-openagi-data-source"), "main");
  const ansBody = await ansRes.json();
  assert.equal(ansBody.state.questions.filter((q) => q.status === "open").length, 1);

  // 6. Paired phone CANNOT invoke admin-merge even via the worker proxy (never falls through to local).
  const phoneAdminRes = await fetch(`${worker.url}/fleet/api/cards/${mainCard.id}/admin-merge`, {
    method: "POST",
    headers: { authorization: `Bearer ${PHONE.token}`, "x-openagi-node-id": PHONE.id, "content-type": "application/json" },
    body: JSON.stringify({ preview: true })
  });
  assert.equal(phoneAdminRes.status, 502, "main refuses phone token on admin-merge; worker never falls back locally");
});

// ============================================================================
// 2. Actionable session-error Recovery + Settlement
// ============================================================================

test("2a. settledAsk settles session-error on MERGED/CLOSED PRs and on newer healthy replies", () => {
  const errQ = {
    id: "fq_err_10868",
    kind: "session-error",
    threadKey: "coding:chat-10868",
    prRef: "buildbetter-app/buildbetter#10868",
    title: "PR #10868: session hit an error",
    body: "Tool execution timed out.",
    createdAt: ago(10 * MIN),
    agentAskedAt: ago(10 * MIN)
  };

  // Settled on MERGED PR (even if mergedAt was slightly earlier than the error)
  assert.equal(
    settledAsk(errQ, { pr: makePr({ ref: "buildbetter-app/buildbetter#10868", number: 10868, state: "MERGED", mergedAt: ago(20 * MIN) }), now: NOW }),
    "#10868 merged"
  );
  // Settled on CLOSED PR
  assert.equal(
    settledAsk(errQ, { pr: makePr({ ref: "buildbetter-app/buildbetter#10868", number: 10868, state: "CLOSED", closedAt: ago(5 * MIN) }), now: NOW }),
    "#10868 closed"
  );
  // Settled when thread has a newer healthy reply
  assert.equal(
    settledAsk(errQ, {
      thread: makeThread({
        key: "coding:chat-10868",
        agentStatus: "idle",
        error: null,
        lastAgentAt: ago(2 * MIN),
        lastAgentText: "Recovered and finished the task.",
        meta: { attentionReason: "finished" }
      }),
      now: NOW
    }),
    "session recovered: newer healthy reply"
  );
  // Stays open when thread is still in error
  assert.equal(
    settledAsk(errQ, {
      thread: makeThread({
        key: "coding:chat-10868",
        agentStatus: "error",
        error: { text: "Tool execution timed out." },
        lastAgentAt: ago(2 * MIN),
        meta: { attentionReason: "error" }
      }),
      now: NOW
    }),
    null
  );
  // isQuestionLiveForDeck also hides session-error cards whose PR is already merged
  assert.equal(
    isQuestionLiveForDeck({ ...errQ, status: "open" }, { pr: { state: "MERGED" } }, {}),
    false
  );
});

test("2b. session-error card exposes actionable Retry session primary button, replaces 'retry in Paseo' copy, and actually delivers retry to the session", async (t) => {
  const chat = {
    chatId: "chat-err-1",
    title: "Billing sync",
    executionState: "direct_owned",
    status: "idle",
    archivedAt: null,
    updatedAt: ago(5 * MIN),
    executionBinding: { provider: "codex", cwd: "/work/buildbetter" }
  };
  const codingStore = {
    getChat: (id) => (id === "chat-err-1" ? chat : null),
    listAllChats: () => [chat]
  };
  const { supervisor, delivered } = makeSupervisor(t, { runtime: { codingStore } });

  // Simulate a legacy persisted session-error question that still had "Got it" and "retry in Paseo".
  const legacyErr = supervisor.store.upsertQuestion({
    dedupeKey: "session-error:coding:chat-err-1:2026-12-08T21:50:00Z",
    kind: "session-error",
    threadKey: "coding:chat-err-1",
    title: "Billing sync: session hit an error",
    body: "API Error 400: invalid tool call",
    options: ["Got it"],
    reviewBrief: {
      context: "Billing sync",
      whatChanged: "API Error 400: invalid tool call",
      decision: "Session stopped on an error and needs review or retry.",
      recommendation: "Inspect the error details or retry in Paseo.",
      suggestedReplies: ["Got it"],
      deterministic: true
    }
  });

  const card = buildSupervisorCard(legacyErr, { now: NOW });
  assert.equal(card.primaryAction?.op, "answer");
  assert.equal(card.primaryAction?.label, "Switch model");
  assert.equal(card.primaryAction?.value, "Switch model");
  assert.equal(card.secondaryAction?.op, "answer");
  assert.equal(card.secondaryAction?.label, "Try another provider");
  assert.ok(card.extraActions.some((a) => a.op === "answer" && a.label === "Retry"));
  assert.ok(card.extraActions.some((a) => a.op === "open_chat"));
  assert.ok(card.extraActions.some((a) => a.op === "dismiss"));
  assert.doesNotMatch(card.recommendation ?? "", /in Paseo/i);
  assert.match(card.recommendation ?? "", /Retry the session or inspect the error details in chat\./);
  assert.doesNotMatch(card.decisionContext?.recommendation ?? "", /in Paseo/i);

  // Clicking "Retry" (or legacy "Retry session") delivers the retry prompt to coding:chat-err-1!
  const outcome = await supervisor.answerQuestion(legacyErr.id, "Retry");
  assert.equal(outcome.delivery?.status, "sent");
  assert.equal(outcome.delivery?.route, "coding-send");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].thread.key, "coding:chat-err-1");
  assert.match(delivered[0].message, /Retry the previous step and continue toward the goal\./);
  assert.equal(supervisor.store.question(legacyErr.id).status, "answered");

  // Also test POST /fleet/api/questions/:id/answer with "Retry session" on a fresh session-error
  const freshErr = supervisor.store.upsertQuestion({
    dedupeKey: "session-error:coding:chat-err-1:2026-12-08T21:55:00Z",
    kind: "session-error",
    threadKey: "coding:chat-err-1",
    title: "Billing sync: session hit an error",
    body: "ENOSPC: no space left on device",
    options: ["Got it"]
  });
  const route = createFleetRoute({ supervisor });
  const res = await route(
    "POST",
    `/fleet/api/questions/${freshErr.id}/answer`,
    new URL(`http://localhost/fleet/api/questions/${freshErr.id}/answer`),
    async () => ({ answer: "Retry session" })
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.delivery?.status, "sent");
  assert.equal(delivered.length, 2);
});

// ============================================================================
// 3. Autonomous Red-CI / Rebase / Unverified-Checks Recovery
// ============================================================================

test("3a. classifyThread routes PR merge asks with red CI / conflicts / behind / unverified checks to pr-not-ready even when PR mentions production/OAuth/migration", () => {
  const thread = makeThread({
    lastAgentText: "PR #11295 fixes the OAuth production migration. Ready to merge?",
    lastAgentFull: "PR #11295 fixes the OAuth production migration. Ready to merge?"
  });

  for (const [label, prOver] of [
    ["CI failing", { ci: { state: "FAILURE", failing: ["test-api"], pending: [] } }],
    ["merge conflicts", { mergeState: "DIRTY", mergeable: "CONFLICTING" }],
    ["behind base", { mergeState: "BEHIND", mergeable: "MERGEABLE" }],
    ["unverified checks (no CI on head)", { ci: { state: null, failing: [], pending: [] } }],
    ["missing required gate", { gates: [{ name: "bb-verify", label: "BuildBot3", state: null }] }]
  ]) {
    const classified = classifyThread(thread, { pr: makePr(prOver), now: NOW });
    assert.equal(classified.state, "pr-not-ready", `${label} should classify as pr-not-ready`);
  }

  // Genuine non-PR owner asks still stay needs-human even when PR CI is red.
  const redPr = makePr({ ci: { state: "FAILURE", failing: ["test-api"], pending: [] } });
  const prodAsk = makeThread({ lastAgentText: "Want me to deploy this to production now?" });
  assert.equal(classifyThread(prodAsk, { pr: redPr, now: NOW }).state, "needs-human");
});

test("3b. in Auto mode, Supervisor autonomously nudges idle routable agent to fix red CI on an existing mergeAsk card and settles it; respects bounded retries and shared held: blockers", async (t) => {
  const codingChat = {
    chatId: "chat-11295",
    title: "Fix OAuth production migration",
    workspace: "buildbetter",
    repo: "buildbetter-app/buildbetter",
    branch: "fix/oauth-migration",
    executionState: "direct_owned",
    status: "idle",
    archivedAt: null,
    prRefs: ["buildbetter-app/buildbetter#11295"],
    updatedAt: ago(25 * MIN),
    executionBinding: { provider: "codex", cwd: "/work/buildbetter", hostNodeId: "local" }
  };
  const codingEvents = [
    { at: ago(60 * MIN), kind: "user_message", text: "Please fix and ship PR #11295" },
    { at: ago(25 * MIN), kind: "assistant_message", text: "PR #11295 fixes the OAuth production migration. Ready to merge?" }
  ];
  const codingStore = {
    getChat: (id) => (id === "chat-11295" ? codingChat : null),
    listAllChats: () => [codingChat],
    readEvents: () => ({ events: codingEvents })
  };
  const thread = makeThread({
    key: "coding:chat-11295",
    lastAgentAt: ago(25 * MIN),
    lastActivityAt: ago(25 * MIN),
    lastUserAt: ago(60 * MIN)
  });
  const redPr = makePr({ ci: { state: "FAILURE", failing: ["lint", "unit"], pending: [] }, mergeState: "BLOCKED" });
  const { supervisor, delivered } = makeSupervisor(t, {
    mode: "auto",
    runtime: { codingStore },
    deps: {
      fetchPrStates: async () => new Map([[redPr.ref, redPr]])
    }
  });

  // Seed an open premature merge agent-ask card (exactly like buildbetter #11295 / fq_7ed8a8574377499a)
  const q1 = supervisor.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-11295:1",
    kind: "agent-ask",
    mergeAsk: true,
    threadKey: thread.key,
    prRef: redPr.ref,
    title: "buildbetter #11295: ready to merge?",
    body: "PR #11295 fixes the OAuth production migration. Ready to merge?",
    options: ["Merge PR", "Later"],
    agentAskedAt: ago(25 * MIN)
  });

  await supervisor.tick({ reason: "test-auto-ci-nudge" });

  assert.equal(delivered.length, 1, "Supervisor must autonomously nudge the agent to fix red CI");
  assert.equal(delivered[0].thread.key, thread.key);
  assert.equal(delivered[0].route, "coding-send");
  assert.equal(delivered[0].playbook, "merge-ready");
  assert.equal(supervisor.store.question(q1.id).status, "resolved", "premature merge card must settle until CI is green");
  assert.equal(supervisor.getState().cards.filter((c) => c.needsYou !== false && c.prRef === redPr.ref).length, 0);

  // Case 2: Bounded retries exhausted -> do NOT nudge again, keep card in #needs-you!
  const { supervisor: supExhausted, delivered: delExhausted } = makeSupervisor(t, {
    mode: "auto",
    runtime: { codingStore },
    deps: {
      fetchPrStates: async () => new Map([[redPr.ref, redPr]])
    }
  });
  supExhausted.store.state.ledger[thread.key] = {
    nudges: [{ at: ago(4 * 60 * MIN), status: "sent", playbook: "merge-ready" }],
    lastNudgeAt: ago(4 * 60 * MIN),
    attemptsWithoutProgress: DEFAULTS.maxNudgesWithoutProgress
  };
  const qExhausted = supExhausted.store.upsertQuestion({
    dedupeKey: "ask:coding:chat-11295:exhausted",
    kind: "agent-ask",
    mergeAsk: true,
    threadKey: thread.key,
    prRef: redPr.ref,
    title: "buildbetter #11295: CI still failing",
    body: "Ready to merge?",
    options: ["Merge PR", "Later"],
    agentAskedAt: ago(25 * MIN)
  });
  await supExhausted.tick({ reason: "test-retries-exhausted" });
  assert.equal(delExhausted.length, 0, "must not auto-nudge once retries are exhausted");
  assert.equal(supExhausted.store.question(qExhausted.id).status, "open", "exhausted card stays open in #needs-you");

  // Case 3: Shared held: main-red blocker -> never auto-nudge, stays open in #needs-you!
  const mainRedPr = makePr({ ci: { state: "FAILURE", failing: ["main-health"], pending: [] }, mergeState: "BLOCKED" });
  const { supervisor: supHeld, delivered: delHeld } = makeSupervisor(t, {
    mode: "auto",
    runtime: { codingStore },
    deps: {
      fetchPrStates: async () => new Map([[mainRedPr.ref, mainRedPr]])
    }
  });
  await supHeld.tick({ reason: "test-shared-main-red" });
  assert.equal(delHeld.length, 0, "must not auto-nudge on shared main-health failure");
  const heldOpen = supHeld.store.openQuestions().find((q) => String(q.dedupeKey ?? "").startsWith("held:"));
  assert.ok(heldOpen, "shared main-red blocker stays in #needs-you as held:");
});

// ============================================================================
// 4. Mac Sticky Error Banner Cleared on Card / Thread Switch
// ============================================================================

test("4. SupervisorThreadInspectorView clears replyFeedback, inlineAnswerDraft, and pendingAdminMerge on selection, question id, and thread key change", () => {
  const swift = fs.readFileSync(
    path.resolve(import.meta.dirname, "../mac/Sources/OpenAGI/Workspace/SupervisorThreadInspectorView.swift"),
    "utf8"
  );
  for (const trigger of [
    /\.onChange\(of:\s*selection\)\s*\{[\s\S]*?replyFeedback\s*=\s*nil[\s\S]*?inlineAnswerDraft\s*=\s*nil[\s\S]*?pendingAdminMerge\s*=\s*nil[\s\S]*?\}/,
    /\.onChange\(of:\s*resolvedQuestion\?\.id\)\s*\{[\s\S]*?replyFeedback\s*=\s*nil[\s\S]*?inlineAnswerDraft\s*=\s*nil[\s\S]*?pendingAdminMerge\s*=\s*nil[\s\S]*?\}/,
    /\.onChange\(of:\s*directThreadKey\)\s*\{[\s\S]*?replyFeedback\s*=\s*nil[\s\S]*?inlineAnswerDraft\s*=\s*nil[\s\S]*?pendingAdminMerge\s*=\s*nil[\s\S]*?\}/
  ]) {
    assert.match(swift, trigger);
  }
});
