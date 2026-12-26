import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createPaseoSource } from "../src/fleet/sources/paseo.js";

test("syncWorkBlockers surfaces unpinned normal-urgency blocked goals and >48h unassigned stalled goals without spamming low-signal blockers or open card duplicates", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-never-drop-wb-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-26T00:00:00.000Z");
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: false } },
    deps: { now: () => now }
  });

  // 1. Unpinned, normal-urgency blocked recovery goal MUST surface to Needs You
  const blockedRecovery = sup.activeWork.trackWork({
    dedupeKey: "recovery-dec15:buildbetter:prototypes",
    project: "BuildBetter",
    theme: "Prototypes",
    goal: "Make creating, finding and using prototypes clearer and more reliable.",
    state: "blocked",
    pinned: false,
    urgency: "normal",
    blocker: "No confirmed product UX owner.",
    nextAction: "Assign a Wave-1 UX worker."
  }).item;

  // 2. Unassigned named-project goal stalled >48h with no blocker MUST surface as · stalled
  const stalledGoalId = sup.activeWork.trackWork({
    dedupeKey: "recovery-dec15:zeroshot:memory",
    project: "ZeroShot",
    theme: "Memory and Glass",
    goal: "Reconcile Glass, Notion, team memory and ZeroShot plan.",
    state: "active",
    pinned: false,
    urgency: "normal"
  }).item.id;
  const stalledGoal = sup.activeWork.state.items.find((it) => it.id === stalledGoalId);
  stalledGoal.lastMeaningfulProgressAt = new Date(now - 72 * 3600_000).toISOString();
  stalledGoal.updatedAt = new Date(now - 72 * 3600_000).toISOString();
  stalledGoal.createdAt = new Date(now - 96 * 3600_000).toISOString();

  // 3. Low-signal "No Supervisor reply recorded" blocker on unpinned normal item MUST NOT spam
  sup.activeWork.trackWork({
    dedupeKey: "request:req_retry_noise",
    project: "BuildBetter",
    theme: "General",
    goal: "Check something random in chat.",
    state: "blocked",
    pinned: false,
    urgency: "normal",
    blocker: "No Supervisor reply recorded — tap Retry"
  });

  // 4. Low-signal "Open #needs-you decision" blocker MUST NOT spam
  sup.activeWork.trackWork({
    dedupeKey: "request:req_dup_needs_you",
    project: "BuildBetter",
    theme: "General",
    goal: "Open it again and get this going.",
    state: "blocked",
    pinned: false,
    urgency: "normal",
    blocker: "Open #needs-you decision waiting on your answer"
  });

  // 5. Blocked goal whose thread already has an open agent-card MUST suppress duplicate work-blocker
  sup.store.upsertQuestion({
    dedupeKey: "ask:existing-card-1",
    kind: "agent-ask",
    threadKey: "paseo:srv_test.carded",
    title: "Existing decision waiting",
    body: "Choose option A or B",
    options: ["A", "B"]
  });
  sup.activeWork.trackWork({
    dedupeKey: "recovery-dec15:buildbetter:carded",
    project: "BuildBetter",
    theme: "Carded Goal",
    goal: "Ship carded goal.",
    state: "blocked",
    pinned: false,
    urgency: "normal",
    threadKey: "paseo:srv_test.carded",
    blocker: "Waiting for decision."
  });

  sup.syncWorkBlockers();
  const openWbs = sup.store.openQuestions().filter((q) => q.kind === "work-blocker");
  assert.equal(openWbs.length, 2, `expected exactly 2 work-blockers, got ${openWbs.map((q) => q.title).join(", ")}`);

  const protoWb = openWbs.find((q) => q.meta?.workId === blockedRecovery.id);
  assert.ok(protoWb, "unpinned normal-urgency blocked recovery goal must surface");
  assert.match(protoWb.title, /Prototypes · blocked/);

  const stalledWb = openWbs.find((q) => q.meta?.workId === stalledGoal.id);
  assert.ok(stalledWb, ">48h unassigned stalled named-project goal must surface");
  assert.match(stalledWb.title, /Memory and Glass · stalled/);
  assert.match(stalledWb.body, /No active owner and no recorded progress for 3d\./);
});

test("pruneUnownedNoise archives fixture/repo rows and >72h unowned retry-noise request rows while preserving real goals", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-prune-noise-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-26T00:00:00.000Z");
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: false } },
    deps: { now: () => now }
  });

  const fixtureItem = sup.activeWork.trackWork({
    dedupeKey: "pr:fixture/repo#12",
    project: "repo",
    goal: "Fix fixture/repo test PR",
    prRef: "fixture/repo#12"
  }).item;

  const oldRetryId = sup.activeWork.trackWork({
    dedupeKey: "request:req_old_retry",
    project: "bb-recorder",
    goal: "whats going on with open PRs",
    state: "blocked",
    blocker: "No Supervisor reply recorded — tap Retry"
  }).item.id;
  const oldRetry = sup.activeWork.state.items.find((it) => it.id === oldRetryId);
  oldRetry.updatedAt = new Date(now - 90 * 3600_000).toISOString();
  oldRetry.createdAt = new Date(now - 90 * 3600_000).toISOString();

  const freshRetryId = sup.activeWork.trackWork({
    dedupeKey: "request:req_fresh_retry",
    project: "bb-recorder",
    goal: "Fix crash on startup",
    state: "blocked",
    blocker: "No Supervisor reply recorded — tap Retry"
  }).item.id;
  const freshRetry = sup.activeWork.state.items.find((it) => it.id === freshRetryId);
  freshRetry.updatedAt = new Date(now - 12 * 3600_000).toISOString();

  const recoveryId = sup.activeWork.trackWork({
    dedupeKey: "recovery-dec15:buildbetter:prototypes",
    project: "BuildBetter",
    theme: "Prototypes",
    goal: "Improve prototypes UX.",
    state: "blocked",
    blocker: "No confirmed owner."
  }).item.id;
  const recovery = sup.activeWork.state.items.find((it) => it.id === recoveryId);
  recovery.updatedAt = new Date(now - 260 * 3600_000).toISOString();

  const pruned = sup.activeWork.pruneUnownedNoise({ now });
  assert.ok(pruned.includes(fixtureItem.id), "fixture/repo leak should be pruned");
  assert.ok(pruned.includes(oldRetry.id), ">72h unowned retry-noise request should be pruned");
  assert.ok(!pruned.includes(freshRetry.id), "recent retry request should not be pruned yet");
  assert.ok(!pruned.includes(recovery.id), "recovery-* project goal must never be pruned");
});

test("createPaseoSource retains >168h closed Paseo agent when its threadKey is in pinnedThreadKeys", async () => {
  const now = Date.parse("2026-12-26T00:00:00.000Z");
  const oldUpdatedAt = new Date(now - 240 * 3600_000).toISOString();
  const pinnedId = "pinned-old-agent";
  const otherId = "unpinned-old-agent";
  const hydratedIds = [];
  const makeAgent = (id) => ({
    id,
    title: `Agent ${id}`,
    status: "closed",
    updatedAt: oldUpdatedAt,
    createdAt: oldUpdatedAt,
    archivedAt: null,
    cwd: "/tmp/repo",
    provider: "codex"
  });
  const factory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({
        self: { serverId: "srv_1", label: "Local", status: "online", enabled: true },
        hosts: [{ serverId: "srv_1", label: "Local", status: "online", enabled: true }]
      })
    },
    agents: {
      list: async () => ({
        entries: [
          { agent: makeAgent(pinnedId) },
          { agent: makeAgent(otherId) }
        ],
        pageInfo: { hasMore: false, nextCursor: null }
      }),
      ref: (id) => ({
        timeline: {
          refetch: async () => {
            hydratedIds.push(id);
            return { entries: [{ timestamp: oldUpdatedAt, item: { type: "assistant_message", text: "Done check." } }] };
          }
        }
      })
    }
  });
  const source = createPaseoSource({ factory, now: () => now });
  const threads = await source(
    { lookbackHours: 168, paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws", timeoutMs: 10000, historyPerScan: 10 } },
    { pinnedThreadKeys: new Set([`paseo:srv_1.${pinnedId}`]) }
  );
  const pinnedThread = threads.find((t) => t.key === `paseo:srv_1.${pinnedId}`);
  const otherThread = threads.find((t) => t.key === `paseo:srv_1.${otherId}`);
  assert.ok(pinnedThread, "pinned thread must be returned");
  assert.ok(otherThread, "other thread is in inventory");
  assert.equal(pinnedThread.agentStatus, "idle", "pinned >168h closed thread must stay idle instead of unknown");
  assert.equal(pinnedThread.excluded, null, "pinned >168h closed thread must not be excluded as closed");
  assert.equal(otherThread.excluded, "closed", "unpinned >168h closed thread stays excluded as closed");
  assert.ok(hydratedIds.includes(pinnedId), "pinned thread must be hydrated");
  assert.equal(hydratedIds[0], pinnedId, "pinned thread should be prioritized ahead of unpinned old closed chats");
});

test("owner request intake inherits store defaultPermittedNudges instead of hardcoding none", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-nudge-inherit-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: false } }
  });
  sup.store.savePreferences({ defaultPermittedNudges: "resume_owner" });
  const requests = sup.runtime?.requests ?? sup.requests;
  if (requests && typeof requests.record === "function") {
    requests.record({
      id: "req_inherit_test",
      text: "Fix the BuildBetter prototypes discovery flow and verify in staging",
      project: "BuildBetter",
      theme: "Prototypes",
      status: "active"
    });
    sup.ingestOwnerRequests();
    const item = sup.activeWork.state.items.find((it) => it.dedupeKey === "request:req_inherit_test");
    assert.ok(item, "expected request item to be tracked");
    assert.equal(item.permittedNudges, "resume_owner");
  } else {
    // Fallback check when supervisor uses default trackWork directly
    const tracked = sup.activeWork.trackWork({
      dedupeKey: "request:req_inherit_direct",
      project: "BuildBetter",
      goal: "Fix the BuildBetter prototypes discovery flow and verify in staging"
    }).item;
    assert.equal(tracked.permittedNudges, "resume_owner");
  }
});

test("orphan PR discovery and trackWork inherit store defaultPermittedNudges instead of hardcoding none", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-orphan-nudge-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: false } }
  });
  sup.store.savePreferences({ defaultPermittedNudges: "resume_owner" });
  const item = sup.activeWork.trackWork({
    dedupeKey: "pr:buildbetter-app/buildbetter#99999",
    project: "BuildBetter",
    goal: "Follow through on orphan PR buildbetter-app/buildbetter#99999",
    prRef: "buildbetter-app/buildbetter#99999"
  }).item;
  assert.equal(item.permittedNudges, "resume_owner");
  const explicitNone = sup.activeWork.trackWork({
    dedupeKey: "work:explicit-none-test",
    project: "BuildBetter",
    goal: "Hold until manually approved",
    permittedNudges: "none"
  }).item;
  assert.equal(explicitNone.permittedNudges, "none", "explicit permittedNudges: 'none' must remain respected");
});
