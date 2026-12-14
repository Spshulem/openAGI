import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AbiRuntime } from "../src/abi-runtime.js";
import { FileBackedCronScheduler } from "../src/file-backed-cron-scheduler.js";
import { runNativeCutover } from "../src/coding/native-cutover.js";
import { createCanonicalId, provenanceKey } from "../src/coding/store.js";
import { getTransferredPaseoRefs } from "../src/fleet/sources/coding.js";

function put(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value) + "\n", { mode: 0o600 });
}
const raw = file => fs.readFileSync(file, "utf8");
const read = file => JSON.parse(raw(file));
const jsonl = row => JSON.stringify(row) + "\n";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.homedir(), "native-cutover-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  const paseoHome = path.join(dir, "paseo");
  const codexHome = path.join(dir, "codex");
  const claudeHome = path.join(dir, "claude");
  const antigravityHome = path.join(dir, "agy");
  const cwd = dir;
  const file = name => path.join(dataDir, name);
  const source = name => path.join(paseoHome, name);
  const host = "enrolled-worker";
  const provenance = file("coding/indexes/provenance-map.json");
  const cron = file("cron/jobs.json");
  const journal = file("native-cutover.json");
  const approvals = file("coding/approvals/approvals.json");
  const fleet = file("fleet/state.json");
  const leases = file("coding/leases/writer-leases.json");
  put(file("identity.json"), { nodeId: host });
  put(provenance, { version: 1, entries: {} });
  put(cron, { version: 1, jobs: [{ id: "existing", enabled: false, custom: "kept" }] });
  const run = (mode, extra) => runNativeCutover({
    mode, dataDir, paseoHome, codexHome, claudeHome, antigravityHome, binary: () => true, ...extra
  });
  function chat(agent, { nativeId = `${agent}-native`, provider = "codex", sourcePatch = {}, chatPatch = {}, type = "paseo" } = {}) {
    const id = createCanonicalId("chat");
    const sourceRef = `old-server.${agent}`;
    const sourcePath = source(`agents/${agent}.json`);
    const binding = type === "paseo"
      ? { runner: "paseo", externalRef: sourceRef } : { runner: provider, externalRef: nativeId };
    const record = {
      schemaVersion: 1, chatId: id, projectId: "project", workspaceId: "workspace", hostNodeId: host,
      title: "Private title", model: "test-model", status: "closed", archivedAt: null,
      executionState: type === "paseo" ? "linked_live" : "verified_resumable",
      provenance: type === "paseo"
        ? [{ sourceKind: type, hostNodeId: host, externalId: sourceRef, sourcePath, role: "primary_writer" }]
        : [{ sourceKind: provider, hostNodeId: host, externalId: nativeId, role: "primary_writer" }],
      provider, executionBinding: { ...binding, hostNodeId: host, model: "test-model", effort: "high", modeId: "default" },
      metadata: { nativeHandle: nativeId, cwd, ...(type === "paseo" ? { paseoAgentId: agent } : {}) },
      updatedAt: "2026-01-01T00:00:00Z", eventCount: 1, lastSeq: 1, ...chatPatch
    };
    const meta = file(`coding/chats/${id}/meta.json`);
    const events = file(`coding/chats/${id}/events.jsonl`);
    const queue = file(`coding/queues/${id}.json`);
    put(meta, record);
    put(events, jsonl({ seq: 1, role: "user", text: "Private event" }));
    const index = read(provenance);
    for (const ref of record.provenance) {
      index.entries[provenanceKey(ref.sourceKind, ref.hostNodeId, ref.externalId)] = id;
    }
    put(provenance, index);
    if (type === "paseo") put(sourcePath, {
      id: agent, title: "Private source title", provider, cwd, lastStatus: "closed",
      persistence: { sessionId: nativeId }, ...sourcePatch
    });
    const native = provider === "claude"
      ? path.join(claudeHome, "projects", "project", nativeId + ".jsonl")
      : path.join(codexHome, "sessions", `rollout-2026-12-12T03-00-00-${nativeId}.jsonl`);
    put(native, provider === "claude"
      ? jsonl({ sessionId: nativeId, cwd, type: "user" })
      : jsonl({ type: "session_meta", payload: { id: nativeId, cwd, source: "cli" } }));
    return { id, agent, meta, events, native, sourcePath, sourceRef, queue, record };
  }
  function schedule(id, agent, extra = {}) {
    const scheduleFile = source(`schedules/${id}.json`);
    put(scheduleFile, {
      id, name: "Private schedule name", prompt: "Private prompt", status: "completed",
      cadence: { type: "cron", expression: "0 12 * * *", timezone: "UTC" },
      target: { type: "agent", agentId: agent },
      maxRuns: 1, lastRunAt: "2026-01-01T12:00:00Z", runs: [{ status: "completed" }], ...extra
    });
    return scheduleFile;
  }
  return { dataDir, paseoHome, dir, run, chat, schedule, provenance, cron, journal, approvals, fleet, leases, file };
}

test("review, apply, and roll back only canonical bindings and disabled copies", async t => {
  const f = fixture(t);
  const idle = f.chat("idle");
  const standalone = f.chat("standalone", { type: "claude", provider: "claude" });
  const active = f.chat("active", { sourcePatch: { lastStatus: "running" } });
  const approved = { approvalId: "kept", chatId: idle.id, status: "approved", decision: "allow" };
  put(f.approvals, { cards: [approved] });
  put(idle.queue, { chatId: idle.id, items: [{ status: "completed", requestId: "sent" }] });
  const schedule = f.schedule("dormant", idle.agent);
  const live = f.schedule("live", idle.agent, { status: "active", maxRuns: null, runs: [] });
  const inflight = f.schedule("inflight", idle.agent, { status: "paused", runs: [{ status: "queued" }] });
  const copied = f.schedule("copied", idle.agent);
  const existing = read(f.cron);
  existing.jobs.push({ id: "owner-edited-id", input: { paseoScheduleId: "copied" }, enabled: false });
  put(f.cron, existing);
  const before = new Map([idle.meta, idle.events, active.meta, idle.sourcePath, active.sourcePath,
    standalone.meta, standalone.events, standalone.native, idle.native, idle.queue, f.approvals,
    f.provenance, f.cron, schedule, live, inflight, copied].map(file => [file, raw(file)]));
  const checkUnchanged = (...except) => {
    for (const [file, original] of before) if (!except.includes(file)) assert.equal(raw(file), original);
  };

  const report = f.run("preflight");
  assert.equal(report.chats.eligible, 2);
  assert.equal(report.chats.deferred.paseo_not_dormant, 1);
  assert.equal(report.source.activeTurns, 1);
  assert.equal(report.schedules.eligible, 1);
  assert.equal(report.schedules.deferred.schedule_not_dormant, 1);
  assert.equal(report.schedules.deferred.schedule_run_pending, 1);
  assert.equal(report.schedules.alreadyPresent, 1);
  assert.equal(f.run("dry-run", { details: true }).planId, report.planId);
  assert.doesNotMatch(JSON.stringify(report), /Private|enrolled-worker|idle-native/);
  assert.equal(fs.existsSync(f.journal), false);
  checkUnchanged();
  const apply = { writersStopped: true, planId: report.planId };
  assert.throws(() => f.run("apply", { planId: report.planId }), { code: "stop_writers_and_scheduler_first" });
  assert.throws(() => f.run("apply", { ...apply, planId: "0".repeat(64) }), { code: "plan_changed_run_preflight_again" });
  assert.equal(fs.existsSync(f.journal), false);

  const applied = f.run("apply", apply);
  assert.equal(applied.phase, "applied");
  assert.deepEqual(applied.verification, { before: 0, after: 4, changed: 0 });
  if (process.platform !== "win32") assert.equal(fs.statSync(f.journal).mode & 0o777, 0o600);
  const chat = read(idle.meta);
  assert.equal(chat.chatId, idle.id);
  assert.equal(chat.workspaceId, idle.record.workspaceId);
  assert.equal(chat.projectId, idle.record.projectId);
  assert.equal(chat.updatedAt, idle.record.updatedAt);
  assert.equal(chat.executionState, "direct_owned");
  assert.equal(chat.executionBinding.transferredExternalRef, idle.sourceRef);
  assert.equal(chat.executionBinding.nativeSessionId, "idle-native");
  assert.equal(chat.executionBinding.effort, "high");
  assert.equal(chat.executionBinding.modeId, "default");
  assert.deepEqual(chat.provenance[0], idle.record.provenance[0]);
  assert.ok(getTransferredPaseoRefs({ listAllChats: () => [chat] }).externalRefs.has(idle.sourceRef));
  assert.equal(read(f.provenance).entries[provenanceKey("codex", "enrolled-worker", "idle-native")], idle.id);
  assert.equal(read(standalone.meta).executionState, "direct_owned");
  const jobs = read(f.cron).jobs;
  assert.deepEqual(jobs.slice(0, 2), existing.jobs);
  assert.equal(jobs[2].enabled, false);
  assert.equal(jobs[2].nextRunAt, null);
  assert.equal(jobs[2].input.sourceRunCount, 1);
  assert.equal(jobs[2].chatId, idle.id);
  const scheduler = new FileBackedCronScheduler({ storePath: f.cron });
  assert.deepEqual(await scheduler.runDue(() => assert.fail("a task started"), new Date("2030-01-01")), []);
  assert.match((await AbiRuntime.prototype.runJobTask.call({}, jobs[2])).reason, /No handler/);
  checkUnchanged(idle.meta, standalone.meta, f.provenance, f.cron);

  const journalBytes = raw(f.journal);
  assert.equal(f.run("apply", apply).phase, "applied");
  assert.equal(raw(f.journal), journalBytes);
  assert.equal(f.run("rollback", apply).phase, "rolled_back");
  assert.equal(f.run("rollback", apply).phase, "rolled_back");
  checkUnchanged();
  assert.equal(f.run("dry-run").planId, report.planId);
});

test("defer approvals, work queues, writer leases, alias collisions and a changed provider", t => {
  const f = fixture(t);
  const card = f.chat("card");
  const approval = f.chat("approval");
  const queued = f.chat("queued");
  const inFlight = f.chat("inflight");
  const moved = f.chat("moved", { sourcePatch: { persistence: { sessionId: "new-handle" } } });
  const sourceApproval = f.chat("source-approval", { sourcePatch: { pendingPermissions: [{ id: "a" }] } });
  const handoff = f.chat("handoff", { sourcePatch: { pendingProviderHandoff: "hold" } });
  const permissioned = f.chat("desktop");
  put(permissioned.native, jsonl({ type: "session_meta", payload: { id: "desktop-native", cwd: f.dir, source: "vscode" } }));
  const collision = f.chat("collision1", { nativeId: "shared" });
  const collision2 = f.chat("collision2", { nativeId: "shared" });
  put(f.approvals, { cards: [{ chatId: approval.id, approvalId: "approval", status: "pending" }] });
  put(queued.queue, { items: [{ status: "queued", text: "never replay" }] });
  put(f.fleet, { questions: [{ status: "answered", pendingDelivery: { message: "hold" }, threadKeys: [`paseo:new-server.${card.agent}`] }] });
  put(f.leases, { leases: { [inFlight.id]: { expiresAt: "2100-01-01" } } });
  const report = f.run("dry-run", { details: true });
  assert.equal(report.chats.eligible, 0);
  const reasons = Object.fromEntries(report.deferred.map(v => [v.id, v.reason]));
  assert.equal(reasons[card.id], "pending_approval");
  assert.equal(reasons[approval.id], "pending_approval");
  assert.equal(reasons[queued.id], "queued_work");
  assert.equal(reasons[inFlight.id], "writer_lease_active");
  assert.equal(reasons[moved.id], "paseo_writer_changed");
  assert.equal(reasons[sourceApproval.id], "source_pending_attention_or_handoff");
  assert.equal(reasons[handoff.id], "source_pending_attention_or_handoff");
  assert.equal(reasons[permissioned.id], "codex_app_owned");
  assert.equal(reasons[collision.id], "native_writer_conflict");
  assert.equal(reasons[collision2.id], "native_writer_conflict");
  assert.equal(f.run("apply", { writersStopped: true, planId: report.planId }).phase, "nothing_to_apply");
  assert.equal(fs.existsSync(f.journal), false);
});

test("resume partial writes and refuse stale plans, conflicting rollback, and used history", t => {
  const f = fixture(t);
  const chat = f.chat("one");
  f.schedule("one", chat.agent);
  const first = f.run("preflight");
  const src = read(chat.sourcePath);
  put(chat.sourcePath, { ...src, lastStatus: "running" });
  assert.throws(() => f.run("apply", { writersStopped: true, planId: first.planId }), { code: "plan_changed_run_preflight_again" });
  assert.equal(read(chat.meta).executionState, "linked_live");
  put(chat.sourcePath, src);

  const { planId } = f.run("dry-run");
  const apply = { writersStopped: true, planId };
  f.run("apply", apply);
  const applied = read(f.journal);
  // Simulate death after writing chat and cron records, before saving the
  // transaction's final phase. A resumed apply validates the original plan.
  put(f.journal, { ...applied, phase: "applying" });
  const provenance = applied.changes.find(change => change.path.endsWith("provenance-map.json"));
  put(f.provenance, provenance.before);
  assert.equal(f.run("preflight").phase, "applying");
  assert.equal(f.run("apply", apply).phase, "applied");
  assert.equal(raw(f.provenance), provenance.after);
  assert.equal(read(f.cron).jobs.length, 2);

  const cron = raw(f.cron);
  put(f.cron, { ...read(f.cron), newEdit: true });
  assert.throws(() => f.run("rollback", apply), { code: "destination_changed_since_journal" });
  assert.equal(read(chat.meta).executionState, "direct_owned");
  put(f.cron, cron);
  fs.appendFileSync(chat.events, jsonl({ seq: 2, role: "assistant", text: "New turn" }));
  assert.throws(() => f.run("rollback", apply), { code: "session_used_since_cutover" });
  assert.equal(read(chat.meta).executionState, "direct_owned");
});

test("read-only modes reject malformed destination state without replacing it", t => {
  const f = fixture(t);
  f.chat("one");
  put(f.cron, "{ broken");
  assert.throws(() => f.run("preflight"), { code: "invalid_state_json" });
  assert.equal(raw(f.cron), "{ broken");
  assert.equal(fs.existsSync(f.journal), false);
  assert.throws(() => runNativeCutover({ dataDir: f.dataDir, paseoHome: f.dataDir }), { code: "source_and_destination_overlap" });
});
