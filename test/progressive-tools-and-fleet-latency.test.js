import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PROGRESSIVE_CORE_TOOL_NAMES, ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { auditOpenPrs } from "../src/fleet/pr-audit.js";

function tempDir(t, prefix = "openagi-prog-speed-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("progressive tool mode shrinks large registries to core set while search_tools + run_tool enforce all gates", async (t) => {
  const prevFlag = process.env.OPENAGI_PROGRESSIVE_TOOLS;
  process.env.OPENAGI_PROGRESSIVE_TOOLS = "1";
  t.after(() => {
    if (prevFlag === undefined) delete process.env.OPENAGI_PROGRESSIVE_TOOLS;
    else process.env.OPENAGI_PROGRESSIVE_TOOLS = prevFlag;
  });

  const reg = new ToolRegistry();
  registerCoreTools(reg, {});
  reg.register({ name: "fleet_search", source: "fleet", sideEffects: false, description: "Search fleet", handler: async () => ({ ok: true }) });
  reg.register({ name: "fleet_read_chat", source: "fleet", sideEffects: false, description: "Read chat", handler: async () => ({ ok: true }) });
  reg.register({
    name: "custom_posthog_funnel",
    source: "mcp",
    sideEffects: false,
    metadata: { server: "posthog" },
    description: "Inspect PostHog signup conversion funnel events",
    handler: async (args) => ({ funnel: args.name ?? "signup" })
  });
  reg.register({
    name: "custom_destructive_reset",
    source: "core",
    sideEffects: true,
    needsConfirmation: true,
    description: "Reset staging database",
    handler: async () => ({ reset: true })
  });
  for (let i = 0; i < 45; i += 1) {
    reg.register({
      name: `extra_tool_${i}`,
      source: "core",
      sideEffects: false,
      description: `Extra tool ${i}`,
      handler: async () => ({ i })
    });
  }

  const advertised = reg.toOpenAITools().map((x) => x.name);
  assert.ok(advertised.length <= PROGRESSIVE_CORE_TOOL_NAMES.size, `expected <= ${PROGRESSIVE_CORE_TOOL_NAMES.size}, got ${advertised.length}`);
  assert.ok(advertised.includes("search_tools"));
  assert.ok(advertised.includes("run_tool"));
  assert.ok(advertised.includes("fleet_search"));
  assert.ok(!advertised.includes("custom_posthog_funnel"));

  const found = await reg.invoke("search_tools", { query: "posthog funnel" }, {});
  assert.equal(found.ok, true);
  assert.equal(found.result.matches[0].name, "custom_posthog_funnel");

  const ran = await reg.invoke("run_tool", { name: "custom_posthog_funnel", args: { name: "bbrecorder" } }, {});
  assert.equal(ran.ok, true);
  assert.equal(ran.result.funnel, "bbrecorder");

  // Recursive run_tool is refused
  const recursive = await reg.invoke("run_tool", { name: "run_tool", args: {} }, {});
  assert.equal(recursive.ok, false);

  // __allowedTools enforced through run_tool
  const blockedAllow = await reg.invoke("run_tool", { name: "custom_posthog_funnel", args: {} }, { __allowedTools: ["run_tool", "search_tools"] });
  assert.equal(blockedAllow.ok, true);
  assert.equal(blockedAllow.result.ok, false);
  assert.match(blockedAllow.result.error, /bounded scope/i);

  // read-only scrutiny enforced through run_tool
  const blockedRo = await reg.invoke("run_tool", { name: "custom_destructive_reset", args: {} }, { __scrutinyPolicy: "read-only" });
  assert.equal(blockedRo.ok, true);
  assert.equal(blockedRo.result.ok, false);
  assert.match(blockedRo.result.error, /read-only/i);
});

test("RemoteFleetSupervisor.readChatTranscript and threadDetail fall back to snapshot cleanly on timeout", async (t) => {
  const dir = tempDir(t);
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: (cap) => (cap === "fleet-supervisor" ? [{ nodeId: "node-bb3" }, { nodeId: "node-peer-1" }, { nodeId: "node-peer-2" }] : []),
      async dispatch(nodeId) {
        if (nodeId === "node-bb3") throw new Error("Request timed out");
        throw new Error("Request timed out");
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: dir });
  remote.state = {
    mode: "auto",
    questions: [],
    actions: [],
    snapshot: {
      at: "2026-12-18T19:00:00Z",
      threads: [
        {
          key: "paseo:srv_1.sales",
          kind: "paseo",
          title: "Sales video render",
          workspace: "ads",
          state: "idle",
          lastUserText: "Find the latest sales video",
          lastAgentText: "Rendered cut awaiting review."
        }
      ]
    }
  };

  const transcript = await remote.readChatTranscript({ key: "paseo:srv_1.sales", limit: 10 });
  assert.equal(transcript.source, "snapshot-fallback");
  assert.equal(transcript.partial, true);
  assert.equal(transcript.messages.length, 2);

  const detail = await remote.threadDetail("paseo:srv_1.sales", { limit: 10 });
  assert.equal(detail.key, "paseo:srv_1.sales");
  assert.equal(detail.partial, true);
});

test("auditOpenPrs serves stale cache immediately and falls back to lastPrs on cold GitHub timeout", async () => {
  const now = Date.parse("2026-12-18T19:00:00Z");
  const supervisor = {
    _prAuditCache: new Map(),
    lastPrs: new Map([
      ["buildbetter-app/bb-website#335", {
        ref: "buildbetter-app/bb-website#335",
        repo: "buildbetter-app/bb-website",
        number: 335,
        title: "Add Google One Tap sign-up prompt",
        state: "OPEN",
        updatedAt: "2026-12-18T18:00:00Z"
      }]
    ]),
    lastThreads: new Map(),
    getState: () => ({ snapshot: { threads: [] }, questions: [] })
  };

  // Seed a 10-minute-old cache entry (>5m TTL, <30m stale max)
  const key = JSON.stringify({ scope: "mine", repo: null, org: null, author: null });
  supervisor._prAuditCache.set(key, {
    fetchedAt: now - 10 * 60_000,
    prs: [{
      ref: "buildbetter-app/bb-website#273",
      repo: "buildbetter-app/bb-website",
      number: 273,
      title: "PostHog on bbrecorder.com",
      url: "https://github.com/buildbetter-app/bb-website/pull/273",
      author: "spencer",
      isDraft: false,
      headRef: "spencer/analytics-tracking",
      mergeable: "MERGEABLE",
      mergeState: "BLOCKED",
      reviewDecision: "REVIEW_REQUIRED",
      ciState: "SUCCESS",
      unresolvedThreads: 0,
      changedFiles: 9,
      updatedAt: "2026-12-18T18:00:00Z",
      ageDays: 2
    }],
    incomplete: false
  });

  const staleRes = await auditOpenPrs(supervisor, {
    scope: "mine",
    now,
    run: async () => { throw new Error("timed out"); }
  });
  assert.equal(staleRes.cached, true);
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.prs[0].number, 273);

  // Cold cache + GitHub timeout -> fleet-cache fallback instead of 503 throw
  const coldSup = {
    _prAuditCache: new Map(),
    lastPrs: supervisor.lastPrs,
    lastThreads: new Map(),
    getState: () => ({ snapshot: { threads: [] }, questions: [] })
  };
  const fallbackRes = await auditOpenPrs(coldSup, {
    scope: "repo",
    repo: "buildbetter-app/bb-website",
    now,
    run: async () => { throw new Error("Request timed out"); }
  });
  assert.equal(fallbackRes.partial, true);
  assert.equal(fallbackRes.source, "fleet-cache");
  assert.equal(fallbackRes.prs[0].number, 335);
});

test("RemoteFleetSupervisor.getRequestsFast forwards fast=true and project, caches reads, and clears cache on updateRequestStatus", async (t) => {
  const dir = tempDir(t);
  let fastCalls = 0;
  let fullCalls = 0;
  const workerSup = {
    getState: () => ({ mode: "auto", questions: [], actions: [], snapshot: { threads: [] } }),
    getRequestsFast(args) {
      fastCalls += 1;
      return {
        at: "2026-12-18T22:00:00Z",
        windowDays: args.windowDays,
        counts: { total: 1, open: 1 },
        items: [{ id: "req_1", project: args.project ?? "OpenAGI", stage: "waiting_on_you", status: "open" }]
      };
    },
    getRequests() {
      fullCalls += 1;
      throw new Error("fast=true must not hit full getRequests path");
    },
    updateRequestStatus(id, body) {
      return { ok: true, id, status: body.status };
    }
  };
  const cap = createFleetCapability(workerSup);
  let dispatches = 0;
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: () => [{ nodeId: "node-bb3" }],
      async dispatch(nodeId, capability, op, payload) {
        assert.equal(nodeId, "node-bb3");
        dispatches += 1;
        return cap.invoke(op, payload);
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: dir });

  // Hosted route invokes supervisor.getRequestsFast without hitting requestInventory
  const hostedRoute = createFleetRoute({ supervisor: remote, runtime: {} });
  const r1 = await hostedRoute("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests?limit=10&project=BuildBetter&windowDays=30"), async () => ({}));
  assert.equal(r1.status, 200);
  assert.equal(r1.body.items[0].project, "BuildBetter");
  assert.equal(fastCalls, 1);
  assert.equal(fullCalls, 0);
  assert.equal(dispatches, 1);

  // Second read within fresh TTL returns cached value with no new dispatch
  const r2 = await remote.getRequests({ limit: 10, project: "BuildBetter", windowDays: 30 });
  assert.equal(r2.items[0].project, "BuildBetter");
  assert.equal(dispatches, 1);

  // Status update clears cache so subsequent read fetches fresh
  await remote.updateRequestStatus("req_1", { status: "done" });
  assert.equal(dispatches, 2);
  await remote.getRequestsFast({ limit: 10, project: "BuildBetter", windowDays: 30 });
  assert.equal(dispatches, 3);
  assert.equal(fastCalls, 2);
});

test("RemoteFleetSupervisor.auditOpenPrs caches with SWR/error fallback and GET /fleet/api/prs/audit maps timeouts to 503", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  let shouldFail = false;
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: () => [{ nodeId: "node-bb3" }],
      async dispatch() {
        calls += 1;
        if (shouldFail) throw new Error("Request timed out");
        return {
          lightweight: true,
          response: {
            status: 200,
            body: { prs: [{ ref: "buildbetter-app/bb-website#335", number: 335 }], cached: false }
          }
        };
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: dir });

  // First cold fetch populates cache
  const first = await remote.auditOpenPrs({ scope: "mine", query: "bb-website", limit: 10 });
  assert.equal(first.prs[0].number, 335);
  assert.equal(calls, 1);

  // Fresh cache hit skips dispatch
  const second = await remote.auditOpenPrs({ scope: "mine", query: "bb-website", limit: 10 });
  assert.equal(second.cached, true);
  assert.equal(calls, 1);

  // refresh: true bypasses fresh cache and falls back to cached body on timeout
  shouldFail = true;
  const refreshedFallback = await remote.auditOpenPrs({ scope: "mine", query: "bb-website", limit: 10, refresh: true });
  assert.equal(calls, 2);
  assert.equal(refreshedFallback.cached, true);
  assert.equal(refreshedFallback.stale, true);
  assert.equal(refreshedFallback.prs[0].number, 335);

  // GET /fleet/api/prs/audit classifies remote timeout / did-not-answer errors as 503, not 400
  const timeoutRoute = createFleetRoute({
    supervisor: {
      getState: () => ({ mode: "auto", questions: [], actions: [], snapshot: { threads: [] } }),
      auditOpenPrs: async () => {
        throw Object.assign(new Error("The fleet computer took the request but did not answer in time; it may still have run."), {
          timedOut: true,
          kind: "uncertain"
        });
      }
    }
  });
  const errRes = await timeoutRoute("GET", "/fleet/api/prs/audit", new URL("http://127.0.0.1/fleet/api/prs/audit?query=bb-website"), async () => ({}));
  assert.equal(errRes.status, 503);
});

test("RemoteFleetSupervisor.threadDetail short-circuits via Promise.any and uses owner affinity learned from searchThreads", async (t) => {
  const dir = tempDir(t);
  const dispatchOrder = [];
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: (cap) => (cap === "fleet-supervisor" ? [{ nodeId: "node-bb3" }, { nodeId: "node-fast" }, { nodeId: "node-hang" }] : []),
      async dispatch(nodeId, _cap, _op, payload) {
        dispatchOrder.push(`${nodeId}:${payload.path}`);
        if (payload.path === "/fleet/api/search") {
          if (nodeId === "node-fast") {
            return {
              lightweight: true,
              response: {
                status: 200,
                body: { results: [{ key: "paseo:srv_mac1.chat-a", title: "Sales video cut", lastActivityAt: "2026-12-18T21:00:00Z" }] }
              }
            };
          }
          if (nodeId === "node-hang") {
            await new Promise((r) => setTimeout(r, 1500));
            throw new Error("timed out");
          }
          return { lightweight: true, response: { status: 200, body: { results: [] } } };
        }
        if (payload.path.startsWith("/fleet/api/threads/")) {
          if (nodeId === "node-bb3") {
            return { lightweight: true, response: { status: 404, body: { error: "not found" } } };
          }
          if (nodeId === "node-hang") {
            await new Promise((r) => setTimeout(r, 2000));
            throw new Error("timed out");
          }
          if (nodeId === "node-fast") {
            return {
              lightweight: true,
              response: {
                status: 200,
                body: { thread: { key: decodeURIComponent(payload.path.split("/").pop()), title: "Fast peer thread" } }
              }
            };
          }
        }
        throw new Error(`unexpected ${nodeId} ${payload.path}`);
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: dir });

  // First, direct Promise.any lookup for an uncached key returns immediately without waiting for node-hang
  const t0 = Date.now();
  const cold = await remote.threadDetail("paseo:srv_other.chat-1");
  const coldMs = Date.now() - t0;
  assert.equal(cold.title, "Fast peer thread");
  assert.ok(coldMs < 900, `expected Promise.any short-circuit <900ms, got ${coldMs}ms`);

  // Sibling Paseo thread on srv_other hits node-fast directly via prefix affinity (skips node-bb3 404)
  dispatchOrder.length = 0;
  const sibling = await remote.threadDetail("paseo:srv_other.chat-2");
  assert.equal(sibling.key, "paseo:srv_other.chat-2");
  assert.deepEqual(dispatchOrder, ["node-fast:/fleet/api/threads/paseo%3Asrv_other.chat-2"]);

  // searchThreads records owner affinity for returned peer keys so threadDetail goes straight to node-fast
  await remote.searchThreads({ query: "sales video", limit: 5 });
  dispatchOrder.length = 0;
  const fromSearch = await remote.threadDetail("paseo:srv_mac1.chat-a");
  assert.equal(fromSearch.key, "paseo:srv_mac1.chat-a");
  assert.deepEqual(dispatchOrder, ["node-fast:/fleet/api/threads/paseo%3Asrv_mac1.chat-a"]);
});

test("FleetSupervisor.threadDetail resolves single row and matching questions without calling getState()", (t) => {
  const dir = tempDir(t, "openagi-fast-detail-");
  const nowMs = Date.parse("2026-12-19T04:00:00Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    now: () => nowMs,
    enableWatcher: false
  });
  t.after(() => sup.stop?.());

  const targetKey = "paseo:srv_1.target";
  sup.store.recordSnapshot({
    at: "2026-12-19T03:59:00Z",
    counts: { total: 2 },
    threads: [
      { key: targetKey, kind: "paseo", title: "Target chat", workspace: "openAGI", state: "idle", lastAgentText: "Done checking." },
      { key: "paseo:srv_1.other", kind: "paseo", title: "Other chat", workspace: "openAGI", state: "idle" }
    ]
  });
  sup.store.upsertQuestion({
    dedupeKey: `ask:${targetKey}`,
    kind: "agent-ask",
    threadKey: targetKey,
    title: "Approve push?",
    options: ["Yes", "No"]
  });
  sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv_1.other",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.other",
    title: "Unrelated question",
    options: ["Yes", "No"]
  });

  // Spy/throw on getState() to prove threadDetail never triggers a full rebuild
  sup.getState = () => {
    throw new Error("threadDetail must not call getState()");
  };

  const detail = sup.threadDetail(targetKey);
  assert.ok(detail);
  assert.equal(detail.key, targetKey);
  assert.equal(detail.title, "Target chat");
  assert.equal(detail.questions.length, 1);
  assert.equal(detail.questions[0].title, "Approve push?");
  assert.equal(detail.scannedAt, "2026-12-19T03:59:00Z");
});

test("FleetSupervisor.getState memoizes within 2.5s and invalidates on store mutation or TTL expiry", (t) => {
  const dir = tempDir(t, "openagi-state-cache-");
  let nowMs = Date.parse("2026-12-19T04:00:00Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    deps: { now: () => nowMs },
    enableWatcher: false
  });
  t.after(() => sup.stop?.());
  sup._enableStateCache = true;

  let buildCount = 0;
  const origLiveSnapshot = sup.liveSnapshot.bind(sup);
  sup.liveSnapshot = (...args) => {
    buildCount += 1;
    return origLiveSnapshot(...args);
  };

  const s1 = sup.getState();
  const s2 = sup.getState();
  assert.equal(s1, s2, "second read within 2.5s returns memoized state object");
  assert.equal(buildCount, 1);

  // Store mutation bumps mutationVersion and invalidates immediately
  sup.store.upsertQuestion({
    dedupeKey: "ask:cache-bust",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.bust",
    title: "Cache bust?",
    options: ["Yes", "No"]
  });
  const s3 = sup.getState();
  assert.notEqual(s3, s1);
  assert.equal(buildCount, 2);

  // TTL expiration (> 2.5s) invalidates cache
  nowMs += 2_600;
  const s4 = sup.getState();
  assert.notEqual(s4, s3);
  assert.equal(buildCount, 3);
});
