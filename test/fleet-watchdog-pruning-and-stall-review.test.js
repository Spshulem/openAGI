import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WATCHDOG_MAX_AGE_MS, estimateExpectedCheckIn } from "../src/fleet/watchdog.js";
import { renderStallTurnText, runStallTurnWithSubmitRetry, STALL_SUBMIT_TOOL } from "../src/fleet/stall-review.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

const NOW = Date.parse("2026-12-28T03:00:00.000Z");
const HOUR = 60 * 60_000;

test("estimateExpectedCheckIn prunes merged/closed PRs, >72h stale threads, superseded predecessors, and finished/replaced reviews", () => {
  const recentIso = new Date(NOW - 3 * HOUR).toISOString();
  const staleIso = new Date(NOW - DEFAULT_WATCHDOG_MAX_AGE_MS - HOUR).toISOString();

  const liveThread = { key: "paseo:srv.1", title: "Live work", agentStatus: "waiting", lastAgentAt: recentIso, lastActivityAt: recentIso };
  assert.ok(estimateExpectedCheckIn(liveThread, { classified: { state: "waiting-ci" }, pr: { state: "OPEN" }, now: NOW }));

  // Merged / closed PR on non-running thread is dropped.
  assert.equal(
    estimateExpectedCheckIn(liveThread, { classified: { state: "waiting-ci" }, pr: { state: "MERGED" }, now: NOW }),
    null
  );
  assert.equal(
    estimateExpectedCheckIn(liveThread, { classified: { state: "pr-not-ready" }, pr: { state: "CLOSED" }, now: NOW }),
    null
  );

  // Superseded failover predecessor is dropped.
  assert.equal(
    estimateExpectedCheckIn(liveThread, { classified: { state: "waiting-ci" }, superseded: true, now: NOW }),
    null
  );

  // Finished / replaced stall review verdict is dropped (when not running).
  assert.equal(
    estimateExpectedCheckIn(liveThread, { classified: { state: "waiting-ci" }, stallReview: { verdict: "finished" }, now: NOW }),
    null
  );
  assert.equal(
    estimateExpectedCheckIn(liveThread, { classified: { state: "waiting-ci" }, stallReview: { verdict: "replaced" }, now: NOW }),
    null
  );

  // Non-running thread silent > 72h is pruned.
  const staleThread = { key: "paseo:srv.2", title: "Old stalled work", agentStatus: "stalled", lastAgentAt: staleIso, lastActivityAt: staleIso };
  assert.equal(
    estimateExpectedCheckIn(staleThread, { classified: { state: "stopped" }, now: NOW }),
    null
  );

  // Actively running thread is still tracked even if older or linked to a merged PR.
  const runningThread = { key: "paseo:srv.3", title: "Active run", agentStatus: "running", lastAgentAt: staleIso, lastActivityAt: staleIso };
  assert.ok(
    estimateExpectedCheckIn(runningThread, { classified: { state: "running" }, pr: { state: "MERGED" }, now: NOW })
  );
});

test("renderStallTurnText requires tool submission and runStallTurnWithSubmitRetry issues one corrective retry on zero attempts", async () => {
  const rendered = renderStallTurnText({ now: NOW, blocks: [{ handle: "S-abc12345" }] });
  assert.match(rendered, new RegExp(`MUST finish by calling the ${STALL_SUBMIT_TOOL} tool`));
  assert.match(rendered, /discarded/i);

  let attempts = 0;
  const calls = [];
  await runStallTurnWithSubmitRetry({
    runTurn: async ({ isRetry, promptSuffix }) => {
      calls.push({ isRetry, promptSuffix });
      if (isRetry) attempts = 1;
    },
    getAttempts: () => attempts,
    handles: ["S-abc12345", "S-def67890"]
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].isRetry, false);
  assert.equal(calls[1].isRetry, true);
  assert.match(calls[1].promptSuffix, /S-abc12345, S-def67890/);
  assert.equal(attempts, 1);

  // When the first turn already submitted, no retry is made.
  let alreadySubmitted = 1;
  const singleCalls = [];
  await runStallTurnWithSubmitRetry({
    runTurn: async (arg) => { singleCalls.push(arg); },
    getAttempts: () => alreadySubmitted,
    handles: ["S-abc12345"]
  });
  assert.equal(singleCalls.length, 1);
});

test("buildWatchdogSummary filters cached stale, merged-PR, superseded, and finished rows", () => {
  const fakeSupervisor = Object.create(FleetSupervisor.prototype);
  fakeSupervisor.now = () => NOW;
  fakeSupervisor.config = { limits: {} };
  Object.defineProperty(fakeSupervisor, "store", {
    value: {
      stallReviews: () => ({ "paseo:srv.done": { verdict: "finished" } }),
      providerFailoverFor: (k) => (k === "paseo:srv.sup" ? { newKey: "paseo:srv.new" } : null)
    },
    configurable: true
  });
  const wd = (silentMinutes) => ({ status: "stuck", phase: "stalled", expectedMinutes: 15, silentMinutes, overdue: true, severelyStuck: true, overdueMinutes: silentMinutes - 15, checkInDueAt: new Date(NOW).toISOString() });
  const summary = fakeSupervisor.buildWatchdogSummary({
    at: new Date(NOW).toISOString(),
    threads: [
      { key: "paseo:srv.live", title: "Live PR", agentStatus: "waiting", pr: { state: "OPEN" }, watchdog: wd(180) },
      { key: "paseo:srv.merged", title: "Merged PR", agentStatus: "idle", pr: { state: "MERGED" }, watchdog: wd(180) },
      { key: "paseo:srv.stale", title: "Too old", agentStatus: "stalled", pr: null, watchdog: wd(73 * 60) },
      { key: "paseo:srv.sup", title: "Superseded", agentStatus: "idle", pr: null, watchdog: wd(180) },
      { key: "paseo:srv.done", title: "Finished", agentStatus: "idle", pr: null, watchdog: wd(180) },
      { key: "paseo:srv.arch", title: "Archived", archived: true, agentStatus: "idle", pr: null, watchdog: wd(180) }
    ]
  });
  assert.equal(summary.trackedCount, 1);
  assert.equal(summary.overdueCount, 1);
  assert.equal(summary.stuckCount, 1);
  assert.equal(summary.items[0].threadKey, "paseo:srv.live");
});
