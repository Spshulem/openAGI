import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildDecisionContext } from "../src/fleet/decision-context.js";
import { buildDecisionView, cleanDecisionProse, cleanSuggestedReplies } from "../src/fleet/decision-view.js";
import { ActiveWorkManager, classifyOperationalBlockerDomain } from "../src/fleet/active-work.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tmpDir(prefix = "openagi-clarity-steward-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// Part A: Decision Card Clarity & Anti-Garbage Synthesis
// ---------------------------------------------------------------------------

test("decision context strips internal Supervisor triage reasons and never starts mid-word on long summaries", () => {
  const longPrefix = "Earlier QA run checked all read endpoints and confirmed workspace metadata. ".repeat(14);
  const tail = "Next step: deal and company moves were only previewed on staging. Want me to open a follow-up PR for suspended-member task listing if you want?";
  const ctx = buildDecisionContext({
    question: {
      id: "fq_clarity_1",
      kind: "agent-ask",
      title: "crm-sync #10728: follow up?",
      body: "Yes or no?",
      options: ["Yes", "No"],
      reviewedAt: "2026-12-02T10:00:00Z",
      reviewReason: "guarded: agent asked after attached PR merged/closed; review said optional follow-up PR offer"
    },
    prMeta: {
      ref: "acme/crm-sync#10728",
      title: "Support CRM task reassignment",
      state: "MERGED"
    },
    agentSummary: `${longPrefix}${tail}`
  });

  // Goal falls back to PR title when no other goal source is provided.
  assert.match(ctx.goal ?? "", /PR #10728: Support CRM task reassignment/);
  // Internal triage note must never leak into verified bullets.
  assert.doesNotMatch(ctx.verified ?? "", /guarded:/i);
  // Concrete agent offer recovered as the decision instead of leaving decision unknown.
  assert.match(ctx.decision ?? "", /follow-up PR for suspended-member task listing/i);
  // Long summary tail starts cleanly on a sentence/word boundary (no chopped "Eal can be..." fragments).
  assert.ok(ctx.changed && !/^(?:\.\.\.|…|[a-z]{1,4}\s)/.test(ctx.changed), `unexpected chopped tail: ${ctx.changed}`);

  const view = buildDecisionView({
    ctx,
    options: ["Yes", "No"],
    prContext: { ref: "acme/crm-sync#10728", title: "Support CRM task reassignment", state: "MERGED" }
  });
  assert.equal(view.goal.unknown, false);
  assert.equal(view.decision.unknown, false);
  assert.ok(!view.status.done.some((line) => /guarded:/i.test(line)));
});

test("decision view enriches Goal with PR title cleanly and drops flattened QA pipe-table residue while preserving shell pipes", () => {
  const qaNoise = [
    "Read objects, members, deals — Result: Pass Create the [QA #10728] task — Result: Pass; confirmed it.",
    "...he previewed plan | Pass; the move succeeded | Run the same plan a second time: Refused.",
    "Run cat app.log | grep error | wc -l to confirm."
  ].join(" ");
  const cleaned = cleanDecisionProse(qaNoise);
  assert.doesNotMatch(cleaned, /Result:\s*Pass/i);
  assert.doesNotMatch(cleaned, /he previewed plan/i);
  assert.match(cleaned, /cat app\.log \| grep error \| wc -l/);

  const view = buildDecisionView({
    ctx: {
      goal: "Prepare PR #10596 for final verification.",
      status: "Checks failed due to shared runner saturation.",
      decision: "Authorize one verification retry once capacity opens."
    },
    options: ["Approve one more run", "Hold"],
    recommendation: { option: "Approve one more run", why: "The same suite passed on another runner." },
    prContext: { ref: "acme/app#10596", title: "Ship bound tool for stream chat", state: "OPEN" }
  });
  assert.match(view.goal.text ?? "", /Prepare PR #10596 for final verification \(Ship bound tool for stream chat\)/);
  assert.doesNotMatch(view.goal.text ?? "", /PR #10596 \(PR #10596:/);
});

test("cleanSuggestedReplies filters internal entity IDs, stale unrelated PR threads, and blanket approvals on unknown decisions", () => {
  const unknownView = buildDecisionView({
    ctx: { status: "Agent paused after inspecting files." },
    options: ["Yes", "No"],
    prContext: { ref: "acme/app#10523", title: "Fix inbox pagination", state: "OPEN" }
  });
  assert.equal(unknownView.decision.unknown, true);

  const filtered = cleanSuggestedReplies([
    "Route them to Supervisor 8191dbf6",
    "Open the acme #7913 thread",
    "Approved — finish all remaining in-scope items",
    "Keep all six uploads untouched",
    "Open the acme #10523 thread"
  ], unknownView);

  assert.deepEqual(filtered, [
    "Keep all six uploads untouched",
    "Open the acme #10523 thread"
  ]);
});

// ---------------------------------------------------------------------------
// Part B: Standing Service-Owner Stewards & Inter-Agent Ops Delegation
// ---------------------------------------------------------------------------

test("classifyOperationalBlockerDomain identifies safe operational blockers and strictly rejects destructive DB/data volume deletes", () => {
  assert.equal(classifyOperationalBlockerDomain("Build failed: No space left on device (4 GiB free, below admission floor)"), "disk_cleanup");
  assert.equal(classifyOperationalBlockerDomain("PR blocked: shared runner capacity limit hit across 4 jobs"), "runner_capacity");
  assert.equal(classifyOperationalBlockerDomain("CI outage: load balancer unhealthy on staging"), "ci_infra");
  assert.equal(classifyOperationalBlockerDomain("Webhook daemon crashed and health check failing"), "service_monitoring");

  // Hard safety boundary: destructive storage operations must NEVER classify as safe cleanup.
  assert.equal(classifyOperationalBlockerDomain("Disk full — should I delete the production database?"), null);
  assert.equal(classifyOperationalBlockerDomain("Disk full — should I delete the postgres data volume?"), null);
  assert.equal(classifyOperationalBlockerDomain("Out of storage: prune persistent database volumes?"), null);
  assert.equal(classifyOperationalBlockerDomain("No space left on device; drop table audit_logs to recover?"), null);
  assert.equal(classifyOperationalBlockerDomain("Should we ship dark mode for settings?"), null);
  assert.equal(classifyOperationalBlockerDomain("Fix disk space indicator in the settings dashboard"), null);
});

test("ActiveWorkManager persists standing service-owner responsibilities and matches Tier 1 explicit and Tier 2 discovered stewards safely", () => {
  const dir = tmpDir();
  try {
    const manager = new ActiveWorkManager({ dir, now: () => Date.parse("2026-12-02T16:00:00Z") });
    const created = manager.trackWork({
      project: "Infra",
      goal: "Keep Linux builder host disk space healthy and clean up stale caches",
      kind: "standing",
      responsibilities: ["disk_cleanup", "runner_capacity"],
      hostScope: "srv_linux_a",
      threadKey: "paseo:srv_linux_a.ops_steward"
    });
    assert.equal(created.item.kind, "standing");
    assert.deepEqual(created.item.responsibilities, ["disk_cleanup", "runner_capacity"]);
    assert.equal(created.item.hostScope, "srv_linux_a");

    // Updating the standing item preserves kind, responsibilities, and hostScope.
    const updated = manager.trackWork({
      id: created.item.id,
      project: "Infra",
      goal: "Keep Linux builder host disk space healthy and clean up stale caches",
      nextAction: "Monitor free disk GiB"
    });
    assert.equal(updated.item.kind, "standing");
    assert.deepEqual(updated.item.responsibilities, ["disk_cleanup", "runner_capacity"]);
    assert.equal(updated.item.hostScope, "srv_linux_a");

    // Standing items must never be demoted to archive_candidate even when old/idle.
    const futureManager = new ActiveWorkManager({ dir, now: () => Date.parse("2026-12-20T16:00:00Z") });
    const projectedFuture = futureManager.projectAllItems().find((it) => it.id === created.item.id);
    assert.equal(projectedFuture?.kind, "standing");
    assert.notEqual(projectedFuture?.followThroughState, "archive_candidate");

    // Tier 1 matches same-host blocker and does not cross to a different host.
    const threadsByKey = new Map([
      ["paseo:srv_linux_a.ops_steward", { key: "paseo:srv_linux_a.ops_steward", kind: "paseo", title: "Infra disk steward", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_linux_a" } }],
      ["paseo:srv_linux_b.ops_disc", { key: "paseo:srv_linux_b.ops_disc", kind: "paseo", title: "remote-dev: Linux host disk cleanup and hardening", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_linux_b" } }],
      ["paseo:srv_linux_b.feature", { key: "paseo:srv_linux_b.feature", kind: "paseo", title: "Fix billing checkout disk widget", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_linux_b" } }]
    ]);

    const tier1 = manager.findStewardForBlocker({
      blockerText: "No space left on device during docker build",
      host: "srv_linux_a",
      excludeThreadKey: "paseo:srv_linux_a.worker_1",
      threadsByKey
    });
    assert.equal(tier1?.source, "standing_steward");
    assert.equal(tier1?.threadKey, "paseo:srv_linux_a.ops_steward");

    // Different host falls through Tier 1 (hostScope mismatch) to Tier 2 local ops session discovery.
    // Also verify prefix-overlapping host IDs (srv_linux_ab vs srv_linux_a) do NOT falsely match!
    const prefixHostMismatch = manager.findStewardForBlocker({
      blockerText: "No space left on device during docker build",
      host: "srv_linux_ab",
      excludeThreadKey: "paseo:srv_linux_ab.worker_1",
      threadsByKey
    });
    assert.equal(prefixHostMismatch, null, "srv_linux_a steward must not match distinct host srv_linux_ab");

    const tier2 = manager.findStewardForBlocker({
      blockerText: "Out of storage: 2 GiB free on build runner",
      host: "srv_linux_b",
      excludeThreadKey: "paseo:srv_linux_b.worker_1",
      threadsByKey
    });
    assert.equal(tier2?.source, "discovered_ops_session");
    assert.equal(tier2?.threadKey, "paseo:srv_linux_b.ops_disc");

    // Watch-only ops session is never selected.
    threadsByKey.get("paseo:srv_linux_b.ops_disc").watchOnly = true;
    const blockedTier2 = manager.findStewardForBlocker({
      blockerText: "Out of storage: 2 GiB free on build runner",
      host: "srv_linux_b",
      excludeThreadKey: "paseo:srv_linux_b.worker_1",
      threadsByKey
    });
    assert.equal(blockedTier2, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FleetSupervisor delegates operational disk blockers to standing steward with 30m coalescing, single-shot escalation, and Red-Line safety", async () => {
  const dir = tmpDir();
  let nowMs = Date.parse("2026-12-02T16:00:00Z");
  const delivered = [];
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 5 } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async (args) => {
            delivered.push(args);
            return { status: "sent", route: args.route };
          }
        }
      }
    });

    // Register a standing disk steward on host srv_local.
    sup.activeWork.trackWork({
      project: "Infra",
      goal: "Maintain free disk space and clean stale build caches",
      kind: "standing",
      responsibilities: ["disk_cleanup"],
      hostScope: "srv_local",
      threadKey: "paseo:srv_local.ops_disk"
    });

    const stewardThread = {
      key: "paseo:srv_local.ops_disk",
      kind: "paseo",
      title: "Ops: Host disk cleanup steward",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const worker1 = {
      key: "paseo:srv_local.worker_1",
      kind: "paseo",
      title: "Feature A verification",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const worker2 = {
      key: "paseo:srv_local.worker_2",
      kind: "paseo",
      title: "Feature B verification",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const byKey = new Map([
      [stewardThread.key, stewardThread],
      [worker1.key, worker1],
      [worker2.key, worker2]
    ]);

    // Raise two disk-full blockers + one destructive DB-volume ask + one PR merge ask.
    const qDisk1 = sup.store.upsertQuestion({
      dedupeKey: "disk-1",
      kind: "agent-ask",
      threadKey: worker1.key,
      title: "Verification blocked: No space left on device (3 GiB free)",
      body: "Cannot start test containers because host disk space is below admission floor.",
      options: ["Clean host disk", "Hold"]
    });
    const qDisk2 = sup.store.upsertQuestion({
      dedupeKey: "disk-2",
      kind: "agent-ask",
      threadKey: worker2.key,
      title: "Build failed: Out of storage on host runner",
      body: "Docker build cache filled the disk.",
      options: ["Retry after cleanup", "Hold"]
    });
    const qDbDelete = sup.store.upsertQuestion({
      dedupeKey: "db-del",
      kind: "agent-ask",
      threadKey: worker1.key,
      title: "Disk full: delete the postgres data volume to recover space?",
      body: "Should I delete the postgres data volume?",
      options: ["Delete postgres data volume", "Keep"]
    });
    const qMerge = sup.store.upsertQuestion({
      dedupeKey: "merge-1",
      kind: "agent-ask",
      mergeAsk: true,
      threadKey: worker2.key,
      title: "Disk checks green — merge PR #412?",
      body: "Ready to merge PR #412 into main.",
      options: ["Merge PR #412", "Hold"]
    });
    const qSettledPr = sup.store.upsertQuestion({
      dedupeKey: "disk-settled",
      kind: "agent-ask",
      threadKey: worker1.key,
      prRef: "acme/app#410",
      title: "Verification blocked: No space left on device (2 GiB free)",
      body: "Disk full on PR #410.",
      options: ["Clean host disk", "Hold"]
    });

    const prs = new Map([
      ["acme/app#410", { ref: "acme/app#410", state: "MERGED", mergedAt: "2026-12-02T16:05:00Z" }]
    ]);

    const attempted = new Set();
    const res1 = await sup.delegateOperationalBlockers(
      [{ id: qDisk1.id }, { id: qDisk2.id }, { id: qDbDelete.id }, { id: qMerge.id }, { id: qSettledPr.id }],
      { byKey, prs, unreadPrs: new Set(), started: nowMs, config: sup.config, deferUi: false, typedInto: new Set(), attempted, sends: 0 }
    );

    // Both safe disk blockers delegated, ONLY ONE message sent to the steward (coalesced!),
    // destructive DB delete, PR merge, and already-merged PR ask untouched.
    assert.equal(res1.sentCount, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].thread.key, stewardThread.key);
    assert.equal(delivered[0].playbook, "steward:disk_cleanup");
    assert.match(delivered[0].message, /on host srv_local/i, "delegated message must name the affected host");
    assert.match(delivered[0].message, /Do NOT delete persistent database\/data volumes/i);
    assert.equal(res1.delegatedIds.has(qDisk1.id), true);
    assert.equal(res1.delegatedIds.has(qDisk2.id), true);
    assert.equal(res1.delegatedIds.has(qDbDelete.id), false);
    assert.equal(res1.delegatedIds.has(qMerge.id), false);
    assert.equal(res1.delegatedIds.has(qSettledPr.id), false);
    assert.ok(sup.store.question(qDisk1.id)?.snoozedUntil);
    assert.ok(sup.store.question(qDisk2.id)?.snoozedUntil);
    assert.equal(sup.store.question(qDbDelete.id)?.snoozedUntil ?? null, null);
    assert.equal(sup.store.question(qMerge.id)?.snoozedUntil ?? null, null);
    assert.ok(sup.store.state.actions.some((a) => a.kind === "steward-delegation" && a.threadKey === stewardThread.key));

    // After the 1-hour snooze expires AND the supervisor restarts from disk,
    // qDisk1 must STILL remember its persisted single-delegation marker and
    // escalate cleanly to Needs You instead of re-delegating in a loop!
    nowMs += 65 * 60_000;
    const restartedSup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 5 } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async (args) => {
            delivered.push(args);
            return { status: "sent", route: args.route };
          }
        }
      }
    });
    assert.ok(restartedSup.store.question(qDisk1.id)?.stewardDelegation?.at);
    const res2 = await restartedSup.delegateOperationalBlockers(
      [{ id: qDisk1.id }],
      { byKey, prs, unreadPrs: new Set(), started: nowMs, config: restartedSup.config, deferUi: false, typedInto: new Set(), attempted: new Set(), sends: 0 }
    );
    assert.equal(res2.sentCount, 0);
    assert.equal(res2.delegatedIds.size, 0);
    assert.equal(delivered.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("decision context prefers explicit Owner action over inferred agent offer sentences", () => {
  const ctx = buildDecisionContext({
    question: {
      id: "fq_owner_action_1",
      kind: "agent-ask",
      title: "Proceed?",
      body: "Proceed?",
      options: []
    },
    agentSummary: "I'll retry the PR checks once authentication is restored.\nOwner action: Complete SSO on the runner."
  });
  assert.equal(ctx.decision, "Do this yourself: Complete SSO on the runner.");
  assert.ok(ctx.options.some((o) => o.label === "Done"));
  assert.ok(ctx.options.some((o) => o.label === "Not now"));
});

test("steward discovery excludes feature-PR sessions and honors snoozed and permittedNudges restrictions", () => {
  const dir = tmpDir();
  const nowMs = Date.parse("2026-12-02T16:00:00Z");
  try {
    const manager = new ActiveWorkManager({ dir, now: () => nowMs });
    // Feature session whose title happens to mention both "infra" and "disk cleanup".
    const featurePrThread = {
      key: "paseo:srv_local.feature_pr",
      kind: "paseo",
      title: "Fix disk cleanup in infra dashboard",
      branch: "fix/infra-disk-ui",
      prRefs: ["acme/app#881"],
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const restrictedOpsThread = {
      key: "paseo:srv_local.ops_restricted",
      kind: "paseo",
      title: "remote-dev: Linux host disk cleanup and hardening",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const threadsByKey = new Map([
      [featurePrThread.key, featurePrThread],
      [restrictedOpsThread.key, restrictedOpsThread]
    ]);

    // Register the ops session as a standing steward with permittedNudges: "none" AND a future snooze.
    manager.trackWork({
      project: "Infra",
      goal: "Host disk cleanup steward",
      kind: "standing",
      responsibilities: ["disk_cleanup"],
      permittedNudges: "none",
      state: "snoozed",
      snoozedUntil: "2026-12-03T16:00:00Z",
      hostScope: "srv_local",
      threadKey: restrictedOpsThread.key
    });

    // Neither the restricted standing steward (even via Tier 2 fallback!) nor
    // the feature-PR coding session may be selected.
    const found = manager.findStewardForBlocker({
      blockerText: "No space left on device during build",
      host: "srv_local",
      excludeThreadKey: "paseo:srv_local.worker_1",
      threadsByKey,
      nowMs
    });
    assert.equal(found, null);

    // Even with no tracked items, a feature-PR coding session with title
    // "Fix disk cleanup in infra dashboard" is never selected by discovery.
    const cleanDir = tmpDir();
    try {
      const cleanMgr = new ActiveWorkManager({ dir: cleanDir, now: () => nowMs });
      const onlyFeature = cleanMgr.findStewardForBlocker({
        blockerText: "No space left on device during build",
        host: "srv_local",
        excludeThreadKey: "paseo:srv_local.worker_1",
        threadsByKey: new Map([[featurePrThread.key, featurePrThread]]),
        nowMs
      });
      assert.equal(onlyFeature, null);
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("service_monitoring steward coalesces duplicate alerts for the same service without swallowing distinct services", async () => {
  const dir = tmpDir();
  const nowMs = Date.parse("2026-12-02T16:00:00Z");
  const delivered = [];
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 5 } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async (args) => {
            delivered.push(args);
            return { status: "sent", route: args.route };
          }
        }
      }
    });

    sup.activeWork.trackWork({
      project: "Infra",
      goal: "Monitor production staging services and webhooks",
      kind: "standing",
      responsibilities: ["service_monitoring"],
      threadKey: "paseo:srv_local.ops_svc"
    });

    const stewardThread = {
      key: "paseo:srv_local.ops_svc",
      kind: "paseo",
      title: "Ops: Service monitoring steward",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const w1 = { key: "paseo:srv_local.w1", kind: "paseo", title: "Checkout tests", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } };
    const w2 = { key: "paseo:srv_local.w2", kind: "paseo", title: "Login tests", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } };
    const w3 = { key: "paseo:srv_local.w3", kind: "paseo", title: "Billing tests", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } };
    const byKey = new Map([
      [stewardThread.key, stewardThread],
      [w1.key, w1],
      [w2.key, w2],
      [w3.key, w3]
    ]);

    const qPayments1 = sup.store.upsertQuestion({
      dedupeKey: "svc-pay-1",
      kind: "agent-ask",
      threadKey: w1.key,
      title: "Service down: payments-api",
      body: "Health check failing for payments-api.",
      options: ["Inspect", "Hold"]
    });
    const qAuth = sup.store.upsertQuestion({
      dedupeKey: "svc-auth-1",
      kind: "agent-ask",
      threadKey: w2.key,
      title: "Service down: auth-api",
      body: "Health check failing for auth-api.",
      options: ["Inspect", "Hold"]
    });
    const qPayments2 = sup.store.upsertQuestion({
      dedupeKey: "svc-pay-2",
      kind: "agent-ask",
      threadKey: w3.key,
      title: "Service down: payments-api",
      body: "Second session hit payments-api outage.",
      options: ["Inspect", "Hold"]
    });

    const res = await sup.delegateOperationalBlockers(
      [{ id: qPayments1.id }, { id: qAuth.id }, { id: qPayments2.id }],
      { byKey, prs: new Map(), unreadPrs: new Set(), started: nowMs, config: sup.config, deferUi: false, typedInto: new Set(), attempted: new Set(), sends: 0 }
    );

    // Distinct services (payments-api and auth-api) BOTH delivered; duplicate payments-api coalesced!
    assert.equal(res.sentCount, 2);
    assert.equal(delivered.length, 2);
    assert.match(delivered[0].message, /payments-api/i);
    assert.match(delivered[1].message, /auth-api/i);
    assert.equal(res.delegatedIds.size, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("steward delegation forwards body incident details for generic titles and skips archived sessions gone from the current scan", async () => {
  const dir = tmpDir();
  const nowMs = Date.parse("2026-12-02T16:00:00Z");
  const delivered = [];
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 5 } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async (args) => {
            delivered.push(args);
            return { status: "sent", route: args.route };
          }
        }
      }
    });

    sup.activeWork.trackWork({
      project: "Infra",
      goal: "Monitor services and webhooks",
      kind: "standing",
      responsibilities: ["service_monitoring"],
      threadKey: "paseo:srv_local.ops_svc"
    });

    const stewardThread = {
      key: "paseo:srv_local.ops_svc",
      kind: "paseo",
      title: "Ops: Service monitoring steward",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const liveWorker = {
      key: "paseo:srv_local.live_worker",
      kind: "paseo",
      title: "Checkout integration tests",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const archivedWorker = {
      key: "paseo:srv_local.archived_worker",
      kind: "paseo",
      title: "Archived session",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    // Archived worker exists ONLY in knownThreads cache, NOT in the current scan's byKey!
    sup.knownThreads.set(archivedWorker.key, archivedWorker);
    const byKey = new Map([
      [stewardThread.key, stewardThread],
      [liveWorker.key, liveWorker]
    ]);

    const qGenericTitle = sup.store.upsertQuestion({
      dedupeKey: "generic-body-svc",
      kind: "agent-ask",
      threadKey: liveWorker.key,
      title: "Need your input",
      body: "Service down: payments-api is returning 503 on health checks.",
      options: ["Inspect", "Hold"]
    });
    const qGoneWorker = sup.store.upsertQuestion({
      dedupeKey: "gone-worker-svc",
      kind: "agent-ask",
      threadKey: archivedWorker.key,
      title: "Service down: legacy-api",
      body: "Health check failing for legacy-api.",
      options: ["Inspect", "Hold"]
    });

    const res = await sup.delegateOperationalBlockers(
      [{ id: qGenericTitle.id }, { id: qGoneWorker.id }],
      { byKey, prs: new Map(), unreadPrs: new Set(), started: nowMs, config: sup.config, deferUi: false, typedInto: new Set(), attempted: new Set(), sends: 0 }
    );

    assert.equal(res.sentCount, 1);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].message, /payments-api/i, "delegated message must include incident details from question body");
    assert.equal(res.delegatedIds.has(qGenericTitle.id), true);
    assert.equal(res.delegatedIds.has(qGoneWorker.id), false, "session missing from current uncapped scan must not wake steward");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit standing responsibilities override shared-project keywords, completed standing items leave active work, and failed steward deliveries are bounded per tick", async () => {
  const dir = tmpDir();
  const nowMs = Date.parse("2026-12-02T16:00:00Z");
  try {
    const manager = new ActiveWorkManager({ dir, now: () => nowMs });
    // Two standing stewards under the SAME project ("Infra"): disk-only first, service_monitoring second.
    const diskSteward = manager.trackWork({
      project: "Infra",
      goal: "Host disk hygiene",
      kind: "standing",
      responsibilities: ["disk_cleanup"],
      threadKey: "paseo:srv_local.disk_only"
    });
    const svcSteward = manager.trackWork({
      project: "Infra",
      goal: "Monitor APIs",
      kind: "standing",
      responsibilities: ["service_monitoring"],
      threadKey: "paseo:srv_local.svc_only"
    });

    const threadsByKey = new Map([
      ["paseo:srv_local.disk_only", { key: "paseo:srv_local.disk_only", kind: "paseo", title: "Disk steward", agentStatus: "idle", meta: { isLocalHost: true } }],
      ["paseo:srv_local.svc_only", { key: "paseo:srv_local.svc_only", kind: "paseo", title: "Service steward", agentStatus: "idle", meta: { isLocalHost: true } }]
    ]);

    // Explicit responsibilities on diskSteward must NOT be overridden by its "Infra" project name!
    const picked = manager.findStewardForBlocker({
      blockerText: "Service down: payments-api",
      excludeThreadKey: "paseo:srv_local.worker_1",
      threadsByKey,
      nowMs
    });
    assert.equal(picked?.threadKey, "paseo:srv_local.svc_only");

    // Explicitly completing/retiring a standing item via confirm_done removes it from active work
    // AND prevents Tier 2 auto-discovery from reactivating it via its session title.
    await manager.actOnWork(diskSteward.item.id, { op: "confirm_done" });
    const activeOnly = manager.getActiveWork({ includeDone: false });
    assert.equal(activeOnly.items.some((it) => it.id === diskSteward.item.id), false, "retired standing item must leave active work");
    const withDone = manager.getActiveWork({ includeDone: true });
    assert.equal(withDone.items.find((it) => it.id === diskSteward.item.id)?.followThroughState, "done");
    const retiredRediscovery = manager.findStewardForBlocker({
      blockerText: "No space left on device during build",
      excludeThreadKey: "paseo:srv_local.worker_1",
      threadsByKey: new Map([
        ["paseo:srv_local.disk_only", { key: "paseo:srv_local.disk_only", kind: "paseo", title: "Ops: disk cleanup steward", agentStatus: "idle", meta: { isLocalHost: true } }]
      ]),
      nowMs
    });
    assert.equal(retiredRediscovery, null, "retired standing steward must not be reactivated by Tier 2 discovery");

    // Failed steward deliveries must be bounded per tick (max 1 attempt with maxSendsPerTick: 1,
    // and never retrying the same failed steward across 10 open blockers in one tick).
    let deliverCalls = 0;
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 1 } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async () => {
            deliverCalls += 1;
            return { status: "failed", route: "paseo-send", detail: "steward unreachable" };
          }
        }
      }
    });
    sup.activeWork.trackWork({
      project: "Infra",
      goal: "Monitor APIs",
      kind: "standing",
      responsibilities: ["service_monitoring"],
      threadKey: "paseo:srv_local.svc_only"
    });
    const byKey = new Map([
      ["paseo:srv_local.svc_only", { key: "paseo:srv_local.svc_only", kind: "paseo", title: "Service steward", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } }]
    ]);
    const toNotify = [];
    for (let i = 1; i <= 10; i += 1) {
      const wKey = `paseo:srv_local.worker_${i}`;
      byKey.set(wKey, { key: wKey, kind: "paseo", title: `Worker ${i}`, agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } });
      const q = sup.store.upsertQuestion({
        dedupeKey: `svc-down-${i}`,
        kind: "agent-ask",
        threadKey: wKey,
        title: `Service down: svc-${i}-api`,
        body: `Health check failing on svc-${i}-api.`,
        options: ["Inspect", "Hold"]
      });
      toNotify.push({ id: q.id });
    }
    const res = await sup.delegateOperationalBlockers(toNotify, {
      byKey,
      prs: new Map(),
      unreadPrs: new Set(),
      started: nowMs,
      config: sup.config,
      deferUi: false,
      typedInto: new Set(),
      attempted: new Set(),
      sends: 0
    });
    assert.equal(deliverCalls, 1, "failed steward deliveries must be bounded to 1 attempt with maxSendsPerTick: 1");
    assert.equal(res.sentCount, 0);
    assert.equal(res.delegatedIds.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("decision context does not resurface an already-answered historical offer from an earlier assistant turn", () => {
  const ctx = buildDecisionContext({
    question: {
      id: "fq_stale_offer",
      kind: "agent-ask",
      title: "Proceed?",
      body: "Yes or no?",
      options: ["Yes", "No"]
    },
    recentMessages: [
      { role: "assistant", text: "I'll open a follow-up PR if you want." },
      { role: "user", text: "Yes, open it." },
      { role: "assistant", text: "The follow-up PR is now open and checks are green. Waiting for review." }
    ]
  });
  assert.doesNotMatch(ctx.decision ?? "", /open a follow-up PR/i);
  assert.equal(ctx.decision, null);

  // Concrete non-question titles and non-generic options must not be overridden
  // by an unrelated follow-up offer in the agent summary.
  const concreteTitleCtx = buildDecisionContext({
    question: {
      id: "fq_concrete_title",
      kind: "agent-ask",
      title: "Choose PostgreSQL or SQLite for the production store",
      body: "",
      options: ["PostgreSQL", "SQLite"]
    },
    agentSummary: "I'll run the migration tests in a follow-up PR if you want."
  });
  assert.equal(concreteTitleCtx.decision, "Choose PostgreSQL or SQLite for the production store");
});

test("steward delegation preserves mixed multi-question asks and restores blockers when background CLI delivery fails", async () => {
  const dir = tmpDir();
  const nowMs = Date.parse("2026-12-02T16:00:00Z");
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });
  const delivered = [];
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 5 } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async (args) => {
            delivered.push(args);
            return { status: "sent", route: args.route, done: donePromise };
          }
        }
      }
    });
    sup.activeWork.trackWork({
      project: "Infra",
      goal: "Host disk cleanup steward",
      kind: "standing",
      responsibilities: ["disk_cleanup"],
      threadKey: "paseo:srv_local.ops_disk"
    });
    const stewardThread = {
      key: "paseo:srv_local.ops_disk",
      kind: "paseo",
      title: "Ops: Host disk cleanup",
      agentStatus: "idle",
      meta: { isLocalHost: true, serverId: "srv_local" }
    };
    const wMixed = { key: "paseo:srv_local.w_mixed", kind: "paseo", title: "Export feature", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } };
    const wPure = { key: "paseo:srv_local.w_pure", kind: "paseo", title: "Build check", agentStatus: "idle", meta: { isLocalHost: true, serverId: "srv_local" } };
    const byKey = new Map([
      [stewardThread.key, stewardThread],
      [wMixed.key, wMixed],
      [wPure.key, wPure]
    ]);

    // Mixed ask: disk cleanup + unrelated export format decision -> MUST NOT be delegated or hidden!
    const qMixed = sup.store.upsertQuestion({
      dedupeKey: "mixed-disk-export",
      kind: "agent-ask",
      threadKey: wMixed.key,
      title: "Two questions before continuing",
      body: "Disk full: should we clean the build cache? Should the new export format be CSV or JSON?",
      options: ["Clean cache + CSV", "Clean cache + JSON", "Hold"]
    });
    // Pure disk ask whose background CLI delivery fails asynchronously (`delivery.done -> false`).
    const qPure = sup.store.upsertQuestion({
      dedupeKey: "pure-disk-bg-fail",
      kind: "agent-ask",
      threadKey: wPure.key,
      title: "Build blocked: No space left on device",
      body: "3 GiB free on host disk.",
      options: ["Clean cache", "Hold"]
    });
    const reopenedOutreachIds = [];
    const origReopenOutreach = sup.reopenOutreach.bind(sup);
    sup.reopenOutreach = (q) => {
      if (q?.id) reopenedOutreachIds.push(q.id);
      return origReopenOutreach(q);
    };

    // When the steward has a queued owner instruction, delegation must defer so
    // the owner's reply reaches the steward first!
    const qStewardHold = sup.store.upsertQuestion({
      dedupeKey: "steward-owner-hold",
      kind: "agent-ask",
      threadKey: stewardThread.key,
      title: "Proceed with cleanup?",
      body: "Ready to run cleanup.",
      options: ["Hold", "Run"]
    });
    sup.store.queueAnswer(qStewardHold.id, "Hold", "Hold cleanup until snapshot finishes");
    const deferredRes = await sup.delegateOperationalBlockers(
      [{ id: qPure.id }],
      { byKey, prs: new Map(), unreadPrs: new Set(), started: nowMs, config: sup.config, deferUi: false, typedInto: new Set(), attempted: new Set(), sends: 0 }
    );
    assert.equal(deferredRes.delegatedIds.size, 0, "must defer delegation while steward has a queued owner reply");
    assert.equal(delivered.length, 0);
    // Clear the queued owner reply so delegation proceeds normally below.
    sup.store.settleQueuedAnswer(qStewardHold.id, "sent");

    const res = await sup.delegateOperationalBlockers(
      [{ id: qMixed.id }, { id: qPure.id }],
      { byKey, prs: new Map(), unreadPrs: new Set(), started: nowMs, config: sup.config, deferUi: false, typedInto: new Set(), attempted: new Set(), sends: 0 }
    );
    assert.equal(res.delegatedIds.has(qMixed.id), false, "mixed multi-question ask must stay visible in Needs You");
    assert.equal(res.delegatedIds.has(qPure.id), true);
    assert.equal(delivered.length, 1);
    assert.ok(sup.store.question(qPure.id)?.snoozedUntil);
    assert.ok(sup.store.question(qPure.id)?.stewardDelegation?.at);

    // Simulate background spawn failure (`delivery.done` resolves false).
    resolveDone(false);
    await new Promise((r) => setTimeout(r, 30));

    const restored = sup.store.question(qPure.id);
    assert.equal(restored?.snoozedUntil ?? null, null, "failed background send must unsnooze blocker");
    assert.equal(restored?.stewardDelegation ?? null, null, "failed background send must clear persisted delegation marker");
    assert.equal(sup.delegatedQuestions.has(qPure.id), false);
    assert.equal(sup.stewardDelegations.size, 0, "failed background send must clear incident cooldown");
    assert.ok(reopenedOutreachIds.includes(qPure.id), "failed background send must reopen the dismissed outreach card");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-host service alerts stay separate by host, Tier 2 honors registered hostScope, and stuck goal-continuation cards are never delegated", async () => {
  const dir = tmpDir();
  const nowMs = Date.parse("2026-12-02T16:00:00Z");
  const delivered = [];
  try {
    // 1. Registered steward physically on host_a but scoped to host_b must NOT be rediscovered by Tier 2 for host_a!
    const mgr = new ActiveWorkManager({ dir: path.join(dir, "aw"), now: () => nowMs });
    mgr.trackWork({
      project: "Infra",
      goal: "Host B disk cleanup steward",
      kind: "standing",
      responsibilities: ["disk_cleanup"],
      hostScope: "host_b",
      threadKey: "paseo:host_a.ops_disk"
    });
    const hostMismatch = mgr.findStewardForBlocker({
      blockerText: "No space left on device on host_a",
      host: "host_a",
      excludeThreadKey: "paseo:host_a.worker_1",
      threadsByKey: new Map([
        ["paseo:host_a.ops_disk", { key: "paseo:host_a.ops_disk", kind: "paseo", title: "Ops: disk cleanup steward", agentStatus: "idle", meta: { isLocalHost: true, serverId: "host_a" } }]
      ]),
      nowMs
    });
    assert.equal(hostMismatch, null, "Tier 2 must never bypass a registered standing steward's hostScope");

    // 2. Identical service name down on host_a and host_b -> BOTH forwarded to multi-host steward!
    // 3. Supervisor-raised `stuck` card quoting a disk-related goal -> NEVER delegated!
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { mode: "auto", review: { enabled: false }, limits: { maxSendsPerTick: 5 }, paseo: { manageRemoteHosts: true } },
      skip: { sources: true, notify: true },
      deps: {
        now: () => nowMs,
        executor: {
          deliver: async (args) => {
            delivered.push(args);
            return { status: "sent", route: args.route };
          }
        }
      }
    });
    sup.activeWork.trackWork({
      project: "Infra",
      goal: "Multi-host service & disk steward",
      kind: "standing",
      responsibilities: ["service_monitoring", "disk_cleanup"],
      threadKey: "paseo:host_a.multi_steward"
    });
    const multiSteward = { key: "paseo:host_a.multi_steward", kind: "paseo", title: "Ops: multi-host steward", agentStatus: "idle", meta: { isLocalHost: true, serverId: "host_a" } };
    const wHostA = { key: "paseo:host_a.w1", kind: "paseo", title: "Checkout A", agentStatus: "idle", meta: { isLocalHost: true, serverId: "host_a" } };
    const wHostB = { key: "paseo:host_b.w2", kind: "paseo", title: "Checkout B", agentStatus: "idle", meta: { isLocalHost: false, serverId: "host_b" } };
    const byKey = new Map([
      [multiSteward.key, multiSteward],
      [wHostA.key, wHostA],
      [wHostB.key, wHostB]
    ]);

    const qHostA = sup.store.upsertQuestion({
      dedupeKey: "svc-pay-host-a",
      kind: "agent-ask",
      threadKey: wHostA.key,
      title: "Service down: payments-api",
      body: "Health check failing for payments-api.",
      options: ["Inspect", "Hold"]
    });
    const qHostB = sup.store.upsertQuestion({
      dedupeKey: "svc-pay-host-b",
      kind: "agent-ask",
      threadKey: wHostB.key,
      title: "Service down: payments-api",
      body: "Health check failing for payments-api.",
      options: ["Inspect", "Hold"]
    });
    const qStuckControl = sup.store.upsertQuestion({
      dedupeKey: "stuck-goal-control",
      kind: "stuck",
      threadKey: wHostA.key,
      title: "Goal stalled after 3 nudges",
      body: "Goal: Fix disk space low indicator and cleanup banner in settings dashboard.",
      options: ["keep going", "stop"]
    });

    const res = await sup.delegateOperationalBlockers(
      [{ id: qHostA.id }, { id: qHostB.id }, { id: qStuckControl.id }],
      { byKey, prs: new Map(), unreadPrs: new Set(), started: nowMs, config: sup.config, deferUi: false, typedInto: new Set(), attempted: new Set(), sends: 0 }
    );
    assert.equal(res.sentCount, 2, "same service name on distinct hosts must both be delivered");
    assert.equal(delivered.length, 2);
    assert.match(delivered[0].message, /on host host_a/i);
    assert.match(delivered[1].message, /on host host_b/i);
    assert.equal(res.delegatedIds.has(qStuckControl.id), false, "stuck goal-continuation control card must never be delegated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
