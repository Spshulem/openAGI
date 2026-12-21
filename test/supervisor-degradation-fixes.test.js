import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildDecisionContext, isLowSignalGoal } from "../src/fleet/decision-context.js";
import { deriveGoalContract, isGenericDirectiveGoal } from "../src/fleet/goal-contract.js";
import { CHECKIN_PREAMBLE } from "../src/fleet/checkin-compose.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { searchFleet } from "../src/fleet/search.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createHubProactiveGuard } from "../src/fleet/proactive-gate.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ToolRegistry } from "../src/tool-registry.js";

function tempDir(t, prefix = "openagi-sup-fixes-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Step 3: low-signal goals and boilerplate doneCriteria are replaced by PR user story and title", () => {
  assert.equal(isLowSignalGoal("Resolve PR comment"), true);
  assert.equal(isLowSignalGoal("finish work"), true);
  assert.equal(isLowSignalGoal("Websites · buildbetter.ai score higher. Resolve PR comment", {
    project: "Websites",
    sessionTitle: "buildbetter.ai score higher"
  }), true);
  assert.equal(isLowSignalGoal("Add PostHog conversion events to bbrecorder.com"), false);

  const ctx = buildDecisionContext({
    question: {
      id: "fq_273",
      kind: "agent-ask",
      prRef: "buildbetter-app/bb-website#273",
      title: "bb-website #273: approve review, merge analytics PR?",
      options: ["Merge #273 now (admin override)", "Wait for Vercel Agent Review to finish"]
    },
    project: "Websites",
    sessionTitle: "buildbetter.ai score higher",
    prMeta: {
      ref: "buildbetter-app/bb-website#273",
      title: "Analytics: PostHog on bbrecorder.com, conversion events",
      bodySummary: "## User story\nTrack conversion events across bbrecorder.com signup flows in PostHog so marketing attribution is accurate.",
      ciState: "SUCCESS"
    },
    activeGoal: {
      goal: "Resolve PR comment",
      doneCriteria: "Complete all in-scope work and verification until ready for owner review/sign-off."
    },
    recentMessages: [{ role: "user", text: "Resolve PR comment" }]
  });

  assert.match(ctx.goal, /Track conversion events across bbrecorder\.com signup flows in PostHog/);
  assert.doesNotMatch(ctx.goal, /Resolve PR comment/);
  assert.doesNotMatch(ctx.assignment ?? "", /Complete all in-scope work and verification/);
});

test("Step 3: deriveGoalContract upgrades generic directive goals like 'finish work' using PR story", () => {
  assert.equal(isGenericDirectiveGoal("finish work"), true);
  assert.equal(isGenericDirectiveGoal("Resolve PR comment"), true);

  const contract = deriveGoalContract(
    {
      key: "paseo:srv_1.sess_1",
      title: "finish work",
      workspace: "bb-website",
      lastUserText: "finish work",
      meta: { conversation: [{ role: "user", text: "finish work", at: "2026-12-18T10:00:00Z" }] }
    },
    {
      pr: {
        ref: "buildbetter-app/bb-website#273",
        title: "Analytics: PostHog on bbrecorder.com, conversion events",
        body: "Adds PostHog tracking and conversion funnel events across bbrecorder.com landing pages."
      }
    }
  );

  assert.equal(contract.goalSource, "pr_story");
  assert.match(contract.goal, /PostHog tracking and conversion funnel events/);
  assert.doesNotMatch(contract.goal, /^finish work$/i);
  assert.match(CHECKIN_PREAMBLE, /never copy a generic title or prompt/i);
});

test("Step 4: fleet_route_issue marks dispatched=false/readOnlyLookup=true and coding-send registers followThroughWatch", async (t) => {
  const dir = tempDir(t);
  const sentTurns = [];
  const chat = {
    id: "chat_sales_1",
    title: "Sales video render",
    cwd: "/tmp/bb-website",
    executionBinding: { runner: "direct", provider: "codex" }
  };
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: {
      codingStore: { getChat: (id) => (id === "chat_sales_1" ? chat : null) },
      codingWriteRouter: {
        sendTurn: async (payload) => {
          sentTurns.push(payload);
          return { ok: true, turnId: "turn_1" };
        }
      }
    },
    deps: { now: () => Date.parse("2026-12-18T18:00:00Z") }
  });
  sup.lastThreads.set("coding:chat_sales_1", {
    key: "coding:chat_sales_1",
    kind: "coding",
    title: "Sales video render",
    workspace: "bb-website",
    repo: "buildbetter-app/bb-website",
    agentStatus: "idle",
    lastAgentText: "Rendered sales video draft."
  });

  const registry = new ToolRegistry();
  const pending = new PendingActionStore({ dir: path.join(dir, "pending") });
  registerFleetTools(registry, sup, { pendingActions: pending });

  const routed = await registry.invoke(
    "fleet_route_issue",
    { text: "Find the sales video render session in bb-website" },
    { sessionId: "devices:supervisor:main", __owner: ownerPrincipal("owner") }
  );
  assert.equal(routed.ok, true);
  assert.equal(routed.result.dispatched, false);
  assert.equal(routed.result.delivered, false);
  assert.equal(routed.result.readOnlyLookup, true);
  assert.match(routed.result.nextStepRequired, /fleet_send_message/);

  const sendRes = await registry.invoke(
    "fleet_send_message",
    { key: "coding:chat_sales_1", message: "Verify the latest Spencer-voice sales video URL." },
    { sessionId: "devices:supervisor:main", __owner: ownerPrincipal("owner"), __confirmed: true }
  );
  assert.equal(sendRes.ok, true);
  assert.equal(sentTurns.length, 1);
  assert.equal(sendRes.result.status, "sent");
  assert.ok(sendRes.result.followThroughWatchId, "coding-send must register a followThroughWatchId");
  assert.equal(sup.handoffWatches.listActive().length, 1);
});

test("Step 5: searchThreads does not block on inline reindex when warm, searchFleet boosts recency on intent, and RemoteFleetSupervisor reports partial peer coverage", async (t) => {
  const dir = tempDir(t);
  let indexCalls = 0;
  let statsTotal = 10;
  const fakeSessionIndex = {
    async stats() { return { total: statsTotal, embedded: 0 }; },
    async indexThreads() { indexCalls += 1; },
    async searchHybrid() { return { confident: true, results: [] }; },
    async hydrateSearchResults() {}
  };
  const sup = new FleetSupervisor({ dataDir: dir, deps: { now: () => Date.parse("2026-12-18T18:00:00Z"), sessionIndex: fakeSessionIndex } });
  sup._refreshSessionIndexBackground = () => {};
  sup._lastSearchIndexSyncAt = 0;
  sup.lastThreads.set("paseo:srv.old", {
    key: "paseo:srv.old",
    kind: "paseo",
    title: "Sales video render",
    state: "idle",
    lastActivityAt: "2026-11-10T10:00:00.000Z",
    lastAgentText: "Uploaded old sales video."
  });
  sup.lastThreads.set("paseo:srv.recent", {
    key: "paseo:srv.recent",
    kind: "paseo",
    title: "Sales video render",
    state: "idle",
    lastActivityAt: "2026-12-17T10:00:00.000Z",
    lastAgentText: "Uploaded recent sales video."
  });

  const warmRes = await sup.searchThreads({ query: "latest sales video from this week", includeDisk: false });
  assert.equal(indexCalls, 0, "warm SQLite index should not block live search on inline indexThreads");
  assert.equal(warmRes.results[0].key, "paseo:srv.recent");

  // Also test searchFleet recency intent directly
  const now = Date.parse("2026-12-18T18:00:00.000Z");
  const lexical = searchFleet(
    {
      snapshot: {
        threads: [
          { key: "paseo:old", kind: "paseo", title: "Sales video", state: "idle", lastActivityAt: "2026-11-01T10:00:00.000Z", lastAgentText: "Sales video upload" },
          { key: "paseo:new", kind: "paseo", title: "Sales video", state: "idle", lastActivityAt: "2026-12-17T10:00:00.000Z", lastAgentText: "Sales video upload" }
        ]
      }
    },
    { query: "latest sales video", natural: true, now }
  );
  assert.equal(lexical.results[0].key, "paseo:new");

  // RemoteFleetSupervisor partial peer recovery + searchCoverage when primary times out
  const remoteDir = tempDir(t, "openagi-remote-partial-");
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: (cap) => (cap === "fleet-supervisor" ? [{ nodeId: "node-bb3" }, { nodeId: "node-mac" }] : []),
      async dispatch(nodeId, _cap, _op, payload) {
        if (nodeId === "node-bb3" && payload.path === "/fleet/api/search") {
          throw new Error("Request timed out");
        }
        if (nodeId === "node-mac" && payload.path === "/fleet/api/search") {
          return {
            response: {
              status: 200,
              body: {
                query: payload.body?.query,
                results: [{ key: "paseo:mac.sales", title: "Latest Spencer sales video", state: "idle", snippet: "Rendered Spencer voice cut." }],
                total: 1
              }
            }
          };
        }
        return { response: { status: 200, body: {} }, state: { mode: "auto", questions: [], actions: [], snapshot: { threads: [] } } };
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: remoteDir });
  const partialRes = await remote.searchThreads({ query: "latest sales video" });
  assert.equal(partialRes.partial, true);
  assert.match(partialRes.warning, /node-bb3/);
  assert.deepEqual(partialRes.searchCoverage.nodesTimedOut, ["node-bb3"]);
  assert.deepEqual(partialRes.searchCoverage.nodesSucceeded, ["node-mac"]);
  assert.equal(partialRes.results[0].key, "paseo:mac.sales");
});

test("Codex P1: enriching a generic directive goal with PR story preserves owner restrictions", () => {
  const thread = {
    key: "paseo:srv_1.sess_stop",
    title: "finish work",
    workspace: "bb-website",
    lastUserText: "Stop working on this until I say otherwise",
    meta: {
      initialOwnerPrompt: "finish work",
      conversation: [
        { role: "user", text: "finish work", at: "2026-12-18T10:00:00Z" },
        { role: "user", text: "Stop working on this until I say otherwise", at: "2026-12-18T10:05:00Z" }
      ]
    }
  };
  const initialContract = deriveGoalContract(thread, { now: Date.parse("2026-12-18T10:06:00Z") });
  assert.equal(initialContract.goalSource, "generic_directive");
  assert.equal(initialContract.ownerStoppedContinuation, true);
  assert.equal(initialContract.autoContinue, false);

  const enrichedContract = deriveGoalContract(thread, {
    existingContract: initialContract,
    pr: {
      ref: "buildbetter-app/bb-website#273",
      title: "Analytics: PostHog on bbrecorder.com, conversion events",
      body: "Track conversion events across bbrecorder.com signup flows in PostHog so marketing attribution is accurate."
    },
    now: Date.parse("2026-12-18T10:10:00Z")
  });
  assert.equal(enrichedContract.goalSource, "pr_story");
  assert.match(enrichedContract.goal, /Track conversion events across bbrecorder\.com/);
  assert.equal(enrichedContract.ownerStoppedContinuation, true, "enrichment must preserve owner stop hold");
  assert.equal(enrichedContract.autoContinue, false, "enrichment must not re-enable autoContinue");
});

test("Codex P2: searchThreads bypasses implicit failover on primary so disconnected primary is reported in coverage", async (t) => {
  const remoteDir = tempDir(t, "openagi-remote-disconnected-");
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: (cap) => (cap === "fleet-supervisor" ? [{ nodeId: "node-bb3" }, { nodeId: "node-mac" }] : []),
      async dispatch(nodeId, _cap, _op, payload) {
        if (nodeId === "node-bb3") {
          throw new Error("selected node is not connected");
        }
        if (nodeId === "node-mac" && payload.path === "/fleet/api/search") {
          return {
            response: {
              status: 200,
              body: {
                query: payload.body?.query,
                results: [{ key: "paseo:mac.sales", title: "Latest Spencer sales video", state: "idle", snippet: "Rendered Spencer voice cut." }],
                total: 1
              }
            }
          };
        }
        return { response: { status: 200, body: {} }, state: { mode: "auto", questions: [], actions: [], snapshot: { threads: [] } } };
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: remoteDir });
  const res = await remote.searchThreads({ query: "latest sales video" });
  assert.deepEqual(res.searchCoverage.nodesSucceeded, ["node-mac"]);
  assert.deepEqual(res.searchCoverage.nodesFailed, ["node-bb3"]);
  assert.equal(res.partial, true);
  assert.match(res.warning, /node-bb3/);
  assert.equal(res.results[0].key, "paseo:mac.sales");
});

test("worker-only follow-through notices enqueue into pendingChatNotices and mirror once into hub devices:supervisor:main", async (t) => {
  const workerDir = tempDir(t, "openagi-ftw-worker-");
  const hubDir = tempDir(t, "openagi-ftw-hub-");
  const nowMs = Date.parse("2026-12-19T02:00:00Z");

  // Simulate worker-only BuildBot3 pairing: remote + nodeToken + workerOnly: true, NO ownerProxyToken
  fs.writeFileSync(path.join(workerDir, "node.json"), JSON.stringify({
    remote: "https://distiller.example.test",
    nodeToken: "scoped-worker-token",
    nodeEnrollmentConfirmed: true,
    workerOnly: true
  }));

  const localMsgs = [];
  const workerSup = new FleetSupervisor({
    dataDir: workerDir,
    runtime: {
      events: { emit() {} },
      agentHost: {
        store: {
          getSession: () => ({ id: "devices:supervisor:main", messages: localMsgs }),
          appendMessage: (_id, m) => { localMsgs.push(m); return { id: "devices:supervisor:main", messages: localMsgs }; }
        }
      }
    },
    now: () => nowMs,
    enableWatcher: false
  });
  t.after(() => workerSup.stop?.());

  const thread = {
    key: "paseo:bb3.sales",
    title: "Recover private sales video link",
    agentStatus: "idle",
    lastAgentAt: "2026-12-19T01:58:00Z",
    lastAgentText: "Search negative: sales-v2.1.mp4 is not present on BuildBot3.",
    prRefs: ["Spshulem/openAGI#702"],
    meta: { serverId: "bb3" }
  };
  workerSup.registerFollowThroughWatch(
    { ...thread, lastAgentAt: "2026-12-19T01:50:00Z" },
    "Check every reachable host for sales-v2.1.mp4",
    { source: "owner-message" }
  );

  // Completed owner-directed watch (with no completed FYI card) must enqueue for hub instead of dropping locally
  const outcomes = await workerSup.reconcileFollowThroughWatches({
    byKey: new Map([[thread.key, thread]]),
    items: [{ thread, classified: { state: "idle-no-pr" } }],
    started: nowMs
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, "completed");
  assert.equal(localMsgs.length, 0, "worker-only node must not write unread local copy");
  const state = workerSup.getState();
  assert.equal(state.pendingChatNotices.length, 1);
  assert.doesNotMatch(state.pendingChatNotices[0].text, /Post-send verification/);
  assert.doesNotMatch(state.pendingChatNotices[0].text, /paseo:srv_/);
  assert.match(state.pendingChatNotices[0].text, /sales-v2\.1\.mp4/);
  assert.match(state.pendingChatNotices[0].text, /Spshulem\/openAGI#702/);

  // Now simulate Distiller hub receiving that state while an owner command is pending, then after it answers
  let hubMsgs = [{ role: "user", content: "status check please", createdAt: "2026-12-19T01:59:30Z" }];
  const emitted = [];
  const hubStore = {
    getSession: () => ({ id: "devices:supervisor:main", messages: hubMsgs }),
    appendMessage: (_id, m) => {
      hubMsgs = [...hubMsgs, { ...m, createdAt: "2026-12-19T02:01:00Z" }];
      return { id: "devices:supervisor:main", messages: hubMsgs };
    }
  };
  const guard = createHubProactiveGuard({ getRecentMessages: () => hubMsgs, now: () => nowMs });
  const remote = new RemoteFleetSupervisor({
    nodeId: "node-bb3",
    dataDir: hubDir,
    runtime: {
      events: { emit: (ev, data) => emitted.push({ ev, data }) },
      agentHost: { store: hubStore },
      hubProactiveGuard: guard,
      nodeCapabilities: {
        list: () => [{ nodeId: "node-bb3" }],
        dispatch: async () => ({
          response: { status: 200, body: { stateInEnvelope: true } },
          state
        })
      }
    }
  });

  // First refresh defers because owner command is pending — must NOT mark delivered
  await remote.request("GET", "/fleet/api/state");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hubMsgs.length, 1, "deferred while owner command is pending");
  assert.equal(remote.deliveredChatNoticeIds.length, 0);

  // Owner command gets answered; next refresh delivers exactly once
  hubMsgs = [...hubMsgs, { role: "assistant", content: "On it.", createdAt: "2026-12-19T02:00:05Z" }];
  await remote.request("GET", "/fleet/api/state");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hubMsgs.length, 3);
  assert.doesNotMatch(hubMsgs[2].content ?? hubMsgs[2].text, /Post-send verification/);
  assert.match(hubMsgs[2].content ?? hubMsgs[2].text, /sales-v2\.1\.mp4/);
  assert.equal(remote.deliveredChatNoticeIds.length, 1);
  assert.ok(emitted.some((e) => e.ev === "conversation.updated"));

  // Repeat poll must not duplicate message
  await remote.request("GET", "/fleet/api/state");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hubMsgs.length, 3);

  // Restarted RemoteFleetSupervisor loads persisted delivered IDs and does not replay
  const remoteRestarted = new RemoteFleetSupervisor({
    nodeId: "node-bb3",
    dataDir: hubDir,
    runtime: { events: { emit() {} }, agentHost: { store: hubStore }, hubProactiveGuard: guard }
  });
  remoteRestarted.mirrorPendingChatNotices(state.pendingChatNotices);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hubMsgs.length, 3);
});

test("follow_through_verification passes rewriteOnly=true and alreadyAgentReviewed=false on hub for human rewriting", async (t) => {
  const dir = tempDir(t, "openagi-ftw-no-suppress-");
  let capturedArgs = null;
  let msgs = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: {
      events: { emit() {} },
      agentHost: {
        store: {
          getSession: () => ({ id: "devices:supervisor:main", messages: msgs }),
          appendMessage: (_id, m) => { msgs.push(m); return { id: "devices:supervisor:main", messages: msgs }; }
        }
      },
      hubProactiveGuard: {
        async evaluate(args) {
          capturedArgs = args;
          const ok = await args.persist(args.text, { agentReviewed: args.alreadyAgentReviewed });
          return { send: true, agentReviewed: args.alreadyAgentReviewed, ...ok };
        }
      }
    },
    enableWatcher: false
  });
  t.after(() => sup.stop?.());

  const res = await sup.postSupervisorChatUpdate("**Test — done**\n\nAll checks passed.", {
    metadata: { kind: "follow_through_verification", threadKey: "paseo:srv.t1", outcome: "completed" }
  });
  assert.equal(res.posted, true);
  assert.equal(capturedArgs.alreadyAgentReviewed, false, "follow-through reports should flow through rewriteOnly humanization on the hub");
  assert.equal(capturedArgs.rewriteOnly, true, "follow-through reports must never be suppressed by the hub LLM judge");
  assert.equal(msgs.length, 1);
});
