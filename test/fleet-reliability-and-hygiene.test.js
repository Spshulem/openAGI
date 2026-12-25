import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listWorkspaces } from "../src/fleet/coordinator.js";
import { isNonSubstantiveCapturedNoise } from "../src/fleet/requests-ledger.js";
import { HandoffWatchStore, MAX_ACTIVE_WATCH_AGE_MS } from "../src/fleet/handoff-watch.js";
import { normalizeAskBody } from "../src/fleet/supervisor.js";
import { FleetStore, OWNER_DECISION_TTL_MS } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { GoalContractStore, STALE_ACTIVE_CONTRACT_AGE_MS } from "../src/fleet/goal-contract.js";
import { ActiveWorkManager, resolveCanonicalProjectName } from "../src/fleet/active-work.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";

test("listWorkspaces falls back to cached threads when live inventory times out", async () => {
  const cachedThread = {
    key: "paseo:srv_1.ag_1",
    kind: "paseo",
    id: "ag_1",
    title: "Existing session",
    workspace: "openAGI",
    cwd: "/home/dev/openAGI",
    agentStatus: "idle",
    live: true,
    archived: false,
    meta: { serverId: "srv_1" }
  };
  let recordedErr = null;
  const sup = {
    config: { paseo: { enabled: true, timeoutMs: 200 } },
    knownThreads: new Map([[cachedThread.key, cachedThread]]),
    lastThreads: new Map(),
    getState: () => ({ cards: [] }),
    noteSourceError: (source, err, during) => { recordedErr = { source, msg: String(err?.message ?? err), during }; }
  };
  const res = await listWorkspaces(sup, {
    live: true,
    liveTimeoutMs: 40,
    factory: () => ({
      connect: async () => new Promise(() => {}),
      close: async () => {}
    })
  });
  assert.ok(recordedErr, "expected timeout source error to be recorded");
  assert.equal(recordedErr.during, "workspaces");
  assert.ok(Array.isArray(res.workspaces) && res.workspaces.length >= 1, "expected cached workspace fallback");
});

test("isNonSubstantiveCapturedNoise filters system upgrade, cutoff, and bare status prompts", () => {
  const noise = [
    "Your session was upgraded to claude-opus-5-6 and restarted cleanly. Check your context.",
    "Your response above was cut off mid-stream. Resume directly from where it stopped.",
    "Your previous turn exited with code 143 during the upgrade.",
    "Whats left or next",
    "What's the status?",
    "Yes finish the work",
    "How come it’s stopping also updating your model to 5.5"
  ];
  for (const s of noise) {
    assert.equal(isNonSubstantiveCapturedNoise(s), true, `expected noise: ${s}`);
  }
  const real = [
    "Build an Analytics view in OpenAGI (Supervisor) that tracks PRs, tokens, and decisions",
    "Before we publish any short or ad, give me Tailscale-safe preview links first"
  ];
  for (const s of real) {
    assert.equal(isNonSubstantiveCapturedNoise(s), false, `expected real request: ${s}`);
  }
});

test("HandoffWatchStore auto-expires awaiting_reply watches older than 48h", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-watch-expire-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-24T12:00:00Z");
  const store = new HandoffWatchStore({ dir, now: () => now });
  const wOld = store.register({ threadKey: "paseo:srv_1.old", ownerGoal: "old watch", now: now - MAX_ACTIVE_WATCH_AGE_MS - 60_000 });
  const wNew = store.register({ threadKey: "paseo:srv_1.new", ownerGoal: "fresh watch", now: now - 3600_000 });
  const active = store.listActive();
  assert.deepEqual(active.map((w) => w.id), [wNew.id]);
  const expiredOld = store.get(wOld.id);
  assert.equal(expiredOld.status, "expired");
  assert.match(expiredOld.closedReason, /48h/);
});

test("normalizeAskBody replaces empty or 'Needs you:' stub bodies with meaningful fallback context", () => {
  assert.equal(
    normalizeAskBody("…Needs you:", "PR #9537 asks whether to delete 14 stale migration folders from the staging bucket."),
    "PR #9537 asks whether to delete 14 stale migration folders from the staging bucket."
  );
  assert.equal(
    normalizeAskBody("Short", "Full context describing what changed and the exact decision needed from Spencer."),
    "Full context describing what changed and the exact decision needed from Spencer."
  );
  assert.equal(
    normalizeAskBody("CI is green on #479 with 0 unresolved threads. Ready to merge when you confirm.", "ignored"),
    "CI is green on #479 with 0 unresolved threads. Ready to merge when you confirm."
  );
});

test("fleet_act_card runs op=open_chat without demanding owner confirmation", async () => {
  const registry = new ToolRegistry();
  let calledWith = null;
  const supervisor = {
    getState: () => ({
      cards: [{
        id: "card_1",
        headline: "OpenAGI training: restore Mac SSH connection",
        threadKey: "paseo:srv_1.ag_1",
        primaryAction: { op: "open_chat", label: "Open thread" }
      }],
      questions: []
    }),
    actCard: async (cardId, opts) => {
      calledWith = { cardId, op: opts.op };
      return { status: "opened", ok: true };
    }
  };
  registerFleetTools(registry, supervisor);
  const res = await registry.invoke("fleet_act_card", { cardId: "card_1", op: "open_chat" }, { agentId: "main" });
  assert.equal(res.ok, true);
  assert.deepEqual(calledWith, { cardId: "card_1", op: "open_chat" });
});

test("FleetStore.upsertQuestion persists needsYou=false on insert and update for completed questions", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-store-ny-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FleetStore({ dir });
  const q1 = store.upsertQuestion({
    dedupeKey: "completed:paseo:srv_1.a:1",
    kind: "completed",
    threadKey: "paseo:srv_1.a",
    title: "PR sweep finished",
    body: "All checks green, nothing else needed.",
    options: [],
    needsYou: false
  });
  assert.equal(q1.needsYou, false);
  const stored1 = store.state.questions.find((q) => q.id === q1.id);
  assert.equal(stored1.needsYou, false);

  // Also persists when updating an existing question that previously omitted needsYou.
  const q2 = store.upsertQuestion({
    dedupeKey: "completed:paseo:srv_1.b:1",
    kind: "completed",
    threadKey: "paseo:srv_1.b",
    title: "Audit finished",
    body: "No blockers.",
    options: []
  });
  assert.equal(q2.needsYou, undefined);
  const q2Updated = store.upsertQuestion({
    dedupeKey: "completed:paseo:srv_1.b:1",
    kind: "completed",
    threadKey: "paseo:srv_1.b",
    title: "Audit finished",
    body: "No blockers.",
    options: [],
    needsYou: false
  });
  assert.equal(q2Updated.needsYou, false);
});

test("HandoffWatchStore expires watches >48h since sentAt/createdAt even if updatedAt was refreshed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-watch-sentat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-24T15:00:00Z");
  const store = new HandoffWatchStore({ dir, now: () => now });
  const w = store.register({
    threadKey: "paseo:srv_1.bumped",
    ownerGoal: "old sent watch",
    now: now - MAX_ACTIVE_WATCH_AGE_MS - 3600_000
  });
  // Simulate a periodic update() bumping updatedAt without completing.
  store.update(w.id, { stallNudges: 1 }, now - 60_000);
  // Reloading constructor should immediately expire it based on sentAt/createdAt.
  const reloaded = new HandoffWatchStore({ dir, now: () => now });
  assert.equal(reloaded.listActive().length, 0);
  assert.equal(reloaded.get(w.id).status, "expired");
});

test("GoalContractStore removes archived contracts, prunes stale contracts ignoring updatedAt, and caps active contracts at 300", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-gc-prune-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-24T15:00:00Z");
  const store = new GoalContractStore({ dir, now: () => now });

  // 1. syncThread deletes existing contract when thread becomes archived.
  const t1 = { key: "paseo:srv_1.arch", title: "Archived goal", lastOwnerText: "Ship it", archived: false };
  store.syncThread(t1);
  assert.ok(store.get(t1.key));
  store.syncThread({ ...t1, archived: true });
  assert.equal(store.get(t1.key), null);

  // 2. pruneStale ignores scan-refreshed updatedAt and uses lastOwnerTurnAtMs/createdAt.
  store.state.contracts["paseo:srv_1.stale"] = {
    threadKey: "paseo:srv_1.stale",
    status: "active",
    lastOwnerTurnAtMs: now - STALE_ACTIVE_CONTRACT_AGE_MS - 60_000,
    updatedAt: new Date(now).toISOString(),
    createdAt: new Date(now - STALE_ACTIVE_CONTRACT_AGE_MS - 120_000).toISOString()
  };
  store.state.contracts["paseo:srv_1.missing_merged"] = {
    threadKey: "paseo:srv_1.missing_merged",
    status: "active",
    lastOwnerTurnAtMs: now - 3600_000,
    lastKnownPrState: "MERGED",
    updatedAt: new Date(now).toISOString(),
    createdAt: new Date(now - 3600_000).toISOString()
  };
  store.state.contracts["paseo:srv_1.live"] = {
    threadKey: "paseo:srv_1.live",
    status: "active",
    lastOwnerTurnAtMs: now - STALE_ACTIVE_CONTRACT_AGE_MS - 60_000,
    updatedAt: new Date(now).toISOString(),
    createdAt: new Date(now - STALE_ACTIVE_CONTRACT_AGE_MS - 120_000).toISOString()
  };
  const pruned = store.pruneStale({ liveThreadKeys: new Set(["paseo:srv_1.live"]), nowMs: now });
  assert.equal(pruned, 2);
  assert.equal(store.get("paseo:srv_1.stale"), null);
  assert.equal(store.get("paseo:srv_1.missing_merged"), null);
  assert.ok(store.get("paseo:srv_1.live"));

  // 3. _save caps active contracts at 300 while keeping blocked_on_owner/awaiting_owner_gate ahead of active.
  store.state.contracts = {};
  for (let i = 0; i < 320; i += 1) {
    const key = `paseo:srv_1.k${i}`;
    store.state.contracts[key] = {
      threadKey: key,
      status: i === 0 ? "blocked_on_owner" : (i === 1 ? "awaiting_owner_gate" : "active"),
      lastOwnerTurnAtMs: now - (320 - i) * 60_000,
      updatedAt: new Date(now - (320 - i) * 60_000).toISOString(),
      createdAt: new Date(now - (320 - i) * 60_000).toISOString()
    };
  }
  store._save();
  assert.equal(Object.keys(store.state.contracts).length, 300);
  assert.ok(store.get("paseo:srv_1.k0"), "blocked_on_owner should be preserved");
  assert.ok(store.get("paseo:srv_1.k1"), "awaiting_owner_gate should be preserved");
  assert.equal(store.get("paseo:srv_1.k2"), null, "oldest active should be evicted");
  assert.ok(store.get("paseo:srv_1.k319"), "newest active should be kept");
});

test("resolveCanonicalProjectName matches existing project casing and ActiveWorkManager.archiveSettled archives old done items", (t) => {
  assert.equal(resolveCanonicalProjectName("buildbetter", {}, ["BuildBetter", "openAGI"]), "BuildBetter");
  assert.equal(resolveCanonicalProjectName("OPEN-AGI", {}, ["BuildBetter", "openAGI"]), "openAGI");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-aw-settle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-24T15:00:00Z");
  const aw = new ActiveWorkManager({ dir, now: () => now });
  aw.state.items = [
    { id: "old_done", state: "done", archivedAt: null, updatedAt: new Date(now - 8 * 86400_000).toISOString() },
    { id: "fresh_done", state: "done", archivedAt: null, updatedAt: new Date(now - 2 * 86400_000).toISOString() },
    { id: "old_active", state: "active", archivedAt: null, updatedAt: new Date(now - 30 * 86400_000).toISOString() }
  ];
  const archived = aw.archiveSettled({ nowMs: now });
  assert.equal(archived, 1);
  assert.ok(aw.state.items.find((i) => i.id === "old_done").archivedAt);
  assert.equal(aw.state.items.find((i) => i.id === "fresh_done").archivedAt, null);
  assert.equal(aw.state.items.find((i) => i.id === "old_active").archivedAt, null);
});

test("FleetStore respects configured ownerDecisionTtlMs (7d) while deliver expires in 24h and completed in 2h", (t) => {
  const cfg = resolveFleetConfig({ OPENAGI_FLEET_OWNER_DECISION_TTL_HOURS: "168" });
  assert.equal(cfg.limits.ownerDecisionTtlMs, OWNER_DECISION_TTL_MS);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-store-ttl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-24T12:00:00Z");
  const HOUR = 3600_000;
  const store = new FleetStore({ dir, now: () => now, limits: { ownerDecisionTtlMs: cfg.limits.ownerDecisionTtlMs } });
  const kinds = ["agent-ask", "agent-card", "owner-step", "prompt", "ready"];
  const created = kinds.map((kind) => store.upsertQuestion({ dedupeKey: `k:${kind}`, kind, threadKey: `paseo:${kind}`, title: kind }));
  const deliver = store.upsertQuestion({ dedupeKey: "k:deliver", kind: "deliver", title: "deliver" });
  const completed = store.upsertQuestion({ dedupeKey: "k:completed", kind: "completed", title: "completed", needsYou: false });

  now += 3 * HOUR;
  assert.equal(store.question(completed.id).status, "expired");
  assert.equal(store.question(deliver.id).status, "open");

  now += 22 * HOUR; // 25h total
  store.takeExpired();
  assert.equal(store.question(deliver.id).status, "expired", "deliver expires after 24h");
  for (const q of created) {
    assert.equal(store.question(q.id).status, "open", `${q.kind} should stay open past 24h`);
  }

  now += OWNER_DECISION_TTL_MS;
  store.takeExpired();
  for (const q of created) {
    assert.equal(store.question(q.id).status, "expired", `${q.kind} expires after 7d`);
  }
});

test("FleetSupervisor.getRequestsFast caches the full unfiltered 90-day result across narrow calls", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-req-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-24T12:00:00Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    now: () => now,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } }
  });
  let reconcileCalls = 0;
  Object.defineProperty(sup, "requestsLedger", {
    configurable: true,
    value: {
      reconcile: (opts) => {
        reconcileCalls += 1;
        assert.equal(opts.statusFilter, null);
        assert.equal(opts.projectFilter, null);
        assert.equal(opts.windowDays, 90);
        return {
          at: new Date(now).toISOString(),
          items: [
            { id: "r1", stage: "waiting_on_you", status: "blocked", project: "BuildBetter", createdAt: new Date(now - 2 * 86400_000).toISOString() },
            { id: "r2", stage: "done", status: "done", project: "openAGI", createdAt: new Date(now - 40 * 86400_000).toISOString() }
          ]
        };
      }
    }
  });
  sup.getState = () => ({ questions: [], cards: [] });
  sup.getPortfolio = () => ({ projects: [] });
  const narrow = sup.getRequestsFast({ status: "blocked", project: "BuildBetter", windowDays: 14 });
  assert.equal(reconcileCalls, 1);
  assert.equal(narrow.items.length, 1);
  assert.equal(narrow.items[0].id, "r1");
  const wide = sup.getRequestsFast({ windowDays: 90 });
  assert.equal(reconcileCalls, 1, "subsequent 90d unfiltered call must hit cache");
  assert.equal(wide.items.length, 2);
});

test("FleetSupervisor.getHierarchy caches within 20s and bypasses cache on refresh=true", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-hier-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-25T01:00:00Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    now: () => now,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } }
  });
  const [h1, h2] = await Promise.all([sup.getHierarchy({ limit: 40 }), sup.getHierarchy({ limit: 40 })]);
  assert.ok(h1 && typeof h1 === "object");
  assert.equal(h1, h2, "concurrent calls share one cached hierarchy");
  assert.equal(sup._hierarchyCache.size, 1);
  now += 10_000;
  const h3 = await sup.getHierarchy({ limit: 40 });
  assert.equal(h3, h1, "cached hierarchy returned within 20s");
  sup.upsertProject({ name: "TestProj" });
  assert.equal(sup._hierarchyCache.size, 0, "project mutation clears hierarchy cache");
  const h4 = await sup.getHierarchy({ limit: 40, refresh: true });
  assert.notEqual(h4, h1, "refresh=true bypasses cache");
});

test("RemoteFleetSupervisor.getHierarchy and getActiveWork dedupe, fall back on error, and invalidate on mutations", async () => {
  let hierCalls = 0;
  let awCalls = 0;
  let failReads = false;
  let releaseHier;
  const hierGate = new Promise((r) => { releaseHier = r; });
  let releaseAw;
  const awGate = new Promise((r) => { releaseAw = r; });

  const remote = new RemoteFleetSupervisor({
    baseUrl: "http://127.0.0.1:43210",
    authToken: "test-token",
    nodeId: "node_test"
  });
  remote.request = async (method, reqPath) => {
    if (method === "GET" && reqPath === "/fleet/api/hierarchy") {
      hierCalls += 1;
      if (hierCalls === 1) await hierGate;
      if (failReads) throw new Error("timeout");
      return { projects: [{ name: "openAGI" }] };
    }
    if (method === "GET" && reqPath === "/fleet/api/active-work") {
      awCalls += 1;
      if (awCalls === 1) await awGate;
      if (failReads) throw new Error("timeout");
      return { items: [{ id: "tw_1" }] };
    }
    if (method === "POST" && reqPath === "/fleet/api/active-work") {
      return { ok: true, id: "tw_2" };
    }
    if (method === "POST" && reqPath.endsWith("/act")) {
      return { result: { ok: true } };
    }
    throw new Error(`unexpected ${method} ${reqPath}`);
  };

  const hp1 = remote.getHierarchy({ limit: 40 });
  const hp2 = remote.getHierarchy({ limit: 40 });
  assert.equal(hierCalls, 1);
  releaseHier();
  const [hr1, hr2] = await Promise.all([hp1, hp2]);
  assert.equal(hr1.projects.length, 1);
  assert.equal(hr2.projects.length, 1);

  const ap1 = remote.getActiveWork({ limit: 60 });
  const ap2 = remote.getActiveWork({ limit: 60 });
  assert.equal(awCalls, 1);
  releaseAw();
  const [ar1, ar2] = await Promise.all([ap1, ap2]);
  assert.equal(ar1.items.length, 1);
  assert.equal(ar2.items.length, 1);

  // Force stale entries and fail reads -> returns cached fallback
  [...remote._hierarchyCache.values()][0].at = Date.now() - 10 * 60_000;
  [...remote._activeWorkCache.values()][0].at = Date.now() - 10 * 60_000;
  failReads = true;
  assert.equal((await remote.getHierarchy({ limit: 40 })).projects.length, 1);
  assert.equal((await remote.getActiveWork({ limit: 60 })).items.length, 1);

  // Mutations clear _activeWorkCache
  await remote.trackWork({ goal: "New goal" });
  assert.equal(remote._activeWorkCache.size, 0);
  failReads = false;
  await remote.getActiveWork({ limit: 60 });
  assert.equal(remote._activeWorkCache.size, 1);
  await remote.actActiveWork("tw_1", { op: "snooze", hours: 4 });
  assert.equal(remote._activeWorkCache.size, 0);
});
