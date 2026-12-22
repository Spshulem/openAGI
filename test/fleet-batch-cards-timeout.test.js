import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { FleetStore } from "../src/fleet/store.js";
import { RemoteFleetSupervisor, createFleetCapability } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { batchActCards } from "../src/fleet/coordinator.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLocalSupervisor(t, dir) {
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: "0" }, { home: dir, mode: "observe", managerRef: "none" });
  const store = new FleetStore({ dir });
  return new FleetSupervisor({
    dataDir: dir,
    store,
    config,
    deps: { notifier: { notifyQuestion: async () => ({}) } }
  });
}

test("fleet_batch_cards delegates uniform pinnedTargets (dismiss/defer/merge) to one batchActCards RPC instead of N serial actCard RPCs", async (t) => {
  const dir = tmpDir(t, "openagi-batch-single-rpc-");
  const computer = makeLocalSupervisor(t, path.join(dir, "computer"));
  const q1 = computer.store.upsertQuestion({ dedupeKey: "completed:c1", kind: "completed", threadKey: "paseo:srv.a1", title: "Finished task 1", body: "Added receipt links and verified the checkout tests.", options: ["Got it"] });
  const q2 = computer.store.upsertQuestion({ dedupeKey: "completed:c2", kind: "completed", threadKey: "paseo:srv.a2", title: "Finished task 2", body: "Added receipt links and verified the checkout tests.", options: ["Got it"] });
  const q3 = computer.store.upsertQuestion({ dedupeKey: "completed:c3", kind: "completed", threadKey: "paseo:srv.a3", title: "Finished task 3", body: "Added receipt links and verified the checkout tests.", options: ["Got it"] });
  const realDecision = computer.store.upsertQuestion({ dedupeKey: "ask:real", kind: "agent-ask", threadKey: "paseo:srv.a4", title: "Approve production deploy?", body: "Deploy now?", options: ["Approve", "Hold"] });

  const cap = createFleetCapability(computer);
  const dispatches = [];
  const runtime = {
    nodeCapabilities: {
      list: () => [{ nodeId: "buildbot3" }],
      dispatch: async (_nodeId, _capId, op, payload, opts) => {
        dispatches.push({ method: payload.method, path: payload.path, body: payload.body, timeoutMs: opts?.timeoutMs });
        return cap.invoke(op, payload, { expiresAt: new Date(Date.now() + (opts?.timeoutMs ?? 30_000)).toISOString() });
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "buildbot3", dataDir: path.join(dir, "remote") });
  await remote.refresh();
  dispatches.length = 0;

  const registry = new ToolRegistry();
  const pending = new PendingActionStore({ dir: path.join(dir, "pending") });
  registry.bindPendingActions(pending);
  registerFleetTools(registry, remote);

  const queued = await registry.invoke("fleet_batch_cards", { op: "dismiss", filter: "finished" }, { sessionId: "batch-rpc" });
  assert.equal(queued.result.status, "awaiting_confirmation");
  const action = pending.get(queued.result.actionId);
  assert.equal(action.args.pinnedTargets.length, 3);

  // A new finished notice arriving AFTER approval prep must remain untouched because cardIds are pinned.
  const lateNotice = computer.store.upsertQuestion({ dedupeKey: "completed:late", kind: "completed", threadKey: "paseo:srv.a5", title: "Late finished notice", body: "Added receipt links and verified the checkout tests.", options: ["Got it"] });

  // Between approval and run, q2 turns into a genuine owner blocker on the fleet computer:
  // passing filter: "finished" alongside cardIds ensures the fleet computer refuses to clear it.
  const storedQ2 = computer.store.state.questions.find((item) => item.id === q2.id);
  storedQ2.meta = { ...(storedQ2.meta ?? {}), ownerBlocker: true };

  const executed = await registry.invoke(action.toolName, action.args, { ...action.context, __confirmed: true });
  assert.equal(executed.ok, true);
  assert.equal(executed.result.total, 3);
  assert.equal(executed.result.succeeded, 2);
  assert.equal(executed.result.halted, 1);

  const postCalls = dispatches.filter((d) => d.method === "POST");
  assert.equal(postCalls.length, 1, "must send ONE /fleet/api/cards/batch RPC instead of N /act RPCs");
  assert.equal(postCalls[0].path, "/fleet/api/cards/batch");
  assert.equal(postCalls[0].body.op, "dismiss");
  assert.equal(postCalls[0].body.filter, "finished");
  assert.deepEqual([...postCalls[0].body.cardIds].sort(), [q1.id, q2.id, q3.id].sort());
  assert.equal(postCalls[0].timeoutMs, 30_000, "metadata batch dismiss must use 30s timeout, not 5m");

  assert.notEqual(computer.store.question(q1.id).status, "open");
  assert.notEqual(computer.store.question(q3.id).status, "open");
  assert.equal(computer.store.question(q2.id).status, "open", "upgraded blocker must not be cleared");
  assert.equal(computer.store.question(realDecision.id).status, "open", "genuine decision must remain open");
  assert.equal(computer.store.question(lateNotice.id).status, "open", "late-arriving notice must stay untouched");
  assert.match(executed.result.results.find((r) => r.cardId === q2.id).detail, /now waits on you/);
});

test("RemoteFleetSupervisor uses 30s timeout for metadata ops and 90s for delivering batch ops, and returns structured failure on timeout", async (t) => {
  const dir = tmpDir(t, "openagi-remote-batch-timeout-");
  const observedTimeouts = [];
  let mode = "ok";
  const fakeCards = [
    { id: "q1", questionId: "q1", kind: "completed", headline: "Done 1", needsYou: false, primaryAction: { op: "dismiss", label: "Got it" }, secondaryAction: { op: "defer", label: "Later" }, extraActions: [] },
    { id: "q2", questionId: "q2", kind: "ci_failed", headline: "CI failed #1", prRef: "org/repo#1", needsYou: true, primaryAction: { op: "fix_ci", label: "Fix CI" }, secondaryAction: { op: "defer", label: "Later" }, extraActions: [] }
  ];
  const baseState = {
    mode: "observe",
    capabilities: { snooze: true },
    enabled: true,
    running: true,
    questions: [
      { id: "q1", kind: "completed", status: "open", title: "Done 1", body: "Added receipt links and verified the checkout tests.", options: ["Got it"] },
      { id: "q2", kind: "ci_failed", status: "open", title: "CI failed #1", body: "Red.", prRef: "org/repo#1", options: ["Fix CI", "later"] }
    ],
    actions: [],
    cards: fakeCards,
    snapshot: { threads: [], counts: { needsYou: 1 } },
    settings: {}
  };

  const runtime = {
    nodeCapabilities: {
      list: () => [{ nodeId: "buildbot3" }],
      dispatch: async (_nodeId, _capId, _op, payload, opts) => {
        observedTimeouts.push({ method: payload.method, path: payload.path, op: payload.body?.op ?? null, timeoutMs: opts?.timeoutMs });
        if (mode === "timeout" && payload.method === "POST") {
          throw new Error("Command timed out after 30000ms");
        }
        return {
          response: { status: 200, body: { result: { ok: true, op: payload.body?.op ?? "dismiss", total: 1, succeeded: 1, halted: 0, results: [] } } },
          state: structuredClone(baseState),
          activeWork: null
        };
      }
    }
  };

  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "buildbot3", dataDir: dir });
  await remote.refresh();
  observedTimeouts.length = 0;

  await remote.actCard("q1", { op: "dismiss" });
  await remote.batchActCards({ op: "dismiss", cardIds: ["q1"] });
  await remote.batchActCards({ op: "fix_ci", cardIds: ["q2"] });
  await remote.actCard("q2", { op: "fix_ci" });

  assert.equal(observedTimeouts[0].timeoutMs, 30_000, "single metadata dismiss uses 30s");
  assert.equal(observedTimeouts[1].timeoutMs, 30_000, "batch metadata dismiss uses 30s");
  assert.equal(observedTimeouts[2].timeoutMs, 90_000, "batch delivering op uses 90s (not 5m)");
  assert.equal(observedTimeouts[3].timeoutMs, 300_000, "single delivering card action keeps 5m UI delivery ceiling");

  // On remote timeout, batchActCards returns a structured timedOut/transportFailed result without throwing.
  mode = "timeout";
  const failedBatch = await remote.batchActCards({ op: "dismiss", cardIds: ["q1", "q2"] });
  assert.equal(failedBatch.ok, false);
  assert.equal(failedBatch.timedOut, true);
  assert.equal(failedBatch.transportFailed, true);
  assert.equal(failedBatch.stoppedEarly, true);
  assert.equal(failedBatch.total, 2);
  assert.equal(failedBatch.succeeded, 0);
  assert.equal(failedBatch.halted, 2);

  // Single actCard tags timedOut + transportFailed so mixed-op callers can fail-fast.
  const failedSingle = await remote.actCard("q1", { op: "dismiss" });
  assert.equal(failedSingle.ok, false);
  assert.equal(failedSingle.timedOut, true);
  assert.equal(failedSingle.transportFailed, true);
});

test("batchActCards and mixed-op fleet_batch_cards enforce per-card timeout, overall deadline, abort signal, and transport fail-fast", async (t) => {
  const dir = tmpDir(t, "openagi-batch-bounds-");

  // 1) Transport failure fails fast after card 1 instead of chaining N timeouts.
  const attemptedTransport = [];
  const transportSup = {
    getState: () => ({
      cards: [
        { id: "c1", headline: "Card 1", primaryAction: { op: "fix_ci" } },
        { id: "c2", headline: "Card 2", primaryAction: { op: "fix_ci" } },
        { id: "c3", headline: "Card 3", primaryAction: { op: "fix_ci" } }
      ]
    }),
    actCard: async (id) => {
      attemptedTransport.push(id);
      return { ok: false, status: "blocked", timedOut: true, transportFailed: true, detail: "Fleet computer timed out." };
    }
  };
  const fastFailRes = await batchActCards(transportSup, { op: "fix_ci", cardIds: ["c1", "c2", "c3"] });
  assert.deepEqual(attemptedTransport, ["c1"], "must fail fast on transport failure after card 1");
  assert.equal(fastFailRes.ok, false);
  assert.equal(fastFailRes.stoppedEarly, true);
  assert.equal(fastFailRes.transportFailed, true);
  assert.equal(fastFailRes.timedOut, true);
  assert.equal(fastFailRes.total, 3);
  assert.equal(fastFailRes.halted, 3);
  assert.equal(fastFailRes.results[1].status, "skipped");
  assert.equal(fastFailRes.results[2].status, "skipped");

  // 2) Hung card is bounded by perCardTimeoutMs and metadata hang fails fast instead of hanging 6+ minutes.
  const attemptedHung = [];
  const hungSup = {
    getState: () => ({
      cards: [
        { id: "m1", headline: "Notice 1" },
        { id: "m2", headline: "Notice 2" },
        { id: "m3", headline: "Notice 3" }
      ]
    }),
    actCard: async (id) => {
      attemptedHung.push(id);
      // Never resolves on its own.
      return new Promise(() => {});
    }
  };
  const startedAt = Date.now();
  const hungRes = await batchActCards(hungSup, {
    op: "dismiss",
    cardIds: ["m1", "m2", "m3"],
    perCardTimeoutMs: 60,
    deadlineAt: Date.now() + 500
  });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 400, `hung batch must return promptly, took ${elapsedMs}ms`);
  assert.deepEqual(attemptedHung, ["m1"], "stalled metadata op must fail fast after card 1");
  assert.equal(hungRes.ok, false);
  assert.equal(hungRes.timedOut, true);
  assert.equal(hungRes.stoppedEarly, true);
  assert.equal(hungRes.results[0].status, "timed_out");
  assert.equal(hungRes.results[1].status, "skipped");

  // 3) Mixed-op pinnedTargets in fleet_batch_cards (different ops/values per card) enforces transport fail-fast and AbortSignal.
  const mixedAttempted = [];
  const mixedSup = {
    getState: () => ({
      cards: [
        { id: "x1", questionId: "x1", kind: "decision", headline: "Deploy A?", primaryAction: { op: "answer", label: "Yes", value: "yes" } },
        { id: "x2", questionId: "x2", kind: "merge_ready", headline: "Merge #2", prRef: "org/repo#2", primaryAction: { op: "merge", label: "Merge", value: "org/repo#2" } },
        { id: "x3", questionId: "x3", kind: "completed", headline: "Done 3", primaryAction: { op: "dismiss", label: "Got it" } }
      ],
      questions: [
        { id: "x1", status: "open", title: "Deploy A?", options: ["yes", "no"] },
        { id: "x2", status: "open", title: "Merge #2", prRef: "org/repo#2", options: ["Merge", "later"] },
        { id: "x3", status: "open", title: "Done 3", options: ["Got it"] }
      ]
    }),
    batchActCards: async () => {
      throw new Error("mixed-op batch should not call single-op batchActCards");
    },
    actCard: async (id) => {
      mixedAttempted.push(id);
      if (id === "x1") return { ok: true, status: "sent", detail: "Sent yes." };
      return { ok: false, status: "blocked", timedOut: true, transportFailed: true, detail: "Fleet computer unreachable." };
    }
  };
  const registry = new ToolRegistry();
  const pending = new PendingActionStore({ dir: path.join(dir, "pending-mixed") });
  registry.bindPendingActions(pending);
  registerFleetTools(registry, mixedSup);

  const queuedMixed = await registry.invoke("fleet_batch_cards", { op: "primary", filter: "all" }, { sessionId: "mixed" });
  assert.equal(queuedMixed.result.status, "awaiting_confirmation");
  const mixedAction = pending.get(queuedMixed.result.actionId);
  const mixedRun = await registry.invoke(mixedAction.toolName, mixedAction.args, { ...mixedAction.context, __confirmed: true });
  assert.deepEqual(mixedAttempted, ["x1", "x2"], "mixed-op batch stops immediately after card 2 transport failure");
  assert.equal(mixedRun.result.ok, false);
  assert.equal(mixedRun.result.succeeded, 1);
  assert.equal(mixedRun.result.halted, 2);
  assert.equal(mixedRun.result.stoppedEarly, true);
  assert.equal(mixedRun.result.transportFailed, true);
  assert.equal(mixedRun.result.results[2].status, "skipped");

  // 4) Owner turn abort signal stops remaining cards cleanly between cards while letting the in-flight card finish (actionSignal stays live).
  const turnAc = new AbortController();
  const hardAc = new AbortController();
  const abortAttempted = [];
  const abortSup = {
    getState: () => ({
      cards: [
        { id: "a1", headline: "Card A1" },
        { id: "a2", headline: "Card A2" }
      ]
    }),
    actCard: async (id) => {
      abortAttempted.push(id);
      turnAc.abort();
      return { ok: true, status: "dismissed" };
    }
  };
  const abortRes = await batchActCards(abortSup, { op: "dismiss", cardIds: ["a1", "a2"], signal: turnAc.signal, actionSignal: hardAc.signal });
  assert.deepEqual(abortAttempted, ["a1"]);
  assert.equal(abortRes.cancelled, true);
  assert.equal(abortRes.stoppedEarly, true);
  assert.equal(abortRes.succeeded, 1);
  assert.equal(abortRes.halted, 1);
  assert.equal(abortRes.results[0].ok, true);
  assert.equal(abortRes.results[1].status, "cancelled");
});

test("fleet_batch_cards delegates multi-PR merge_green to one batchActCards call, and RemoteFleetSupervisor preserves remote timeout errors alongside local self-fix hub", async (t) => {
  const dir = tmpDir(t, "openagi-batch-merge-and-local-");

  // 1) Multi-PR merge_green pins distinct prRefs per target, yet still delegates to ONE batchActCards({ op: 'merge', cardIds }) call.
  const batchCalls = [];
  const mergeSup = {
    getState: () => ({
      cards: [
        { id: "p1", questionId: "p1", kind: "merge_ready", headline: "Merge PR #10", prRef: "org/repo#10", ciState: "SUCCESS", mergeState: "CLEAN", primaryAction: { op: "merge", label: "Merge PR", value: "org/repo#10" } },
        { id: "p2", questionId: "p2", kind: "merge_ready", headline: "Merge PR #11", prRef: "org/repo#11", ciState: "SUCCESS", mergeState: "CLEAN", primaryAction: { op: "merge", label: "Merge PR", value: "org/repo#11" } }
      ],
      questions: [
        { id: "p1", status: "open", title: "Merge PR #10", prRef: "org/repo#10", options: ["Merge", "later"] },
        { id: "p2", status: "open", title: "Merge PR #11", prRef: "org/repo#11", options: ["Merge", "later"] }
      ]
    }),
    batchActCards: async (opts) => {
      batchCalls.push(opts);
      return {
        ok: true,
        op: opts.op,
        total: opts.cardIds.length,
        succeeded: opts.cardIds.length,
        halted: 0,
        results: opts.cardIds.map((cardId) => ({ cardId, ok: true, status: "merged", detail: "Merged." }))
      };
    },
    actCard: async () => {
      throw new Error("should not fall back to serial actCard for uniform merge_green");
    }
  };
  const registry = new ToolRegistry();
  const pending = new PendingActionStore({ dir: path.join(dir, "pending-merge") });
  registry.bindPendingActions(pending);
  registerFleetTools(registry, mergeSup);
  const queued = await registry.invoke("fleet_batch_cards", { op: "merge_green" }, { sessionId: "mg" });
  assert.equal(queued.result.status, "awaiting_confirmation");
  const action = pending.get(queued.result.actionId);
  const run = await registry.invoke(action.toolName, action.args, { ...action.context, __confirmed: true });
  assert.equal(run.result.ok, true);
  assert.equal(run.result.succeeded, 2);
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].op, "merge");
  assert.equal(batchCalls[0].value, undefined, "each pinned PR resolves its own card.prRef");
  assert.deepEqual([...batchCalls[0].cardIds].sort(), ["p1", "p2"]);

  // 2) Filter-based RemoteFleetSupervisor.batchActCards with local selfFixHub questions preserves remote timeout error (never falsely ok: true).
  const runtimeTimeout = {
    nodeCapabilities: {
      list: () => [{ nodeId: "buildbot3" }],
      dispatch: async (_nodeId, _capId, _op, payload) => {
        if (payload.method === "POST") throw new Error("Command timed out after 30000ms");
        return {
          response: { status: 200, body: {} },
          state: { mode: "observe", capabilities: { snooze: true }, enabled: true, running: true, questions: [], actions: [], cards: [], snapshot: { threads: [] }, settings: {} },
          activeWork: null
        };
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime: runtimeTimeout, nodeId: "buildbot3", dataDir: path.join(dir, "remote-local") });
  await remote.refresh();
  remote.selfFixHub.store.upsertQuestion({ dedupeKey: "self-fix:1", kind: "decision", title: "Self fix?", body: "Apply?", options: ["Apply", "dismiss"] });
  const res = await remote.batchActCards({ op: "dismiss", filter: "finished" });
  assert.equal(res.ok, false, "remote timeout must not be masked as ok: true when 0 local cards matched");
  assert.equal(res.timedOut, true);
  assert.equal(res.transportFailed, true);

  // 3) In-flight actionSignal aborts a hanging remote batch RPC immediately.
  const ac = new AbortController();
  const runtimeHang = {
    nodeCapabilities: {
      list: () => [{ nodeId: "buildbot3" }],
      dispatch: async (_nodeId, _capId, _op, payload) => {
        if (payload.method === "POST") {
          setTimeout(() => ac.abort(), 30);
          return new Promise(() => {});
        }
        return {
          response: { status: 200, body: {} },
          state: { mode: "observe", capabilities: { snooze: true }, enabled: true, running: true, questions: [], actions: [], cards: [], snapshot: { threads: [] }, settings: {} },
          activeWork: null
        };
      }
    }
  };
  const remoteHang = new RemoteFleetSupervisor({ runtime: runtimeHang, nodeId: "buildbot3", dataDir: path.join(dir, "remote-hang") });
  await remoteHang.refresh();
  const started = Date.now();
  const cancelledRes = await remoteHang.batchActCards({ op: "dismiss", cardIds: ["q1"], actionSignal: ac.signal });
  assert.ok(Date.now() - started < 500, "aborting actionSignal must settle remote batch immediately");
  assert.equal(cancelledRes.ok, false);
  assert.equal(cancelledRes.cancelled, true);
  assert.equal(cancelledRes.stoppedEarly, true);
});

test("RemoteFleetSupervisor forwards perCardTimeoutMs through /cards/batch and preserves online HTTP 5xx failures alongside local self-fix hub", async (t) => {
  const dir = tmpDir(t, "openagi-batch-codex-r1-");

  // 1) perCardTimeoutMs is forwarded through POST /fleet/api/cards/batch and enforced by the remote coordinator.
  const computer = makeLocalSupervisor(t, path.join(dir, "computer"));
  const q1 = computer.store.upsertQuestion({ dedupeKey: "completed:slow1", kind: "completed", threadKey: "paseo:srv.s1", title: "Slow card 1", body: "Added receipt links and verified the checkout tests.", options: ["Got it"] });
  const origActCard = computer.actCard.bind(computer);
  computer.actCard = async (id, input) => {
    await new Promise((r) => setTimeout(r, 120));
    return origActCard(id, input);
  };
  const cap = createFleetCapability(computer);
  const runtimeSlow = {
    nodeCapabilities: {
      list: () => [{ nodeId: "buildbot3" }],
      dispatch: async (_nodeId, _capId, op, payload, opts) =>
        cap.invoke(op, payload, { expiresAt: new Date(Date.now() + (opts?.timeoutMs ?? 30_000)).toISOString() })
    }
  };
  const remoteSlow = new RemoteFleetSupervisor({ runtime: runtimeSlow, nodeId: "buildbot3", dataDir: path.join(dir, "remote-slow") });
  await remoteSlow.refresh();
  const cappedRes = await remoteSlow.batchActCards({ op: "dismiss", cardIds: [q1.id], perCardTimeoutMs: 25 });
  assert.equal(cappedRes.ok, false, "remote executor must enforce forwarded perCardTimeoutMs");
  assert.equal(cappedRes.timedOut, true);
  assert.equal(cappedRes.results[0].status, "timed_out");

  // 2) Online HTTP 503 failure on a filter-based batch with open local selfFixHub questions is never masked as empty ok: true.
  const runtime503 = {
    nodeCapabilities: {
      list: () => [{ nodeId: "buildbot3" }],
      dispatch: async (_nodeId, _capId, _op, payload) => {
        const state = { mode: "observe", capabilities: { snooze: true }, enabled: true, running: true, questions: [], actions: [], cards: [], snapshot: { threads: [] }, settings: {} };
        if (payload.method === "POST") {
          return {
            response: { status: 503, body: { error: "Batch card actions are not available." } },
            state,
            activeWork: null
          };
        }
        return { response: { status: 200, body: {} }, state, activeWork: null };
      }
    }
  };
  const remote503 = new RemoteFleetSupervisor({ runtime: runtime503, nodeId: "buildbot3", dataDir: path.join(dir, "remote-503") });
  await remote503.refresh();
  remote503.selfFixHub.store.upsertQuestion({ dedupeKey: "self-fix:503", kind: "decision", title: "Self fix decision?", body: "Apply?", options: ["Apply", "dismiss"] });
  const res503 = await remote503.batchActCards({ op: "dismiss", filter: "finished" });
  assert.equal(res503.ok, false, "online HTTP 503 must stay ok: false even when 0 local cards match");
  assert.match(res503.detail, /Batch card actions are not available/i);
});
