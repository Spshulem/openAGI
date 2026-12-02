// Spencer (2026-12-02): the Supervisor chat gave no sign whether a turn was
// working, waiting, stalled or disconnected. Main knew (its live turn had a
// stage), but published only stage and the time it was queued, and told
// devices nothing when the stage changed. A device not streaming the reply
// (a queued follow-up, another device, a timed-out stream) saw nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { LiveTurns } from "../src/message-turns.js";

function clock(start = Date.parse("2026-12-02T02:11:57.000Z")) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

test("a live turn says when it was queued, when it began running, its last progress and its tool", async () => {
  const c = clock();
  const turns = new LiveTurns({ now: c.now });
  let progress;
  let finish;
  const turn = turns.run("device:supervisor:main", "mac-1", async (hooks) => {
    progress = hooks.onProgress;
    await new Promise((resolve) => { finish = resolve; });
    return { ok: true };
  });
  await Promise.resolve();
  let [entry] = turns.list("device:supervisor:main");
  assert.equal(entry.stage, "queued");
  assert.equal(entry.startedAt, "2026-12-02T02:11:57.000Z");
  assert.equal(entry.runningSince, undefined, "not running while it waits");

  // It waited twelve minutes behind another turn, then ran.
  c.advance(12 * 60_000);
  progress({ stage: "model" });
  [entry] = turns.list("device:supervisor:main");
  assert.equal(entry.runningSince, "2026-12-02T02:23:57.000Z", "elapsed counts from here, not from queueing");
  assert.equal(entry.updatedAt, "2026-12-02T02:23:57.000Z");

  c.advance(30_000);
  progress({ stage: "tool", tool: "fleet_send_message" });
  [entry] = turns.list("device:supervisor:main");
  assert.equal(entry.tool, "fleet_send_message");
  assert.equal(entry.updatedAt, "2026-12-02T02:24:27.000Z");
  assert.equal(entry.runningSince, "2026-12-02T02:23:57.000Z");

  c.advance(5_000);
  progress({ stage: "model" });
  [entry] = turns.list("device:supervisor:main");
  assert.equal(entry.tool, undefined, "a stage without a tool clears it");

  finish();
  await turn.promise;
  assert.deepEqual(turns.list("device:supervisor:main"), []);
});

test("devices hear a stage or tool change at once, a burst as one trailing notice, and the end", async () => {
  const notices = [];
  const turns = new LiveTurns({ onChange: (sessionId) => notices.push(sessionId), notifyMs: 40 });
  let progress;
  let finish;
  const turn = turns.run("device:supervisor:main", "mac-2", async (hooks) => {
    progress = hooks.onProgress;
    await new Promise((resolve) => { finish = resolve; });
  });
  await Promise.resolve();
  progress({ stage: "model" });
  assert.equal(notices.length, 1, "the first change goes out now");
  progress({ stage: "tool", tool: "fleet_status" });
  progress({ stage: "tool", tool: "fleet_thread" });
  progress({ stage: "tool", tool: "fleet_thread" });
  assert.equal(notices.length, 1, "a burst inside the window waits");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(notices.length, 2, "one trailing notice for the burst");
  // The same stage and tool again is not news.
  await new Promise((resolve) => setTimeout(resolve, 60));
  progress({ stage: "tool", tool: "fleet_thread" });
  assert.equal(notices.length, 2);
  finish();
  await turn.promise;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(notices.length >= 3, "the turn ending is announced too");
  assert.ok(notices.every((s) => s === "device:supervisor:main"));
});

// Codex review of #430: a long streamed answer is progress, not a stall.
test("streamed answer text keeps a turn's last progress current, with a heartbeat for other devices", async () => {
  const c = clock();
  const notices = [];
  const turns = new LiveTurns({ now: c.now, onChange: (s) => notices.push(s), notifyMs: 0 });
  let hooks;
  let finish;
  const turn = turns.run("device:supervisor:main", "mac-3", async (h) => {
    hooks = h;
    await new Promise((resolve) => { finish = resolve; });
  });
  await Promise.resolve();
  hooks.onProgress({ stage: "model" });
  const afterStage = notices.length;
  // Four minutes of tokens after the one model-stage notice.
  c.advance(4 * 60_000);
  hooks.onTextDelta({ text: "…" });
  let [entry] = turns.list("device:supervisor:main");
  assert.equal(entry.updatedAt, "2026-12-02T02:15:57.000Z", "the last token is the last progress");
  assert.equal(notices.length, afterStage + 1, "devices hear it is still moving");
  // More tokens within the minute: no extra notice per token.
  c.advance(10_000);
  hooks.onTextDelta({ text: "…" });
  assert.equal(notices.length, afterStage + 1);
  [entry] = turns.list("device:supervisor:main");
  assert.equal(entry.updatedAt, "2026-12-02T02:16:07.000Z");
  finish();
  await turn.promise;
});
