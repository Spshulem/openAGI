import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listWorkspaces } from "../src/fleet/coordinator.js";
import { isNonSubstantiveCapturedNoise } from "../src/fleet/requests-ledger.js";
import { HandoffWatchStore, MAX_ACTIVE_WATCH_AGE_MS } from "../src/fleet/handoff-watch.js";
import { normalizeAskBody } from "../src/fleet/supervisor.js";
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
