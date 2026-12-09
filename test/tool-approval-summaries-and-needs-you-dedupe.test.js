import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { registerFleetTools } from "../src/fleet/tools.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function makeTempDir(t, prefix = "openagi-approval-summary-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRegistry() {
  const tools = new Map();
  return {
    register(def) { tools.set(def.name, def); },
    unregister(name) { tools.delete(name); },
    get(name) { return tools.get(name); }
  };
}

test("fleet_act_active_work approval summary includes goal title, project, PR ref, and concrete field updates instead of bare tw_ id", async () => {
  const registry = makeRegistry();
  const supervisor = {
    getState: () => ({ snapshot: { threads: [] }, questions: [] }),
    activeWork: {
      getActiveWork: () => ({
        items: [{
          id: "tw_f08164e152c37166",
          goal: "Fix Loopit call privacy access and make Juan and Rowan admins",
          project: "Loopit",
          prRef: "buildbetter-app/buildbetter#11459"
        }],
        proposals: []
      })
    },
    actActiveWork: async () => ({ ok: true })
  };
  registerFleetTools(registry, supervisor);
  const tool = registry.get("fleet_act_active_work");
  assert.ok(tool);

  const prepared = await tool.prepareApprovalArgs({
    op: "update_tracking",
    id: "tw_f08164e152c37166",
    urgency: "asap",
    pinned: true,
    nextAction: "Verify admin role in staff app"
  });
  const summary = tool.summarize(prepared);
  assert.match(summary, /Update tracking on "Fix Loopit call privacy access/i);
  assert.match(summary, /Loopit/);
  assert.match(summary, /buildbetter#11459/);
  assert.match(summary, /urgency=asap/);
  assert.match(summary, /\bpin\b/);
  assert.match(summary, /nextAction="Verify admin role in staff app"/);
  assert.doesNotMatch(summary, /tw_f08164e152c37166/, "must not dump raw opaque tw_ id when goal title is known");
});

test("fleet_update_session_settings and fleet_switch_provider summaries show human title/project/diff and never repeat raw paseo UUID twice", async () => {
  const registry = makeRegistry();
  const keyKnown = "paseo:srv_4x2crHynU7yi.6f973216-591e-4a97-9e85-327609719058";
  const keyUnknown = "paseo:srv_4x2crHynU7yi.1e13e828-0a57-4fa0-8276-b9394c9a7b1d";

  const supervisor = {
    getState: () => ({ snapshot: { threads: [] }, questions: [] }),
    knownThreads: new Map([[keyKnown, {
      key: keyKnown,
      title: "Fix Loopit call privacy access",
      project: "Loopit",
      meta: { provider: "codex", model: "gpt-6.2-astra" }
    }]]),
    paseoSessionSettings: async (key) => ({
      ok: true,
      settings: {
        status: "ready",
        targetFingerprint: "fp_1",
        current: { model: "gpt-6.2-astra", reasoningEffort: "medium" },
        supported: {
          model: [
            { id: "gpt-6.2-astra", thinkingOptions: [{ id: "high" }] },
            { id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }] }
          ],
          reasoningEffort: [{ id: "medium" }, { id: "high" }]
        },
        unavailable: {}
      }
    }),
    updatePaseoSessionSettings: async () => ({ ok: true }),
    switchPaseoProvider: async () => ({ ok: true })
  };

  registerFleetTools(registry, supervisor);
  const settingsTool = registry.get("fleet_update_session_settings");
  const switchTool = registry.get("fleet_switch_provider");

  const prepKnown = await settingsTool.prepareApprovalArgs({
    key: keyKnown,
    model: "gpt-6.2-sol",
    reasoningEffort: "high"
  });
  const sumKnown = settingsTool.summarize(prepKnown);
  assert.match(sumKnown, /Fix Loopit call privacy access/);
  assert.match(sumKnown, /Loopit/);
  assert.match(sumKnown, /model gpt-6\.2-astra → gpt-6\.2-sol/);
  assert.match(sumKnown, /reasoning effort medium → high/);
  assert.doesNotMatch(sumKnown, /6f973216/, "human title + project should replace opaque UUID");

  const prepUnknown = await settingsTool.prepareApprovalArgs({
    key: keyUnknown,
    model: "gpt-6.2-sol"
  });
  const sumUnknown = settingsTool.summarize(prepUnknown);
  const occurrences = sumUnknown.split(keyUnknown).length - 1;
  assert.equal(occurrences, 1, "raw paseo key must never be printed twice");

  const prepSwitch = await switchTool.prepareApprovalArgs({
    key: keyKnown,
    preferredProviders: ["codex", "antigravity"],
    reason: "Claude pool exhausted"
  });
  const sumSwitch = switchTool.summarize(prepSwitch);
  assert.match(sumSwitch, /Fail over "Fix Loopit call privacy access" \(Loopit\)/);
  assert.match(sumSwitch, /codex\/gpt-6\.2-astra → codex \/ antigravity/);
  assert.match(sumSwitch, /Claude pool exhausted/);
});

test("FleetSupervisor infers PR ref from title leaf ('BuildBetter #11195'), retires merged-PR ghost, and deduplicates session-error and stuck cards", async (t) => {
  const dataDir = makeTempDir(t);
  let clockMs = Date.parse("2026-12-09T19:30:00.000Z");
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    now: () => clockMs
  });
  t.after(() => sup.stop?.());

  // Seed a known repo slug via lastPrReads so "BuildBetter #11195" resolves to buildbetter-app/buildbetter#11195
  sup.lastPrReads.set("buildbetter-app/buildbetter#11195", {
    ref: "buildbetter-app/buildbetter#11195",
    number: 11195,
    state: "MERGED",
    mergedAt: "2026-12-06T20:25:49.000Z"
  });

  // 1. Merged-PR ghost with prRef: null and repo-leaf title
  const ghostQ = sup.store.upsertQuestion({
    kind: "agent-ask",
    dedupeKey: "reconcile:coding:chat_ghost:1",
    threadKey: "coding:chat_ghost",
    prRef: null,
    title: "BuildBetter #11195: choose follow-up recipients",
    body: "Fix who BoB's post-call follow-up emails go to.",
    options: ["prospect only", "prospect plus attendees"],
    createdAt: "2026-12-09T10:20:00.000Z"
  });
  assert.equal(sup.inferQuestionPrRef(ghostQ, null), "buildbetter-app/buildbetter#11195");

  // 2. Two duplicate session-error cards on the same thread
  const errOld = sup.store.upsertQuestion({
    kind: "session-error",
    dedupeKey: "session-error:paseo:srv.ag6470:2026-12-09T18:10:57.000Z",
    threadKey: "paseo:srv.ag6470",
    prRef: "buildbetter-app/buildbetter#6470",
    title: "Signals — PR #6470: session hit an error",
    body: "No conversation found",
    options: ["Retry session", "Got it"],
    createdAt: "2026-12-09T18:11:00.000Z"
  });
  const errNew = sup.store.upsertQuestion({
    kind: "session-error",
    dedupeKey: "session-error:paseo:srv.ag6470:2026-12-09T18:11:46.000Z",
    threadKey: "paseo:srv.ag6470",
    prRef: "buildbetter-app/buildbetter#6470",
    title: "Signals — PR #6470: session hit an error",
    body: "No conversation found",
    options: ["Retry session", "Got it"],
    createdAt: "2026-12-09T18:12:00.000Z"
  });

  // 3. Two duplicate stuck cards on the exact same PR + head SHA
  const stuckOld = sup.store.upsertQuestion({
    kind: "stuck",
    dedupeKey: "stuck:coding:chat_a:merge-ready:03ca7656f64f90ce00104123ea563290ce70bcb3",
    threadKey: "coding:chat_a",
    prRef: "buildbetter-app/buildbetter#10325",
    title: "#10325 stuck. BuildBot3 full run failed. Help?",
    body: "same blockers",
    options: ["keep going", "stop"],
    createdAt: "2026-12-09T17:26:50.000Z"
  });
  const stuckNew = sup.store.upsertQuestion({
    kind: "stuck",
    dedupeKey: "stuck:coding:chat_b:merge-ready:03ca7656f64f90ce00104123ea563290ce70bcb3",
    threadKey: "coding:chat_b",
    prRef: "buildbetter-app/buildbetter#10325",
    title: "#10325 stuck. BuildBot3 full run failed. Help?",
    body: "same blockers",
    options: ["keep going", "stop"],
    createdAt: "2026-12-09T17:50:52.000Z"
  });

  const liveThread6470 = {
    key: "paseo:srv.ag6470",
    kind: "paseo",
    id: "ag6470",
    title: "Signals — PR #6470",
    agentStatus: "error",
    error: { kind: "error", text: "No conversation found", at: "2026-12-09T18:11:46.000Z" },
    lastActivityAt: "2026-12-09T18:11:46.000Z",
    prRefs: ["buildbetter-app/buildbetter#6470"],
    meta: {}
  };
  const liveChatA = { key: "coding:chat_a", kind: "coding", id: "chat_a", title: "#10325", agentStatus: "idle", prRefs: ["buildbetter-app/buildbetter#10325"], meta: {} };
  const liveChatB = { key: "coding:chat_b", kind: "coding", id: "chat_b", title: "#10325", agentStatus: "idle", prRefs: ["buildbetter-app/buildbetter#10325"], meta: {} };
  const liveGhost = { key: "coding:chat_ghost", kind: "coding", id: "chat_ghost", title: "Follow-up", agentStatus: "idle", prRefs: [], meta: {} };

  const prs = new Map([
    ["buildbetter-app/buildbetter#11195", { ref: "buildbetter-app/buildbetter#11195", number: 11195, state: "MERGED", mergedAt: "2026-12-06T20:25:49.000Z" }],
    ["buildbetter-app/buildbetter#6470", { ref: "buildbetter-app/buildbetter#6470", number: 6470, state: "OPEN" }],
    ["buildbetter-app/buildbetter#10325", { ref: "buildbetter-app/buildbetter#10325", number: 10325, state: "OPEN" }]
  ]);

  await sup.act([], {
    mode: "auto",
    byKey: new Map([
      [liveThread6470.key, liveThread6470],
      [liveChatA.key, liveChatA],
      [liveChatB.key, liveChatB],
      [liveGhost.key, liveGhost]
    ]),
    manager: null,
    started: clockMs,
    config: sup.config,
    items: [],
    prs,
    skipReview: true
  });

  const openIds = new Set(sup.store.openQuestions().map((q) => q.id));
  assert.equal(openIds.has(ghostQ.id), false, "merged #11195 ghost card must be retired even when prRef was null");
  assert.equal(openIds.has(errOld.id), false, "older duplicate session-error card must be superseded");
  assert.equal(openIds.has(errNew.id), true, "newest session-error card stays open");
  assert.equal(openIds.has(stuckOld.id), false, "older duplicate stuck card for same PR+head must be superseded");
  assert.equal(openIds.has(stuckNew.id), true, "newest stuck card stays open");
});
