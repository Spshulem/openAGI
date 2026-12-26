import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTimersDead } from "../src/fleet/sources/buildbot3.js";
import { isSafeReadOnlyCommand } from "../src/fleet/precedent-memory.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("parseTimersDead recognizes modern BuildBot3 timers when legacy timers are absent", () => {
  const modernActive = [
    "NEXT                            LEFT LAST                              PASSED UNIT                      ACTIVATES",
    "Sat 2026-12-26 17:41:00 UTC      12s Sat 2026-12-26 17:40:01 UTC      46s ago openagi-watchdog.timer    openagi-watchdog.service",
    "Sat 2026-12-26 17:45:00 UTC 4min 12s Sat 2026-12-26 17:40:01 UTC      46s ago bb3-prod-aws-expire.timer bb3-prod-aws-expire.service",
    "Sat 2026-12-26 18:08:32 UTC    27min Sat 2026-12-26 17:38:32 UTC 2min 15s ago bb-prune.timer            bb-prune.service",
    "3 timers listed."
  ].join("\n");
  assert.deepEqual(parseTimersDead(modernActive), []);

  const modernOneDead = [
    "NEXT                            LEFT LAST                              PASSED UNIT                      ACTIVATES",
    "Sat 2026-12-26 17:41:00 UTC      12s Sat 2026-12-26 17:40:01 UTC      46s ago openagi-watchdog.timer    openagi-watchdog.service",
    "-                                  - Sat 2026-12-26 17:38:32 UTC            - bb-prune.timer            bb-prune.service",
    "2 timers listed."
  ].join("\n");
  assert.deepEqual(parseTimersDead(modernOneDead), ["bb-prune"]);
});

test("isSafeReadOnlyCommand allows read-only find with escaped grouping parens and rejects mutating find", () => {
  assert.equal(isSafeReadOnlyCommand("find . -type f \\( -name '*.aab' -o -name '*.apk' \\) -print | head -50"), true);
  assert.equal(isSafeReadOnlyCommand("find . -name '*.tmp' -delete"), false);
  assert.equal(isSafeReadOnlyCommand("find . -exec rm {} +"), false);
  assert.equal(isSafeReadOnlyCommand("find . --delete"), false);
  assert.equal(isSafeReadOnlyCommand("find ~/.ssh -type f"), false);
  assert.equal(isSafeReadOnlyCommand("ls \\'foo\\'"), false);
});

test("surfaceNudgeCapQuestion includes thread title when threadLabel is generic", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-nudge-cap-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir, config: { paseo: { enabled: false } } });
  const q = sup.surfaceNudgeCapQuestion("coding:chat_abc", {
    target: {
      key: "coding:chat_abc",
      repo: "Spshulem/openAGI",
      title: "Fix iOS push notifications",
      prRefs: []
    },
    count: 12,
    maxPerDay: 12
  });
  assert.ok(q, "expected nudge-cap question");
  assert.match(q.title, /Fix iOS push notifications/);
  assert.match(q.title, /paused auto-nudges \(12\/12 in 24h\)/);
});

test("act() auto-resolves older completed/owner-step card when a newer outcome card opens on the same threadKey", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-outcome-dedupe-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir, config: { paseo: { enabled: false } } });
  const threadKey = "paseo:srv_1.sales-t7";
  const oldCard = sup.store.upsertQuestion({
    dedupeKey: `completed:${threadKey}:t1`,
    kind: "completed",
    threadKey,
    title: "Sales T7: Dead Code, One-BoB M5 & Regex Purge",
    body: "Initial completion.",
    options: []
  });
  assert.equal(sup.store.question(oldCard.id).status, "open");
  const decision = {
    threadKey,
    action: "ask-user",
    playbook: null,
    question: {
      kind: "owner-step",
      dedupeKey: `owner-step:${threadKey}:t2`,
      threadKey,
      title: "Sales T7: Dead Code, One-BoB M5 & Regex Purge",
      body: "Ready for final owner merge check.",
      options: ["Approve"]
    }
  };
  await sup.act([decision], {
    mode: "autonomous",
    byKey: new Map([[threadKey, { key: threadKey, title: "Sales T7", agentStatus: "idle" }]]),
    manager: null,
    started: Date.now(),
    config: sup.config
  });
  assert.equal(sup.store.question(oldCard.id).status, "resolved");
  const openForThread = sup.store.openQuestions().filter((q) => q.threadKey === threadKey);
  assert.equal(openForThread.length, 1);
  assert.equal(openForThread[0].kind, "owner-step");
});

test("ActiveWork scan auto-archives settled orphan pr:* trackers while preserving goals and still-open PRs", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-orphan-archive-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir, config: { paseo: { enabled: false } } });
  const nowIso = new Date().toISOString();
  sup.activeWork.state.items.push(
    {
      id: "tw_settled_orphan",
      dedupeKey: "pr:buildbetter-app/buildbetter#100",
      project: "BuildBetter",
      repo: "buildbetter-app/buildbetter",
      goal: "Old merged orphan PR",
      prRef: "buildbetter-app/buildbetter#100",
      owner: { kind: "unassigned", threadKey: null, label: null, host: null },
      state: "active",
      pinned: false,
      archivedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso
    },
    {
      id: "tw_open_orphan",
      dedupeKey: "pr:buildbetter-app/buildbetter#101",
      project: "BuildBetter",
      repo: "buildbetter-app/buildbetter",
      goal: "Still open orphan PR",
      prRef: "buildbetter-app/buildbetter#101",
      owner: { kind: "unassigned", threadKey: null, label: null, host: null },
      state: "active",
      pinned: false,
      archivedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso
    },
    {
      id: "tw_goal_keep",
      kind: "goal",
      dedupeKey: "recovery-dec15:buildbetter:keep",
      project: "BuildBetter",
      repo: "buildbetter-app/buildbetter",
      goal: "Real goal stays open",
      prRef: "buildbetter-app/buildbetter#100",
      owner: { kind: "unassigned", threadKey: null, label: null, host: null },
      state: "active",
      pinned: false,
      archivedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso
    }
  );
  sup.inspectRepoStatus = async () => ({
    openPrs: [{ ref: "buildbetter-app/buildbetter#101", title: "Still open", isDraft: false, orphaned: true }],
    trackedPrs: [],
    recentlyMerged: []
  });
  await sup.activeWork.scanInventory({ maxRepos: 5, force: true });
  const settled = sup.activeWork.state.items.find((i) => i.id === "tw_settled_orphan");
  const open = sup.activeWork.state.items.find((i) => i.id === "tw_open_orphan");
  const goal = sup.activeWork.state.items.find((i) => i.id === "tw_goal_keep");
  assert.equal(settled.status, "archived");
  assert.equal(settled.archivedReason, "orphan_pr_settled");
  assert.notEqual(open.status, "archived");
  assert.notEqual(goal.status, "archived");
});
