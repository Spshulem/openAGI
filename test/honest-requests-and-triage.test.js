import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RequestsLedgerStore, buildOwnerRequestsLedger } from "../src/fleet/requests-ledger.js";
import { TRIAGE_SCHEMA_CODEX, triageOwnerRequest } from "../src/fleet/request-triage.js";

const NOW = Date.parse("2026-12-25T18:00:00Z");
const dayAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();

function makeDir(t, prefix = "openagi-honest-req-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("asks aged 4, 10, and 30 days with no thread stay open as stalled with receipt blockers even under 7d window", (t) => {
  const dataDir = makeDir(t);
  const store = new RequestsLedgerStore({ dataDir });
  const fleetDir = path.join(dataDir, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true });
  const makeCap = (id, days, summary) => ({
    id,
    messageId: `m_${id}`,
    rootMessageId: `m_${id}`,
    text: summary,
    summary,
    latestSummary: summary,
    project: "acme",
    stage: "moving_forward",
    status: "moving_forward",
    closedBy: null,
    handoffConfirmed: false,
    threadKey: null,
    createdAt: dayAgo(days),
    updatedAt: dayAgo(days),
    scopeUpdatedAt: dayAgo(days),
    scopeTurns: [{ id, text: summary, at: dayAgo(days) }],
    mergedIds: [id]
  });
  fs.writeFileSync(path.join(fleetDir, "requests-ledger.json"), JSON.stringify({
    version: 1,
    overrides: {},
    migrations: { silentClosesToClosedWithoutProof: 1 },
    captured: {
      req_4d: makeCap("req_4d", 4, "Follow up on acme onboarding docs"),
      req_10d: makeCap("req_10d", 10, "Resubmit Slack marketplace app"),
      req_30d: makeCap("req_30d", 30, "Publish updated privacy policy"),
      req_done_old: {
        ...makeCap("req_done_old", 14, "Merge acme/app#101"),
        stage: "done",
        status: "done",
        closedBy: "auto_pr_merged",
        prRef: "acme/app#101"
      }
    }
  }, null, 2));

  const res = store.reconcile({ messages: [], now: NOW, windowDays: 7, filterByWindow: true });
  const byId = new Map(res.items.map((r) => [r.id, r]));

  for (const id of ["req_4d", "req_10d", "req_30d"]) {
    const row = byId.get(id);
    assert.ok(row, `${id} must remain visible under 7d Done-only window`);
    assert.equal(row.stage, "stalled");
    assert.equal(row.closedBy, null);
    assert.equal(row.receipt?.blocker?.who, "supervisor");
    assert.ok(row.receipt?.blocker?.what, `${id} must name its blocker`);
  }
  assert.equal(byId.has("req_done_old"), false, "old Done rows are filtered by 7d window");
  assert.equal(res.counts.stalled, 3);
  assert.equal(res.counts.open, 3);
});

test("archived thread without proof becomes stalled; merged PR and verified Active Work close as done with lastProof", () => {
  const archivedThread = {
    key: "codex:t_arch",
    title: "worker-svc rollout",
    state: "done",
    archived: true,
    lastActivityAt: dayAgo(5)
  };
  const mergedPrThread = {
    key: "codex:t_merged",
    title: "sales-svc fix",
    state: "done",
    archived: true,
    pr: { ref: "acme/sales-svc#42", state: "MERGED" },
    prRefs: ["acme/sales-svc#42"],
    lastActivityAt: dayAgo(5)
  };
  const state = {
    snapshot: { threads: [archivedThread, mergedPrThread] },
    terminalPrs: { "acme/sales-svc#42": { state: "MERGED", verifiedAt: dayAgo(4) } }
  };
  const ledger = buildOwnerRequestsLedger({
    messages: [],
    state,
    activeWork: [{
      id: "aw_1",
      goal: "Ship weekly report automation in acme",
      outcomeVerified: true,
      verifiedOutcome: "Cron ran and posted report to staging",
      verifiedAt: dayAgo(1),
      goalUpdatedAt: dayAgo(2)
    }],
    captured: {
      req_arch: {
        id: "req_arch",
        text: "Fix worker-svc retry storm",
        summary: "Fix worker-svc retry storm",
        project: "worker-svc",
        threadKey: "codex:t_arch",
        handoffConfirmed: true,
        stage: "moving_forward",
        status: "moving_forward",
        createdAt: dayAgo(6),
        updatedAt: dayAgo(5),
        scopeTurns: [{ id: "req_arch", text: "Fix worker-svc retry storm", at: dayAgo(6) }],
        mergedIds: ["req_arch"]
      },
      req_merged: {
        id: "req_merged",
        text: "Merge acme/sales-svc#42",
        summary: "Merge acme/sales-svc#42",
        project: "sales-svc",
        prRef: "acme/sales-svc#42",
        explicitOwnerPrRef: "acme/sales-svc#42",
        threadKey: "codex:t_merged",
        handoffConfirmed: true,
        stage: "moving_forward",
        status: "moving_forward",
        createdAt: dayAgo(6),
        updatedAt: dayAgo(5),
        scopeTurns: [{ id: "req_merged", text: "Merge acme/sales-svc#42", at: dayAgo(6) }],
        mergedIds: ["req_merged"]
      },
      req_aw: {
        id: "req_aw",
        text: "Ship weekly report automation in acme",
        summary: "Ship weekly report automation in acme",
        project: "acme",
        handoffConfirmed: true,
        stage: "moving_forward",
        status: "moving_forward",
        createdAt: dayAgo(4),
        updatedAt: dayAgo(1),
        scopeTurns: [{ id: "req_aw", text: "Ship weekly report automation in acme", at: dayAgo(4) }],
        mergedIds: ["req_aw"]
      }
    },
    now: NOW
  });
  const byId = new Map(ledger.items.map((r) => [r.id, r]));
  assert.equal(byId.get("req_arch").stage, "stalled");
  assert.equal(byId.get("req_arch").closedBy, null);
  assert.equal(byId.get("req_arch").receipt.blocker.who, "agent");

  assert.equal(byId.get("req_merged").stage, "done");
  assert.equal(byId.get("req_merged").closedBy, "auto_pr_merged");
  assert.match(byId.get("req_merged").receipt.lastProof, /acme\/sales-svc#42 merged/);

  assert.equal(byId.get("req_aw").stage, "done");
  assert.equal(byId.get("req_aw").closedBy, "auto_active_work");
  assert.match(byId.get("req_aw").receipt.lastProof, /Cron ran and posted report/);
});

test("migrateSilentCloses backs up ledger, moves silent closes to closed_without_proof, preserves owner done, and is idempotent", (t) => {
  const dataDir = makeDir(t);
  const fleetDir = path.join(dataDir, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true });
  const ledgerPath = path.join(fleetDir, "requests-ledger.json");
  fs.writeFileSync(ledgerPath, JSON.stringify({
    version: 1,
    overrides: {
      req_owner_done: { status: "done", updatedBy: "owner", updatedAt: dayAgo(2) }
    },
    captured: {
      req_stale: {
        id: "req_stale",
        text: "Check acme webhook retries",
        summary: "Check acme webhook retries",
        stage: "done",
        status: "done",
        closedBy: "auto_reconciled_stale",
        createdAt: dayAgo(10),
        updatedAt: dayAgo(6),
        mergedIds: ["req_stale"]
      },
      req_settled: {
        id: "req_settled",
        text: "Audit sales-svc logs",
        summary: "Audit sales-svc logs",
        stage: "done",
        status: "done",
        closedBy: "auto_thread_settled",
        createdAt: dayAgo(8),
        updatedAt: dayAgo(5),
        mergedIds: ["req_settled"]
      },
      req_owner_done: {
        id: "req_owner_done",
        text: "Update acme readme",
        summary: "Update acme readme",
        stage: "done",
        status: "done",
        closedBy: "auto_reconciled_stale",
        createdAt: dayAgo(9),
        updatedAt: dayAgo(2),
        mergedIds: ["req_owner_done"]
      }
    }
  }, null, 2));

  const store = new RequestsLedgerStore({ dataDir });
  const first = store.migrateSilentCloses({ now: NOW });
  assert.equal(first.alreadyRan, false);
  assert.equal(first.migrated, 2);
  assert.ok(first.backupPath && fs.existsSync(first.backupPath), "backup file must exist before mutation");

  const afterFirst = fs.readFileSync(ledgerPath, "utf8");
  const parsed = JSON.parse(afterFirst);
  assert.equal(parsed.captured.req_stale.stage, "closed_without_proof");
  assert.equal(parsed.captured.req_stale.closedWithoutProofFrom, "auto_reconciled_stale");
  assert.equal(parsed.captured.req_settled.stage, "closed_without_proof");
  assert.equal(parsed.captured.req_owner_done.stage, "done", "owner-confirmed Done must stay done");

  const second = store.migrateSilentCloses({ now: NOW });
  assert.equal(second.alreadyRan, true);
  assert.equal(second.migrated, 0);
  assert.equal(fs.readFileSync(ledgerPath, "utf8"), afterFirst, "second migration run must be byte-identical");

  // Reconcile exposes closed_without_proof under Done count, NOT Open.
  const rec = store.reconcile({ messages: [], now: NOW, windowDays: 30, filterByWindow: true });
  assert.equal(rec.counts.open, 0);
  assert.equal(rec.counts.closedWithoutProof, 2);
  assert.equal(rec.items.find((r) => r.id === "req_stale")?.stage, "closed_without_proof");
});

test("triageOwnerRequest hides non-requests (recoverable via statusFilter), keeps valid sameAs, and fails open on error", async (t) => {
  // Codex strict schema has every property listed in required.
  assert.deepEqual(
    [...TRIAGE_SCHEMA_CODEX.required].sort(),
    Object.keys(TRIAGE_SCHEMA_CODEX.properties).sort()
  );

  const noise = await triageOwnerRequest({
    request: { id: "req_hi", summary: "thanks!", text: "thanks!", project: "General" },
    existingOpen: [],
    runModel: async () => ({ isRequest: false, outcome: null, doneWhen: null, recurring: false, sameAs: null })
  });
  assert.equal(noise.isRequest, false);

  const dup = await triageOwnerRequest({
    request: { id: "req_new", summary: "Resubmit Slack app", text: "Check Slack app resubmission", project: "acme" },
    existingOpen: [{ id: "req_old", summary: "Resubmit Slack app", project: "acme" }],
    runModel: async () => ({ isRequest: true, outcome: "Resubmit app", doneWhen: "Marketplace shows In Review", recurring: false, sameAs: "req_old" })
  });
  assert.equal(dup.sameAs, "req_old");

  const bogusSame = await triageOwnerRequest({
    request: { id: "req_new", summary: "Check CI", text: "Check CI", project: "acme" },
    existingOpen: [],
    runModel: async () => ({ isRequest: true, outcome: "Check CI", doneWhen: "CI green", recurring: false, sameAs: "req_nonexistent" })
  });
  assert.equal(bogusSame.sameAs, null);

  const failedOpen = await triageOwnerRequest({
    request: { id: "req_err", summary: "Ship acme v2", text: "Ship acme v2", project: "acme" },
    runModel: async () => { throw new Error("model timeout"); }
  });
  assert.equal(failedOpen, null);

  // Hidden not_a_request stays out of default views and is recoverable via statusFilter="not_a_request".
  const dataDir = makeDir(t);
  const store = new RequestsLedgerStore({ dataDir });
  store.recordCaptured([{
    id: "req_hi",
    text: "Hope your weekend was awesome!",
    summary: "Hope your weekend was awesome!",
    project: "General",
    stage: "moving_forward",
    status: "moving_forward",
    createdAt: dayAgo(1),
    updatedAt: dayAgo(1),
    scopeTurns: [{ id: "req_hi", text: "Hope your weekend was awesome!", at: dayAgo(1) }],
    mergedIds: ["req_hi"]
  }]);
  store.recordTriage("req_hi", noise, { now: NOW });

  const defaultView = store.reconcile({ messages: [], now: NOW });
  assert.equal(defaultView.items.length, 0);
  assert.equal(defaultView.counts.total, 0);

  const hiddenView = store.reconcile({ messages: [], now: NOW, statusFilter: "not_a_request" });
  assert.equal(hiddenView.items.length, 1);
  assert.equal(hiddenView.items[0].id, "req_hi");
  assert.equal(hiddenView.items[0].stage, "not_a_request");
});
