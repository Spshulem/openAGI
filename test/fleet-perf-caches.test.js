import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { RequestsLedgerStore } from "../src/fleet/requests-ledger.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";

test("RequestsLedgerStore caches disk reads by stat and invalidates on external file changes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-ledger-cache-"));
  try {
    const ledger = new RequestsLedgerStore({ dataDir: dir });
    ledger.setStatus("req_alpha", { status: "done", note: "shipped", now: 1_700_000_000_000 });

    // Second read should hit in-memory disk cache without calling readFileSync.
    const origReadFileSync = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (...args) => {
      if (args[0] === ledger.filePath) reads += 1;
      return origReadFileSync(...args);
    };
    try {
      const first = ledger.getOverrides();
      assert.equal(first.req_alpha?.status, "done");
      assert.equal(reads, 0, "cached read should not re-read ledger JSON from disk");

      // Re-writing identical content should also skip disk reads and writes.
      ledger.recordCaptured([]);
      assert.equal(reads, 0, "no-op recordCaptured should hit stat cache");
    } finally {
      fs.readFileSync = origReadFileSync;
    }

    // External modification on disk (different size/content) must bust cache immediately.
    const external = JSON.parse(fs.readFileSync(ledger.filePath, "utf8"));
    external.overrides.req_beta = { status: "dismissed", note: "external", updatedBy: "owner", updatedAt: "2026-12-24T00:00:00.000Z" };
    fs.writeFileSync(ledger.filePath, `${JSON.stringify(external, null, 2)}\n`);
    const refreshed = ledger.getOverrides();
    assert.equal(refreshed.req_beta?.status, "dismissed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ActiveWorkManager caches projections across reads, detects in-place/snooze changes, and skips no-op skipIfUnchanged updates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-aw-cache-"));
  try {
    let nowMs = Date.parse("2026-12-24T20:00:00.000Z");
    const aw = new ActiveWorkManager({ dir, now: () => nowMs });
    const tracked = aw.trackWork({
      dedupeKey: "request:req_1",
      project: "BuildBetter",
      goal: "Ship cache optimization",
      doneCriteria: "Direct result exists",
      acceptanceCriteria: "Tests pass",
      nextAction: "Run tests",
      state: "active"
    });
    assert.equal(tracked.created, true);

    // Count _projectItem invocations across consecutive reads.
    const origProjectItem = aw._projectItem.bind(aw);
    let projectCalls = 0;
    aw._projectItem = (...args) => {
      projectCalls += 1;
      return origProjectItem(...args);
    };

    const page1 = aw.getActiveWork({ limit: 50 });
    assert.equal(page1.items.length, 1);
    assert.equal(projectCalls, 1);

    // Immediate second read should reuse cached projection.
    const page2 = aw.getActiveWork({ limit: 50 });
    assert.equal(page2.items.length, 1);
    assert.equal(projectCalls, 1, "consecutive getActiveWork should reuse cached projections");

    // In-place mutation must bust the projection cache immediately.
    aw.state.items[0].state = "blocked";
    aw.state.items[0].blocker = "Waiting on CI";
    const page3 = aw.getActiveWork({ limit: 50 });
    assert.equal(projectCalls, 2, "in-place state mutation must invalidate projection cache");
    assert.equal(page3.items[0].followThroughState, "blocked");

    // Snooze expiry crossing must bust the cache even within 10s.
    aw.state.items[0].state = "snoozed";
    aw.state.items[0].blocker = null;
    aw.state.items[0].snoozedUntil = new Date(nowMs + 3_000).toISOString();
    const snoozedPage = aw.getActiveWork({ includeSnoozed: true, limit: 50 });
    assert.equal(snoozedPage.items[0].followThroughState, "snoozed");
    const callsBeforeExpiry = projectCalls;
    nowMs += 4_000;
    const wokenPage = aw.getActiveWork({ includeSnoozed: true, limit: 50 });
    assert.ok(projectCalls > callsBeforeExpiry, "snooze expiry must invalidate projection cache");
    assert.equal(wokenPage.items[0].followThroughState, "active");

    // skipIfUnchanged must avoid rewriting active-work.json or bumping mutationVersion/audit.
    aw.state.items[0].state = "active";
    aw.state.items[0].snoozedUntil = null;
    aw._save();
    const versionBefore = aw.mutationVersion;
    const auditBefore = aw.state.actions.length;
    const mtimeBefore = fs.statSync(aw.file).mtimeMs;
    const noopRes = aw.trackWork({
      id: tracked.item.id,
      skipIfUnchanged: true,
      goal: "Ship cache optimization",
      doneCriteria: "Direct result exists",
      acceptanceCriteria: "Tests pass",
      nextAction: "Run tests",
      state: "active"
    });
    assert.equal(noopRes.unchanged, true);
    assert.equal(aw.mutationVersion, versionBefore);
    assert.equal(aw.state.actions.length, auditBefore);
    assert.equal(fs.statSync(aw.file).mtimeMs, mtimeBefore);

    // Changing a field with skipIfUnchanged still saves and updates.
    const changedRes = aw.trackWork({
      id: tracked.item.id,
      skipIfUnchanged: true,
      goal: "Ship cache optimization v2",
      doneCriteria: "Direct result exists",
      acceptanceCriteria: "Tests pass",
      nextAction: "Run tests",
      state: "active"
    });
    assert.notEqual(changedRes.unchanged, true);
    assert.equal(aw.mutationVersion, versionBefore + 1);
    assert.equal(aw.state.items[0].goal, "Ship cache optimization v2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
