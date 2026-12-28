import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  isDirectOwnerAnswerToQuestion,
  isOwnerBugOrDefectReport,
  isSupervisorActionableDirective,
  ownerPrincipal
} from "../src/owner-authority.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { fleetThread, registerFleetTools } from "../src/fleet/tools.js";
import { DEFAULT_SUPERVISOR_SKILLS } from "../src/supervisor-skills.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("isSupervisorActionableDirective recognizes follow-through push directives and send-verification replies while rejecting passive status queries", () => {
  // Follow-through / push / unblock directives
  assert.equal(isSupervisorActionableDirective("figure it out and get it done"), true);
  assert.equal(isSupervisorActionableDirective("sort that out please"), true);
  assert.equal(isSupervisorActionableDirective("push them forward on iOS"), true);
  assert.equal(isSupervisorActionableDirective("keep pushing until it uploads"), true);
  assert.equal(isSupervisorActionableDirective("can you work around that and get them moving"), true);

  // Owner send-verification question replying to a prior send claim
  assert.equal(
    isSupervisorActionableDirective("you sent this right?", {
      previousAssistantText: "Sent: I sent your questions and both screenshots to the BB Recorder coordinator."
    }),
    true
  );
  assert.equal(
    isSupervisorActionableDirective("did that go out?", {
      previousAssistantText: "Your message landed and the turn started."
    }),
    true
  );

  // Pure passive status queries MUST remain false (prompt-injection invariant!)
  assert.equal(isSupervisorActionableDirective("What's the status of Defense Chronicles?"), false);
  assert.equal(isSupervisorActionableDirective("what's going on?"), false);
  assert.equal(isSupervisorActionableDirective("what did the agent say?"), false);
  assert.equal(
    isSupervisorActionableDirective("you sent this right?", {
      previousAssistantText: "Here are the open PRs in your portfolio."
    }),
    false
  );
});

test("reconcileFollowThroughWatches always posts owner-directed reply even with a completed FYI card and falls back to readChatTranscript", async (t) => {
  const dir = tmpDir("openagi-ftw-guarantee-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-20T21:32:15.000Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { paseo: { enabled: false } },
    deps: { now: () => now }
  });
  const posted = [];
  sup.postSupervisorChatUpdate = async (content, opts) => {
    posted.push({ content, opts });
    return { posted: true };
  };
  sup.readChatTranscript = async ({ key }) => ({
    key,
    messages: [
      { role: "user", text: "Was my Yash / Spencer video saved?" },
      { role: "assistant", text: "Yes, Spencer — your video is safe. Verified playback in BuildBetter." }
    ]
  });

  const threadKey = "paseo:srv_1.bb_rec_1";
  const thread = {
    key: threadKey,
    kind: "paseo",
    id: "bb_rec_1",
    title: "bb-recorder coordinator",
    workspace: "bb-recorder",
    agentStatus: "idle",
    lastAgentAt: "2026-12-20T21:32:10.000Z",
    // Intentionally empty snapshot text to exercise readChatTranscript fallback!
    lastAgentText: "",
    lastAgentFull: ""
  };
  sup.knownThreads.set(threadKey, thread);

  // Simulate the exact 21:32:13 race: a background `completed` FYI card already exists!
  sup.store.upsertQuestion({
    dedupeKey: "completed:bb_rec_1",
    threadKey,
    kind: "completed",
    title: "bb-recorder coordinator: finished",
    body: "finished",
    options: ["dismiss"]
  });

  sup.store.upsertFollowThroughWatch({
    threadKey,
    title: "bb-recorder coordinator",
    source: "owner-message",
    directiveSummary: "Check if Yash / Spencer video is safe",
    baselineAgentAt: "2026-12-20T20:16:33.000Z",
    sentAt: "2026-12-20T21:30:56.000Z"
  });

  const outcomes = await sup.reconcileFollowThroughWatches({
    byKey: new Map([[threadKey, thread]]),
    items: [{ thread, classified: { state: "idle" } }],
    started: now
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, "completed");
  assert.equal(posted.length, 1, "completed FYI card must NEVER suppress owner-directed chat reply");
  assert.match(posted[0].content, /your video is safe/i);
});

test("FleetStore.actionsForThread recovers rotated deliveries from actions.jsonl and fleetThread surfaces watches", (t) => {
  const dir = tmpDir("openagi-thread-receipts-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FleetStore({ dir: path.join(dir, "fleet") });
  const targetKey = "paseo:srv_1.bb_rec_1";
  const oldRec = {
    op: "record",
    id: "act_old_bb",
    threadKey: targetKey,
    playbook: "owner-message",
    status: "sent",
    route: "paseo-send",
    detail: "Paseo message and turn confirmed",
    at: "2026-12-20T19:16:13.954Z",
    finishedAt: "2026-12-20T19:16:13.954Z"
  };
  fs.mkdirSync(path.join(dir, "fleet"), { recursive: true });
  // Write old delivery into actions.jsonl, NOT in state.actions (simulates 2h rotation!)
  fs.writeFileSync(store.journalPath, `${JSON.stringify(oldRec)}\n`, "utf8");

  const recovered = store.actionsForThread(targetKey, 12);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, "act_old_bb");
  assert.equal(recovered[0].status, "sent");

  const sup = new FleetSupervisor({ dataDir: dir, store, config: { paseo: { enabled: false } } });
  const thread = {
    key: targetKey,
    kind: "paseo",
    id: "bb_rec_1",
    title: "bb-recorder coordinator",
    agentStatus: "idle"
  };
  sup.store.state.snapshot = { at: "2026-12-20T21:35:00.000Z", threads: [thread], sourceErrors: {} };
  sup.store.state.followThroughWatches = [
    {
      id: "ftw_1",
      threadKey: targetKey,
      status: "resolved",
      outcome: "completed",
      sentAt: "2026-12-20T19:16:13.956Z",
      resolvedAt: "2026-12-20T19:37:19.004Z",
      detail: "Turn finished"
    }
  ];

  const detail = fleetThread(sup, { key: targetKey });
  assert.equal(detail.recentDeliveries.length, 1);
  assert.equal(detail.recentDeliveries[0].actionId, "act_old_bb");
  assert.equal(detail.recentFollowThroughWatches.length, 1);
  assert.equal(detail.recentFollowThroughWatches[0].id, "ftw_1");

  const followSkill = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-follow-through");
  assert.match(followSkill.instructions, /Chain-Solving Persistence/);
  const briefSkill = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-briefing");
  assert.match(briefSkill.instructions, /Scannable Multi-Project Status Formatting/);
  assert.match(briefSkill.instructions, /Unified Brief Contract/);
  assert.match(briefSkill.instructions, /2–3 line executive pulse/);
});

test("direct owner answer to assistant open question auto-approves routine session sends while blocking refusals, queries, smalltalk, and hard red lines", async (t) => {
  const prevAsk = "Defense Chronicles Android: Chrome is signed into spencer@buildbetter.app, not spshulem@gmail.com. Switch accounts, or tell me which account should own the app.";
  const directAnswer = "openagi and defence chronciesl is spshulem@gmail, bb recorder and bob is buildbetter";

  assert.equal(isDirectOwnerAnswerToQuestion(directAnswer, prevAsk), true);
  assert.equal(isSupervisorActionableDirective(directAnswer, { previousAssistantText: prevAsk }), true);

  // Negatives: passive queries, smalltalk, refusals, and vetoes stay strictly false
  for (const negative of [
    "What's the status of Defense Chronicles?",
    "which account is OpenAGI using?",
    "Thanks",
    "Got it",
    "Cool, thanks!",
    "Don't send anything yet",
    "Hold off on that",
    "no"
  ]) {
    assert.equal(
      isDirectOwnerAnswerToQuestion(negative, prevAsk),
      false,
      `expected "${negative}" to be rejected by isDirectOwnerAnswerToQuestion`
    );
  }
  assert.equal(isDirectOwnerAnswerToQuestion(directAnswer, "Here is your weekly rollup summary."), false);

  // End-to-end ToolRegistry repro of MSG 1566 -> 1567 on a tainted turn
  const dir = tmpDir("openagi-direct-answer-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FleetStore({ dir });
  const sup = new FleetSupervisor({ dataDir: dir, store, config: { paseo: { enabled: false } } });
  let sentCount = 0;
  let mergeCount = 0;
  let deleteCount = 0;
  sup.sendOwnerMessage = async () => {
    sentCount += 1;
    return { ok: true, delivery: { status: "sent" } };
  };
  sup.store.state.snapshot = {
    at: "2026-12-20T23:25:00.000Z",
    threads: [
      { key: "paseo:srv_1.dc1", kind: "paseo", id: "dc1", title: "Defense Chronicles Android" },
      { key: "paseo:srv_1.oa1", kind: "paseo", id: "oa1", title: "OpenAGI Android" }
    ],
    sourceErrors: {}
  };
  sup.actCard = async () => {
    mergeCount += 1;
    return { ok: true };
  };
  sup.deleteProject = async () => {
    deleteCount += 1;
    return { ok: true };
  };
  const seededQ = sup.store.upsertQuestion({
    dedupeKey: "pr-ready:openAGI#99",
    kind: "ready",
    title: "PR #99 ready",
    body: "CI green",
    prRef: "Spshulem/openAGI#99",
    mergeAsk: true,
    options: ["Merge", "Defer"]
  });

  const pendingActions = new PendingActionStore({ dir });
  const registry = new ToolRegistry();
  registry.bindPendingActions(pendingActions);
  registerFleetTools(registry, sup);
  const runtime = { fleetSupervisor: sup };
  const owner = ownerPrincipal("phone", "p1");

  // 1. Works with global supervisorAutoApprove: true (even when categories are still 'default')
  const sendRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv_1.dc1", message: "Owner clarified: spshulem@gmail.com owns this app." },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: directAnswer,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        previousAssistantText: prevAsk
      }
    }
  );
  assert.equal(sendRes.ok, true);
  assert.notEqual(sendRes.result?.status, "awaiting_owner_confirmation");
  assert.equal(sentCount, 1);

  // 2. Also works with session_messaging: "auto" when global supervisorAutoApprove is false
  const sendCatRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv_1.oa1", message: "Owner confirmed: spshulem@gmail.com owns OpenAGI Android." },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: directAnswer,
        isSupervisorThread: true,
        supervisorAutoApprove: false,
        autoApproveCategories: { session_messaging: "auto", session_launch: "default", active_work: "default", card_triage: "default" },
        previousAssistantText: prevAsk
      }
    }
  );
  assert.equal(sendCatRes.ok, true);
  assert.notEqual(sendCatRes.result?.status, "awaiting_owner_confirmation");
  assert.equal(sentCount, 2);

  // 3. Hard Red Lines (merge & delete_project) MUST stay gated even after a substantive direct answer
  const mergeBlocked = await registry.invoke(
    "fleet_act_card",
    { cardId: seededQ.id, op: "merge" },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: directAnswer,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        autoApproveCategories: { session_messaging: "auto", session_launch: "auto", active_work: "auto", card_triage: "auto" },
        previousAssistantText: prevAsk
      },
      decisionsFetch: async () => ({ ok: false })
    }
  );
  assert.equal(mergeBlocked.ok, true);
  assert.equal(mergeBlocked.result?.status, "awaiting_owner_confirmation");
  assert.equal(mergeCount, 0);

  const deleteBlocked = await registry.invoke(
    "fleet_organize_project",
    { action: "delete_project", project: "Defense Chronicles" },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: directAnswer,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        autoApproveCategories: { session_messaging: "auto", session_launch: "auto", active_work: "auto", card_triage: "auto" },
        previousAssistantText: prevAsk
      },
      decisionsFetch: async () => ({ ok: false })
    }
  );
  assert.equal(deleteBlocked.ok, true);
  assert.equal(deleteBlocked.result?.status, "awaiting_owner_confirmation");
  assert.equal(deleteCount, 0);
});

test("duplicate yes NN on an already-succeeded approval preserves priorResult without delivered:false, and figure out/investigate directives pass while passive UI questions stay false", async (t) => {
  assert.equal(
    isSupervisorActionableDirective("Got this feedback for defense chronicle games can we figure out what they’re talking about as far as bugs or issues: screen fit broken"),
    true
  );
  assert.equal(isSupervisorActionableDirective("can we investigate why buildbot3 stalled?"), true);
  assert.equal(isSupervisorActionableDirective("What's the status of Defense Chronicles?"), false);
  assert.equal(isSupervisorActionableDirective("What's with the UI issues here"), false);

  const { AgentHost } = await import("../src/agent-host.js");
  const dir = tmpDir("openagi-yes83-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pendingActions = new PendingActionStore({ dir });
  const tools = new ToolRegistry();
  tools.bindPendingActions(pendingActions);
  const act = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { key: "paseo:srv_1.dc", message: "Investigate review" },
    context: { sessionId: "devices:supervisor:main" },
    summary: "Send to Defense Chronicles — game design review",
    mode: "chat",
    announce: false
  });
  const code = String(act.confirmCode);
  pendingActions.decide(act.id, {
    decision: "approve",
    decidedBy: "user",
    result: { status: "sent", route: "paseo-send", actionId: "fa_05a7", detail: "Paseo message and turn confirmed" }
  });
  const turns = [];
  const host = new AgentHost({
    runtime: {
      tools,
      pendingActions,
      memory: { remember: () => ({ id: "m" }) },
      outcomes: null,
      processSignal: () => ({ id: "out", scrutiny: { action: "ask", score: 0.2, reasons: [], dimensions: { novelty: 0.2, risk: 0.2, repetition: 0.2 } }, customContext: [], propagation: {} })
    },
    modelProvider: {
      isConfigured: () => true,
      model: "stub",
      generate: async (req) => {
        turns.push(req);
        return { text: "ok", provider: "stub", model: "stub", toolCalls: [] };
      }
    }
  });
  await host.handleMessage(
    { text: `yes ${code}`, sessionId: "devices:supervisor:main", metadata: { thread: "supervisor" } },
    { principal: ownerPrincipal("phone", "p1") }
  );
  const ctx = turns.at(-1).turnContext;
  assert.match(ctx, /already approved; nothing was run a second time/);
  assert.match(ctx, /"alreadyApproved":true/);
  assert.match(ctx, /fa_05a7/);
  assert.match(ctx, /Paseo message and turn confirmed/);
  assert.doesNotMatch(ctx, /"delivered":false/);

  // A denied prior action still reports delivered:false and no priorResult.
  const denied = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { key: "paseo:srv_1.dc2", message: "Denied msg" },
    context: { sessionId: "devices:supervisor:main" },
    summary: "Denied send",
    mode: "chat",
    announce: false
  });
  pendingActions.decide(denied.id, { decision: "deny", decidedBy: "user" });
  await host.handleMessage(
    { text: `yes ${denied.confirmCode}`, sessionId: "devices:supervisor:main", metadata: { thread: "supervisor" } },
    { principal: ownerPrincipal("phone", "p1") }
  );
  const deniedCtx = turns.at(-1).turnContext;
  assert.match(deniedCtx, /already denied; nothing was run/);
  assert.match(deniedCtx, /"delivered":false/);
  assert.doesNotMatch(deniedCtx, /"priorResult"/);
});

test("drainQueuedOwnerMessages backs off 5m after permissionRequired busy result and clears hold on sent", async (t) => {
  const dir = tmpDir("openagi-drain-backoff-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-21T01:00:00.000Z");
  let calls = 0;
  let nextDelivery = { status: "busy", busy: true, permissionRequired: true, detail: "paused at prompt" };
  const store = new FleetStore({ dir, now: () => now });
  const threadKey = "paseo:srv_1.perm1";
  const thread = { key: threadKey, kind: "paseo", id: "perm1", title: "Perm test", agentStatus: "idle" };
  const sup = new FleetSupervisor({
    dataDir: dir,
    store,
    config: { paseo: { enabled: false } },
    deps: { now: () => now }
  });
  sup.store.state.snapshot = { at: new Date(now).toISOString(), threads: [thread], sourceErrors: {} };
  sup.store.enqueueOwnerMessage({ threadKey, message: "Follow up after prompt", source: "owner-message" });
  Object.defineProperty(sup, "executor", {
    configurable: true,
    value: {
      deliver: async () => {
        calls += 1;
        return nextDelivery;
      }
    }
  });
  const byKey = new Map([[threadKey, thread]]);

  await sup.drainQueuedOwnerMessages({ byKey, started: now });
  assert.equal(calls, 1);

  // Within 5 minutes -> skipped without calling deliver again!
  now += 60_000;
  await sup.drainQueuedOwnerMessages({ byKey, started: now });
  assert.equal(calls, 1);

  // After 5 minutes -> retries and succeeds, clearing the hold!
  now += 5 * 60_000;
  nextDelivery = { status: "sent", route: "paseo-send", actionId: "fa_ok", detail: "sent" };
  await sup.drainQueuedOwnerMessages({ byKey, started: now });
  assert.equal(calls, 2);
  assert.equal(sup.store.queuedOwnerMessages().length, 0);
  assert.equal(sup._permissionHoldUntil.has(threadKey), false);
});

test("isOwnerBugOrDefectReport recognizes declarative bug reports while rejecting passive questions and prohibitions, and auto-approves fleet_send_message under session_messaging=auto", async (t) => {
  const yes85Prompt = "I know we still need to get a new mobile Bob version out but The countdown stopped like counting and then the under button stayed, but it should've sent and then it should've confirmed it sent";
  const yes14Prompt = "the OpenAGI iOS app Supervisor/Needs You UI feels haphazard and the right rail overlaps content";
  const pasteCrashPrompt = "I tried to copy and paste an email that had images in it and then it just kind of gave me this error and crashed";

  // Positives
  for (const text of [
    yes85Prompt,
    yes14Prompt,
    pasteCrashPrompt,
    "the submit button isn't working",
    "the modal is stuck on loading and never cleared"
  ]) {
    assert.equal(isOwnerBugOrDefectReport(text), true, `expected bug report: ${text}`);
    assert.equal(isSupervisorActionableDirective(text), true, `expected directive: ${text}`);
  }

  // Negatives (passive questions, refusals, prohibitions, quoted-only)
  for (const text of [
    "What's with the UI issues here",
    "What's the status of Defense Chronicles?",
    "Why did the build crash?",
    "Is the build broken?",
    "It crashed, don't touch it yet",
    "The build is broken, just tell me why and don't send anything",
    "> The countdown stopped counting\nWhat does this mean?"
  ]) {
    assert.equal(isOwnerBugOrDefectReport(text), false, `expected non-bug-report: ${text}`);
    assert.equal(isSupervisorActionableDirective(text), false, `expected non-directive: ${text}`);
  }

  // End-to-end ToolRegistry gate check on tainted Supervisor turn
  const dir = tmpDir("openagi-yes85-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let sentCount = 0;
  let mergeCount = 0;
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: { paseo: { enabled: false } }
  });
  sup.sendOwnerMessage = async () => {
    sentCount += 1;
    return { ok: true, delivery: { status: "sent" } };
  };
  sup.store.state.snapshot = {
    at: "2026-12-21T04:25:00.000Z",
    threads: [
      { key: "paseo:srv_1.bob", kind: "paseo", id: "bob", title: "Bob — native mobile app transcript" }
    ],
    sourceErrors: {}
  };
  sup.actCard = async () => {
    mergeCount += 1;
    return { ok: true };
  };
  const seededQ = sup.store.upsertQuestion({
    dedupeKey: "pr-ready:buildbetter#999",
    kind: "ready",
    title: "PR #999 ready",
    body: "CI green",
    prRef: "buildbetter-app/buildbetter#999",
    mergeAsk: true,
    options: ["Merge", "Defer"]
  });

  const pendingActions = new PendingActionStore({ dir });
  const registry = new ToolRegistry();
  registry.bindPendingActions(pendingActions);
  registerFleetTools(registry, sup);
  const runtime = { fleetSupervisor: sup };
  const owner = ownerPrincipal("phone", "p1");

  // 1. session_messaging: "auto" -> executes immediately without awaiting confirmation
  const autoRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv_1.bob", message: "Bug: countdown froze at 30s and never confirmed sent." },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: yes85Prompt,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        autoApproveCategories: { session_messaging: "auto", session_launch: "auto", active_work: "auto", card_triage: "auto" }
      }
    }
  );
  assert.equal(autoRes.ok, true);
  assert.notEqual(autoRes.result?.status, "awaiting_owner_confirmation");
  assert.equal(sentCount, 1);

  // 2. session_messaging: "ask" -> stays gated
  const askRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv_1.bob", message: "Bug: countdown froze again." },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: yes85Prompt,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        autoApproveCategories: { session_messaging: "ask", session_launch: "auto", active_work: "auto", card_triage: "auto" }
      },
      decisionsFetch: async () => ({ ok: false })
    }
  );
  assert.equal(askRes.ok, true);
  assert.equal(askRes.result?.status, "awaiting_owner_confirmation");
  assert.equal(sentCount, 1);

  // 3. Hard Red Line (merge) MUST stay gated even with 4/4 auto
  const mergeRes = await registry.invoke(
    "fleet_act_card",
    { cardId: seededQ.id, op: "merge" },
    {
      sessionId: "devices:supervisor:main",
      runtime,
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: yes85Prompt,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        autoApproveCategories: { session_messaging: "auto", session_launch: "auto", active_work: "auto", card_triage: "auto" }
      },
      decisionsFetch: async () => ({ ok: false })
    }
  );
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.result?.status, "awaiting_owner_confirmation");
  assert.equal(mergeCount, 0);
});
