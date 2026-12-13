import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";
import { buildCanonicalPortfolio, remediationStatusForBlocker } from "../src/fleet/portfolio.js";
import { clearProxyHealthCache } from "../src/fleet/proxy-health.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { CodingStore } from "../src/coding/store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-10T16:00:00.000Z");

function tmpDir(t, prefix = "openagi-v145-unblock-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("1. Generic session-error (error.kind='other' or null) auto-retries with SESSION_ERROR_RETRY_PROMPT, respects cooldown, fails over on 2nd provider error, and escalates once exhausted", async (t) => {
  clearProxyHealthCache();
  const dir = tmpDir(t, "openagi-generic-err-");
  const delivered = [];
  let switchCalls = 0;

  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false }, decisions: { enabled: false } },
    deps: {
      now: () => NOW,
      executor: {
        deliver: async (args) => {
          delivered.push(args);
          return { status: "sent", route: args.route, detail: "ok" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  t.after(() => sup.stop?.());
  sup.switchPaseoProvider = async (key, opts) => {
    switchCalls += 1;
    return {
      ok: true,
      reused: false,
      oldKey: key,
      newKey: "paseo:srv_local.ag_retry_cont",
      provider: "codex/gpt-6.2-sol",
      fromProvider: "claude",
      fromModel: "claude-sonnet-5-5",
      toProvider: "codex",
      toModel: "gpt-6.2-sol",
      detail: `Switched on 2nd failure (${opts?.reason ?? ""})`
    };
  };

  const makeThread = (overrides = {}) => ({
    key: "paseo:srv_local.ag_err1",
    kind: "paseo",
    id: "ag_err1",
    title: "Fix webhook retry backoff",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "error",
    lastActivityAt: new Date(NOW - 2 * MIN).toISOString(),
    lastAgentAt: new Date(NOW - 2 * MIN).toISOString(),
    lastAgentText: "Unhandled error while running pytest",
    error: { kind: "other", text: "Tool runner crashed unexpectedly", at: new Date(NOW - 2 * MIN).toISOString() },
    meta: {
      serverId: "srv_local",
      provider: "claude",
      model: "claude-sonnet-5-5",
      isLocalHost: true,
      requiresAttention: true,
      attentionReason: "error",
      firstUserText: "Implement exponential backoff for webhook delivery retries"
    },
    ...overrides
  });

  // 1a. First failure: auto-retries with SESSION_ERROR_RETRY_PROMPT, no session-error card!
  const t1 = makeThread();
  const c1 = classifyThread(t1, { now: NOW });
  const items1 = [{ thread: t1, classified: c1, pr: null, prUnreadable: false }];
  await sup.act([], { mode: "auto", byKey: new Map([[t1.key, t1]]), manager: null, started: NOW, config: sup.config, items: items1, skipReview: true });
  assert.equal(delivered.length, 1, "must auto-send SESSION_ERROR_RETRY_PROMPT on 1st generic error");
  assert.match(delivered[0].message, /Retry the previous step and continue toward the goal/i);
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "session-error").length, 0, "must not dump session-error card onto owner on 1st failure");

  const snap1 = sup.buildSnapshot({ reason: "test", started: NOW, finished: NOW, mode: "auto", threads: [t1], inScope: [t1], items: items1, decisions: [], infra: {}, sourceErrors: {} });
  const row1 = snap1.threads.find((r) => r.key === t1.key);
  assert.equal(row1.remediation?.status, "auto_retrying");
  assert.equal(row1.error?.text, "Tool runner crashed unexpectedly");
  assert.equal(row1.firstUserText, "Implement exponential backoff for webhook delivery retries");

  // 1b. Within cooldown (2m later): waits in auto_retrying without resending or escalating.
  const tCooldown = makeThread({ lastActivityAt: new Date(NOW + 2 * MIN).toISOString(), lastAgentAt: new Date(NOW + 2 * MIN).toISOString() });
  const cCooldown = classifyThread(tCooldown, { now: NOW + 2 * MIN });
  await sup.act([], { mode: "auto", byKey: new Map([[tCooldown.key, tCooldown]]), manager: null, started: NOW + 2 * MIN, config: sup.config, items: [{ thread: tCooldown, classified: cCooldown, pr: null, prUnreadable: false }], skipReview: true });
  assert.equal(delivered.length, 1, "must honor retry cooldown");
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "session-error").length, 0, "must not dump session-error card during retry cooldown");

  // 1c. 2nd failure after cooldown with provider/model error text: triggers failover!
  const later = NOW + 20 * MIN;
  const t2 = makeThread({
    lastActivityAt: new Date(later - MIN).toISOString(),
    lastAgentAt: new Date(later - MIN).toISOString(),
    error: { kind: "other", text: "Anthropic upstream API error 502 bad gateway", at: new Date(later - MIN).toISOString() }
  });
  const c2 = classifyThread(t2, { now: later });
  await sup.act([], { mode: "auto", byKey: new Map([[t2.key, t2]]), manager: null, started: later, config: sup.config, items: [{ thread: t2, classified: c2, pr: null, prUnreadable: false }], skipReview: true });
  assert.equal(switchCalls, 1, "2nd failure with provider/model issue must trigger failover");
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "session-error").length, 0);

  // 1d. Exhausted (attemptsWithoutProgress >= 2) on another thread -> surfaces session-error card.
  const t3 = makeThread({ key: "paseo:srv_local.ag_err_exhausted", id: "ag_err_exhausted" });
  sup.store.recordNudge(t3.key, { status: "sent", playbook: "unblock-session-error", at: new Date(NOW - 40 * MIN).toISOString() });
  sup.store.recordNudge(t3.key, { status: "sent", playbook: "unblock-session-error", at: new Date(NOW - 20 * MIN).toISOString() });
  const c3 = classifyThread(t3, { now: NOW });
  await sup.act([], { mode: "auto", byKey: new Map([[t3.key, t3]]), manager: null, started: NOW, config: sup.config, items: [{ thread: t3, classified: c3, pr: null, prUnreadable: false }], skipReview: true });
  assert.equal(sup.store.openQuestions().filter((q) => q.threadKey === t3.key && q.kind === "session-error").length, 1, "exhausted generic session-error surfaces card");
});

test("2. Auto-respawn paseoClosed sessions on actionable nudges (unsettled PR / active goal) and premature merge cards while still holding unattached sleeping chats", async (t) => {
  const dir = tmpDir(t, "openagi-paseoclosed-respawn-");
  const respawned = [];

  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false }, decisions: { enabled: false } },
    deps: {
      now: () => NOW,
      executor: {
        deliver: async (args) => ({ status: "sent", route: args.route, detail: "ok" }),
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  t.after(() => sup.stop?.());
  sup.switchPaseoProvider = async (key, opts) => {
    respawned.push({ key, reason: opts?.reason ?? null });
    return {
      ok: true,
      reused: false,
      oldKey: key,
      newKey: `${key}_respawned`,
      provider: "codex/gpt-6.2-sol",
      fromProvider: "claude",
      toProvider: "codex",
      toModel: "gpt-6.2-sol",
      detail: `Respawned ${key}`
    };
  };

  // 2a. Sleeping Paseo session with unsettled PR + resume nudge -> auto-respawns!
  const prSleeping = {
    key: "paseo:srv_local.ag_sleep_pr",
    kind: "paseo",
    id: "ag_sleep_pr",
    title: "Fix billing tests",
    repo: "buildbetter-app/buildbetter",
    prRefs: ["buildbetter-app/buildbetter#421"],
    agentStatus: "idle",
    lastActivityAt: new Date(NOW - 30 * MIN).toISOString(),
    meta: { serverId: "srv_local", provider: "claude", isLocalHost: true, paseoClosed: true }
  };
  const openPr = { ref: "buildbetter-app/buildbetter#421", number: 421, state: "OPEN", isDraft: false, ci: { state: "FAILURE", failing: ["unit-tests"] }, headOid: "abc1234567" };

  // 2b. Sleeping Paseo session WITHOUT unsettled PR and WITHOUT active goal -> remains held!
  const idleSleeping = {
    key: "paseo:srv_local.ag_sleep_idle",
    kind: "paseo",
    id: "ag_sleep_idle",
    title: "Random sleeping chat",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    lastActivityAt: new Date(NOW - 30 * MIN).toISOString(),
    meta: { serverId: "srv_local", provider: "claude", isLocalHost: true, paseoClosed: true }
  };

  // 2c. Sleeping Paseo session with open premature merge card whose PR has red CI -> auto-respawns and resolves card!
  const mergeSleeping = {
    key: "paseo:srv_local.ag_sleep_merge",
    kind: "paseo",
    id: "ag_sleep_merge",
    title: "PR #422 merge fix",
    repo: "buildbetter-app/buildbetter",
    prRefs: ["buildbetter-app/buildbetter#422"],
    agentStatus: "idle",
    lastActivityAt: new Date(NOW - 30 * MIN).toISOString(),
    meta: { serverId: "srv_local", provider: "claude", isLocalHost: true, paseoClosed: true }
  };
  const redMergePr = { ref: "buildbetter-app/buildbetter#422", number: 422, state: "OPEN", isDraft: false, ci: { state: "FAILURE", failing: ["lint"] }, headOid: "def9876543" };
  const mergeCard = sup.store.upsertQuestion({
    dedupeKey: `ready:${mergeSleeping.key}:buildbetter-app/buildbetter#422`,
    kind: "ready",
    threadKey: mergeSleeping.key,
    prRef: "buildbetter-app/buildbetter#422",
    title: "PR #422 ready to merge?",
    body: "Ready for merge",
    options: ["merge", "skip"]
  });

  const decisions = [
    { threadKey: prSleeping.key, state: "pr-not-ready", action: "nudge", playbook: "resume", route: "paseo-send", judged: true, reason: "CI red on PR #421", message: "Fix failing unit-tests on PR #421." },
    { threadKey: idleSleeping.key, state: "stopped", action: "nudge", playbook: "resume", route: "paseo-send", judged: true, reason: "stopped mid-turn", message: "Continue." }
  ];
  const items = [
    { thread: prSleeping, classified: { state: "pr-not-ready", reason: "CI red" }, pr: openPr, prUnreadable: false },
    { thread: idleSleeping, classified: { state: "stopped", reason: "stopped" }, pr: null, prUnreadable: false },
    { thread: mergeSleeping, classified: { state: "pr-not-ready", reason: "CI red" }, pr: redMergePr, prUnreadable: false }
  ];
  const byKey = new Map(items.map((i) => [i.thread.key, i.thread]));
  const prs = new Map([
    [openPr.ref, openPr],
    [redMergePr.ref, redMergePr]
  ]);

  await sup.act(decisions, { mode: "auto", byKey, manager: null, started: NOW, config: sup.config, items, prs, unreadPrs: new Set(), skipReview: true });

  assert.ok(respawned.some((r) => r.key === prSleeping.key), "paseoClosed thread with unsettled PR + resume nudge must auto-respawn");
  assert.ok(!respawned.some((r) => r.key === idleSleeping.key), "paseoClosed thread without unsettled PR or active goal must remain held");
  assert.match(decisions[1].reason, /held: Paseo session sleeping/);
  assert.ok(respawned.some((r) => r.key === mergeSleeping.key), "paseoClosed thread with premature merge card on failing PR must auto-respawn");
  assert.equal(sup.store.question(mergeCard.id)?.status, "resolved", "premature merge card must resolve after respawning sleeping session");
});

test("3. Accelerated 503/capacity failover (attempt >= 1 or immediate with healthy alternate) and failoversThisTick cap queueing into buildSnapshot remediation", async (t) => {
  clearProxyHealthCache();
  const dir = tmpDir(t, "openagi-accel-503-");
  const codingStore = new CodingStore({ dataDir: path.join(dir, "coding") });
  const proj = codingStore.upsertProject({ name: "OpenAGI", rootPath: dir, hostNodeId: "local" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: dir, branch: "main" });

  const makeChat = (title) => codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title,
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", hostNodeId: "local", provider: "codex", model: "gpt-6.2-sol", cwd: dir },
    provider: "codex",
    model: "gpt-6.2-sol"
  });

  const c1 = makeChat("Cap chat 1");
  const c2 = makeChat("Cap chat 2");
  const c3 = makeChat("Cap chat 3 (queued behind cap)");
  const delivered = [];

  const sup = new FleetSupervisor({
    dataDir: path.join(dir, "fleet"),
    runtime: { codingStore, events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: false }, review: { enabled: false }, decisions: { enabled: false } },
    deps: {
      now: () => NOW,
      env: { OPENAI_BASE_URL: "http://127.0.0.1:8318/v1" },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-sol" }, { id: "claude-opus-5-5" }]
        })
      }),
      executor: {
        deliver: async (args) => {
          delivered.push(args);
          return { status: "sent", route: args.route, detail: "ok" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  t.after(() => sup.stop?.());

  const makeCodingOverload = (chat) => ({
    key: `coding:${chat.chatId}`,
    kind: "coding",
    id: chat.chatId,
    title: chat.title,
    repo: "Spshulem/openAGI",
    agentStatus: "error",
    lastActivityAt: new Date(NOW - MIN).toISOString(),
    lastAgentAt: new Date(NOW - MIN).toISOString(),
    error: { kind: "overloaded", text: "503 Service Unavailable: Selected model is at capacity (token=sk-secret12345678901234567890)", at: new Date(NOW - MIN).toISOString() },
    meta: { provider: "codex", model: "gpt-6.2-sol", firstUserText: `Complete ${chat.title}` }
  });

  const threads = [makeCodingOverload(c1), makeCodingOverload(c2), makeCodingOverload(c3)];
  const items = threads.map((thread) => ({ thread, classified: classifyThread(thread, { now: NOW }), pr: null, prUnreadable: false }));
  const byKey = new Map(items.map((i) => [i.thread.key, i.thread]));
  // Even with 0 prior attempts and policy returning "wait", healthy alternate accelerates failover immediately!
  const decisions = items.map(({ thread, classified }) => decideThread(classified, thread, { ledger: sup.store.ledgerFor(thread.key), now: NOW, mode: "auto" }));

  await sup.act(decisions, { mode: "auto", byKey, manager: null, started: NOW, config: sup.config, items, skipReview: true });

  // First 2 failed over immediately on attempt 0; 3rd was queued behind failoversThisTick cap.
  assert.equal(delivered.length, 2, "first 2 explicit-capacity threads auto-failover immediately when healthy alternate exists");
  assert.equal(codingStore.getChat(c1.chatId).model, "gpt-6.1-sol");
  assert.equal(codingStore.getChat(c2.chatId).model, "gpt-6.1-sol");
  assert.equal(codingStore.getChat(c3.chatId).model, "gpt-6.2-sol", "3rd thread stays queued behind per-tick cap");

  const snap = sup.buildSnapshot({ reason: "test", started: NOW, finished: NOW, mode: "auto", threads, inScope: threads, items, decisions, infra: {}, sourceErrors: {} });
  const row3 = snap.threads.find((r) => r.key === `coding:${c3.chatId}`);
  assert.equal(row3.remediation?.status, "switching_model", "queued thread behind failoversThisTick cap marked switching_model");
  assert.equal(row3.remediation?.queued, true);
  assert.ok(row3.error?.text, "buildSnapshot preserves error.text");
  assert.doesNotMatch(row3.error.text, /sk-secret12345678901234567890/, "buildSnapshot redacts secrets in error.text");

  const portfolio = buildCanonicalPortfolio({ snapshot: snap, now: NOW });
  const openagi = portfolio.projects.find((p) => p.id === "openagi");
  const queuedBlocked = openagi.blockedItems.find((b) => b.threadKey === `coding:${c3.chatId}`);
  assert.equal(queuedBlocked?.remediationStatus, "switching_model", "queued failover thread renders as switching_model in portfolio, not needs_owner");
  clearProxyHealthCache();
});

test("4. Requests ledger live wiring: getRequests finds the exact owner below 200 open items, and resolveQuestion / recordTerminalPr / verifyGoalProgress emit requests-updated", async (t) => {
  const dir = tmpDir(t, "openagi-requests-live-");
  const fleetEvents = [];


  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: {
      events: {
        emit(channel, payload) {
          if (channel === "fleet") fleetEvents.push(payload?.reason);
        }
      }
    },
    config: { enabled: true, mode: "auto", paseo: { enabled: false }, review: { enabled: false } },
    deps: { now: () => NOW }
  });
  t.after(() => sup.stop?.());

  const goal = "Reconcile the full December returns file with the invoices.";
  const completed = sup.activeWork.trackWork({ project: "Returns", kind: "standing", goal,
    originalAsk: goal, threadKey: "coding:returns" });
  await sup.activeWork.actOnWork(completed.item.id, { op: "confirm_done" });
  const retired = sup.activeWork.state.items.find(item => item.id === completed.item.id);
  for (let i = 0; i < 201; i++) {
    sup.activeWork.state.items.push({ ...retired, id: "other_" + i, owner: {}, goal: "Other record " + i,
      originalAsk: null, state: "active", outcomeVerified: false, verifiedAt: null });
  }
  assert.ok(!sup.getActiveWork({ includeDone: true, limit: 200 }).items.some(item => item.id === retired.id));
  const ledger = sup.getRequests({ messages: [
    { id: "source", role: "user", content: goal, createdAt: new Date(NOW).toISOString() }
  ] });
  assert.equal(ledger.items.find(row => row.messageId === "source")?.threadKey, "coding:returns");

  // 4a. resolveQuestion emits requests-updated
  fleetEvents.length = 0;
  const q = sup.store.upsertQuestion({ dedupeKey: "ask:live:1", kind: "agent-ask", threadKey: "paseo:s1.a", title: "Deploy?", body: "Ready?", options: ["yes", "no"] });
  sup.store.resolveQuestion(q.id, "owner merged");
  assert.ok(fleetEvents.includes("requests-updated"), "resolveQuestion must emit requests-updated");

  // 4b. recordTerminalPr emits requests-updated when PR becomes MERGED
  fleetEvents.length = 0;
  sup.store.recordTerminalPr("buildbetter-app/buildbetter#999", { state: "MERGED", mergedAt: new Date(NOW).toISOString() });
  assert.ok(fleetEvents.includes("requests-updated"), "recordTerminalPr(MERGED) must emit requests-updated");

  // 4c. verifyGoalProgress emits requests-updated
  fleetEvents.length = 0;
  const tracked = sup.trackWork({ project: "OpenAGI", goal: "Ship live requests refresh", doneCriteria: "Verified", ownerThreadKey: "paseo:s1.a" });
  await sup.verifyGoalProgress({ id: tracked.item.id, evidenceSummary: "All tests green", ownerConfirmedDone: true });
  assert.ok(fleetEvents.includes("requests-updated"), "verifyGoalProgress must emit requests-updated");
});

test("5. remediationStatusForBlocker ordering fix and rich blockedItems / openQuestions / concrete stageReason in portfolio.js", () => {
  // 5a. Ordering: owner walls & exhausted hops FIRST; switching_model BEFORE ask-user; auto_retrying for retries/snags/errors under budget
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.disk", state: "infra-blocked", error: { kind: "disk-full", text: "ENOSPC" }, decision: { action: "wait" } }, { mode: "auto" }),
    "needs_owner",
    "disk-full is ALWAYS needs_owner even if decision is wait"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.redline", state: "infra-blocked", error: { kind: "overloaded" }, ownerBlocker: true }, { mode: "auto" }),
    "needs_owner",
    "explicit ownerBlocker is ALWAYS needs_owner"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.hops", state: "infra-blocked", error: { kind: "overloaded" }, remediation: { recentHops: 2 } }, { mode: "auto" }),
    "needs_owner",
    "exhausted failover chain (recentHops >= 2) is needs_owner"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.cap_ask", state: "infra-blocked", error: { kind: "overloaded", text: "503 server_is_overloaded" }, decision: { action: "ask-user" } }, { mode: "auto" }),
    "switching_model",
    "503 overloaded in auto mode returns switching_model BEFORE checking decisionAction === ask-user"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.loggedout", state: "infra-blocked", error: { kind: "logged-out" }, decision: { action: "ask-user" } }, { mode: "auto" }),
    "switching_model",
    "logged-out in auto mode on routable Paseo session returns switching_model"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.auth", state: "infra-blocked", error: { kind: "provider-auth" }, decision: { action: "ask-user" } }, { mode: "auto" }),
    "switching_model",
    "provider-auth in auto mode returns switching_model"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.err_retry", state: "stopped", agentStatus: "error", error: { kind: "other", text: "transient crash" }, attemptsWithoutProgress: 1 }, { mode: "auto" }),
    "auto_retrying",
    "retryable generic error under budget (attempts < 2) returns auto_retrying"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.err_done", state: "stopped", agentStatus: "error", error: { kind: "other", text: "crash" }, attemptsWithoutProgress: 2 }, { mode: "auto" }),
    "needs_owner",
    "generic error with exhausted retry budget (attempts >= 2) returns needs_owner"
  );
  assert.equal(
    remediationStatusForBlocker({ key: "paseo:s1.sleep_hold", state: "stopped", agentStatus: "error", decision: { action: "nudge", reason: "resume; held: Paseo session sleeping" }, attemptsWithoutProgress: 2 }, { mode: "auto" }),
    "needs_owner",
    "un-respawned sleeping hold is NOT falsely marked auto_retrying"
  );

  // 5b. Rich blockedItems, enriched openQuestions, and concrete stageReason
  const retryAt = new Date(NOW + 10 * MIN).toISOString();
  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        { name: "BuildBetter", pinned: true, repo: "buildbetter-app/buildbetter", charter: { objective: "Stabilize billing pipeline" } },
        { name: "OpenAGI", pinned: true, repo: "Spshulem/openAGI" },
        { name: "Vocaleo", pinned: true, repo: "buildbetter-app/vocaleo" }
      ]
    },
    activeWorkItems: [
      { id: "aw_1", project: "BuildBetter", goal: "Fix billing sync CI and merge PR #421", owner: { threadKey: "paseo:s1.ci_fail" }, prRef: "buildbetter-app/buildbetter#421", state: "active" },
      { id: "aw_2", project: "OpenAGI", goal: "Ship v0.0.145 auto-unblock fixes", owner: { threadKey: "paseo:s1.overload" }, state: "active" }
    ],
    openQuestions: [
      {
        id: "q_voc_1",
        status: "open",
        kind: "agent-ask",
        threadKey: "paseo:s1.voc_ask",
        prRef: "buildbetter-app/vocaleo#88",
        title: "Approve Vocaleo Stripe webhook switchover?",
        body: "Staging webhook tests passed; ready to flip production endpoint.",
        options: ["Approve switchover", "Hold until Monday"],
        reviewBrief: { recommendation: "Approve switchover after checking staging metrics." },
        createdAt: new Date(NOW - 5 * MIN).toISOString()
      }
    ],
    snapshot: {
      at: new Date(NOW).toISOString(),
      mode: "auto",
      threads: [
        {
          key: "paseo:s1.ci_fail",
          title: "Billing sync PR",
          repo: "buildbetter-app/buildbetter",
          state: "stopped",
          agentStatus: "error",
          attemptsWithoutProgress: 2,
          reason: "blocked: ci",
          pr: { ref: "buildbetter-app/buildbetter#421", number: 421, state: "OPEN", ci: { state: "FAILURE", failing: ["unit-tests", "typecheck"] } },
          lastActivityAt: new Date(NOW - 3 * MIN).toISOString()
        },
        {
          key: "paseo:s1.bare_overload",
          title: "Bare overload worker",
          repo: "Spshulem/openAGI",
          state: "infra-blocked",
          reason: "blocked: overloaded",
          error: { kind: "overloaded" },
          lastActivityAt: new Date(NOW - 1 * MIN).toISOString()
        },
        {
          key: "paseo:s1.overload",
          title: "Auto-unblock worker",
          repo: "Spshulem/openAGI",
          state: "infra-blocked",
          reason: "blocked: overloaded",
          error: { kind: "overloaded", text: "503 Service Unavailable: server_is_overloaded", resetAt: retryAt },
          attemptsWithoutProgress: 1,
          remediation: { status: "switching_model", attempt: 1, maxAttempts: 2, fromProvider: "claude", toProvider: "codex" },
          decision: { action: "ask-user", notBefore: retryAt },
          lastActivityAt: new Date(NOW - 2 * MIN).toISOString()
        },
        {
          key: "paseo:s1.voc_ask",
          title: "Vocaleo Stripe cutover",
          repo: "buildbetter-app/vocaleo",
          state: "needs-human",
          firstUserText: "Cut over Vocaleo Stripe webhook to v2",
          lastActivityAt: new Date(NOW - 4 * MIN).toISOString()
        }
      ]
    }
  });

  // BuildBetter: owner-blocked CI failure -> concrete stageReason & rich blockedItem
  const bb = portfolio.projects.find((p) => p.id === "buildbetter");
  assert.equal(bb.stage, "waiting_on_you");
  assert.match(bb.stageReason, /PR #421 CI red.*unit-tests/i, "stageReason must be concrete CI blocker, not generic count");
  assert.doesNotMatch(bb.stageReason, /blocked session.*needs unblocking/i);
  const ciItem = bb.blockedItems[0];
  assert.equal(ciItem.failureKind, "ci_failed");
  assert.equal(ciItem.goal, "Fix billing sync CI and merge PR #421");
  assert.match(ciItem.blockerDetail, /unit-tests/);
  assert.notEqual(ciItem.blockerDetail, "blocked: overloaded");
  assert.equal(ciItem.attempts, 2);
  assert.match(ciItem.supervisorTried, /Tried 2 automatic retries/i);
  assert.match(ciItem.recommendedAction, /PR #421/);

  // OpenAGI: auto-recovering overload -> moving_forward with rich switching_model item
  const openagi = portfolio.projects.find((p) => p.id === "openagi");
  assert.equal(openagi.stage, "moving_forward");
  const ovItem = openagi.blockedItems.find((b) => b.threadKey === "paseo:s1.overload");
  assert.equal(ovItem.remediationStatus, "switching_model");
  assert.equal(ovItem.failureKind, "model_capacity_or_503");
  assert.equal(ovItem.goal, "Ship v0.0.145 auto-unblock fixes");
  assert.equal(ovItem.blockerDetail, "503 Service Unavailable: server_is_overloaded");
  assert.equal(ovItem.nextRetryAt, retryAt);
  assert.equal(ovItem.attempts, 1);
  assert.match(ovItem.supervisorTried, /claude → codex/i);
  assert.match(ovItem.supervisorTried, /next retry in 10m/i);
  assert.match(ovItem.recommendedAction, /No action needed.*Supervisor/i);

  const bareOv = openagi.blockedItems.find((b) => b.threadKey === "paseo:s1.bare_overload");
  assert.equal(bareOv.remediationStatus, "switching_model");
  assert.notEqual(bareOv.blockerDetail, "blocked: overloaded", "blockerDetail must NEVER be bare 'blocked: overloaded'");
  assert.match(bareOv.blockerDetail, /503|capacity overload/i);

  // Vocaleo: enriched openQuestions & concrete top decision stageReason
  const voc = portfolio.projects.find((p) => p.id === "vocaleo");
  assert.equal(voc.stage, "waiting_on_you");
  assert.match(voc.stageReason, /Approve Vocaleo Stripe webhook switchover/i, "stageReason must emit concrete decision headline");
  assert.doesNotMatch(voc.stageReason, /decisions? waiting on you/i);
  const oq = voc.openQuestions[0];
  assert.match(oq.body, /Staging webhook tests passed/);
  assert.equal(oq.goal, "Cut over Vocaleo Stripe webhook to v2");
  assert.match(oq.recommendation, /Approve switchover/);
  assert.deepEqual(oq.options, ["Approve switchover", "Hold until Monday"]);
});
