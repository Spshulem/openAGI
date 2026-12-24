import test from "node:test";
import assert from "node:assert/strict";
import { createFleetRoute, REMOTE_SCAN_WAIT_CAP_MS } from "../src/fleet/routes.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";

function makeState(overrides = {}) {
  return {
    mode: "auto",
    enabled: true,
    running: false,
    lastTickAt: "2026-12-24T13:20:00.000Z",
    lastError: null,
    snapshot: { at: "2026-12-24T13:20:00.000Z", threads: [], counts: { total: 0 } },
    questions: [],
    actions: [],
    cards: [],
    settings: {},
    ...overrides
  };
}

test("POST /fleet/api/scan over remote capability returns early at REMOTE_SCAN_WAIT_CAP_MS while tick keeps running", async () => {
  assert.equal(REMOTE_SCAN_WAIT_CAP_MS, 45_000);

  let releaseTick;
  let tickFinished = false;
  let tickCalls = 0;
  const supervisor = {
    getState: () => makeState({ running: !tickFinished }),
    tick: async ({ reason, deferUi }) => {
      tickCalls += 1;
      assert.equal(reason, "owner-scan");
      assert.equal(deferUi, true);
      await new Promise((resolve) => { releaseTick = resolve; });
      tickFinished = true;
    }
  };

  const route = createFleetRoute({ supervisor, bodyState: false });
  // Set deadlineAt so remainingMs (deadlineAt - 15s - now) is slightly longer than
  // a mocked fast cap via real timer check? Keep test fast: pick deadlineAt = now + 15_080ms
  // so remainingMs = 80ms (< REMOTE_SCAN_WAIT_CAP_MS) AND test that the cap branch
  // doesn't wait for the hanging tick.
  const started = Date.now();
  const res = await route("POST", "/fleet/api/scan", new URL("http://localhost/fleet/api/scan"), async () => ({}), {
    remote: true,
    stateInEnvelope: true,
    deadlineAt: started + 15_080
  });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 200);
  assert.equal(res.body.stateInEnvelope, true);
  assert.equal(tickCalls, 1);
  assert.equal(tickFinished, false, "scan should still be running in background");
  assert.ok(elapsed < 2_000, `expected early return well before tick finishes, got ${elapsed}ms`);

  releaseTick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tickFinished, true);
});

test("POST /fleet/api/scan over remote capability respects REMOTE_SCAN_WAIT_CAP_MS instead of waiting full deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let releaseTick;
  let tickFinished = false;
  const supervisor = {
    getState: () => makeState({ running: !tickFinished }),
    tick: async () => {
      await new Promise((resolve) => { releaseTick = resolve; });
      tickFinished = true;
    }
  };

  const route = createFleetRoute({ supervisor, bodyState: false });
  const now = Date.now();
  const scanPromise = route("POST", "/fleet/api/scan", new URL("http://localhost/fleet/api/scan"), async () => ({}), {
    remote: true,
    stateInEnvelope: true,
    deadlineAt: now + 120_000 // 105s remaining after 15s margin; must cap at 45s
  });

  // At 44s it should still be waiting
  let settled = false;
  scanPromise.then(() => { settled = true; });
  t.mock.timers.tick(44_000);
  await Promise.resolve();
  assert.equal(settled, false, "should wait up to REMOTE_SCAN_WAIT_CAP_MS");

  // Crossing 45s should resolve even though 105s remaining hasn't elapsed
  t.mock.timers.tick(1_500);
  const res = await scanPromise;
  assert.equal(res.status, 200);
  assert.equal(tickFinished, false);

  releaseTick();
  await Promise.resolve();
  assert.equal(tickFinished, true);
});

test("RemoteFleetSupervisor retries GET /fleet/api/state once on unacknowledged timeout without latching lastError", async () => {
  let calls = 0;
  const remote = new RemoteFleetSupervisor({
    nodeId: "bb3",
    transientTimeoutRetryDelayMs: 0,
    runtime: {
      nodeCapabilities: {
        dispatch: async () => {
          calls += 1;
          if (calls === 1) {
            const err = new Error("node control command timed out");
            err.nodeAcknowledged = false;
            throw err;
          }
          return { response: { status: 200, body: { stateInEnvelope: true } }, state: makeState() };
        },
        list: () => []
      }
    }
  });

  const out = await remote.request("GET", "/fleet/api/state");
  assert.equal(calls, 2);
  assert.equal(out.lastError, null);
  assert.equal(remote.state.lastError, null);
  assert.equal(remote.questionsAuthoritative, true);
});

test("RemoteFleetSupervisor retries tick() (POST /fleet/api/scan) once on unacknowledged timeout", async () => {
  let calls = 0;
  const remote = new RemoteFleetSupervisor({
    nodeId: "bb3",
    transientTimeoutRetryDelayMs: 0,
    runtime: {
      nodeCapabilities: {
        dispatch: async () => {
          calls += 1;
          if (calls === 1) throw new Error("node control command timed out");
          return { response: { status: 200, body: { stateInEnvelope: true } }, state: makeState() };
        },
        list: () => []
      }
    }
  });

  const snap = await remote.tick();
  assert.equal(calls, 2);
  assert.ok(snap);
  assert.equal(remote.state.lastError, null);
  assert.equal(remote.questionsAuthoritative, true);
});

test("RemoteFleetSupervisor latches unreachable when both unacknowledged timeout attempts fail", async () => {
  let calls = 0;
  const remote = new RemoteFleetSupervisor({
    nodeId: "bb3",
    transientTimeoutRetryDelayMs: 0,
    runtime: {
      nodeCapabilities: {
        dispatch: async () => {
          calls += 1;
          throw new Error("node control command timed out");
        },
        list: () => []
      }
    }
  });

  await assert.rejects(() => remote.request("GET", "/fleet/api/state"), /node control command timed out/);
  assert.equal(calls, 2);
  assert.match(String(remote.state.lastError ?? ""), /node control command timed out/);
  assert.equal(remote.questionsAuthoritative, false);
});

test("RemoteFleetSupervisor never retries when nodeAcknowledged is true", async () => {
  let calls = 0;
  const remote = new RemoteFleetSupervisor({
    nodeId: "bb3",
    transientTimeoutRetryDelayMs: 0,
    runtime: {
      nodeCapabilities: {
        dispatch: async () => {
          calls += 1;
          const err = new Error("node control command timed out");
          err.nodeAcknowledged = true;
          throw err;
        },
        list: () => []
      }
    }
  });

  await assert.rejects(() => remote.request("POST", "/fleet/api/scan"), /did not answer in time/);
  assert.equal(calls, 1);
});

test("RemoteFleetSupervisor never retries mutating delivery routes on timeout", async () => {
  let calls = 0;
  const remote = new RemoteFleetSupervisor({
    nodeId: "bb3",
    transientTimeoutRetryDelayMs: 0,
    runtime: {
      nodeCapabilities: {
        dispatch: async () => {
          calls += 1;
          throw new Error("node control command timed out");
        },
        list: () => []
      }
    }
  });

  await assert.rejects(
    () => remote.request("POST", "/fleet/api/cards/card_1/act", { op: "reply", value: "hi" }),
    /node control command timed out/
  );
  assert.equal(calls, 1);
});
