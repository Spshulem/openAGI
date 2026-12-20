import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isSupervisorActionableDirective } from "../src/owner-authority.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { fleetThread } from "../src/fleet/tools.js";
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
});
