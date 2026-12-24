import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

import { DEFAULTS, resolveFleetConfig } from "../src/fleet/contracts.js";
import { diagnose } from "../src/fleet/diagnose.js";
import { createNotifier } from "../src/fleet/notify.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { GoalContractStore } from "../src/fleet/goal-contract.js";
import { RequestsLedgerStore } from "../src/fleet/requests-ledger.js";
import { FleetSessionIndex } from "../src/fleet/session-index.js";
import { createTailCache } from "../src/fleet/sources/tail-cache.js";
import { listClaudeThreads } from "../src/fleet/sources/claude.js";
import { OutreachStore } from "../src/outreach-store.js";

// A scan rewrote state.json and the multi-MB outreach file once per change
// (about 50 outreach writes a scan), rewrote the Requests ledger when nothing
// in it changed, and re-parsed every session row per search and every
// transcript tail per scan. These tests hold the cheaper paths to what the
// old ones produced.

const NOW = Date.parse("2026-12-18T05:00:00Z");
const MIN = 60_000;
const ago = (ms) => new Date(NOW - ms).toISOString();
const HEAD = "b".repeat(40);
const turn = () => new Promise((resolve) => setImmediate(resolve));

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Completed atomic writes (temp file renamed over the target) per path, and
// their order.
function countRenames(t) {
  const counts = new Map();
  const order = [];
  const original = fs.renameSync;
  fs.renameSync = function countingRename(from, to) {
    const result = original.call(this, from, to);
    counts.set(String(to), (counts.get(String(to)) ?? 0) + 1);
    order.push(String(to));
    return result;
  };
  t.after(() => { fs.renameSync = original; });
  return { get: (file) => counts.get(String(file)) ?? 0, order };
}

// console.warn lines that are JSON events, by event name.
function captureEvents(t) {
  const events = [];
  const original = console.warn;
  console.warn = (...args) => {
    try { events.push(JSON.parse(String(args[0]))); } catch { original(...args); }
  };
  t.after(() => { console.warn = original; });
  return events;
}

const sameIds = (text) => text.replace(/"fa_[0-9a-f]{16}"/g, "\"fa_id\"");

function record(store, n) {
  return store.recordAction({ kind: "decisions", threadKey: `codex:t${n}`, playbook: "status-check", status: "done", reason: `verdict ${n}` });
}

test("a held FleetStore writes state.json once per run of code, with every change, on flush and at release", async (t) => {
  const now = () => NOW;
  const renames = countRenames(t);
  const plain = new FleetStore({ dir: tempDir(t, "openagi-hold-plain-"), now });
  for (let n = 0; n < 4; n += 1) record(plain, n);
  plain.setInfraDown("bb3", true);
  assert.equal(renames.get(plain.statePath), 5);

  const held = new FleetStore({ dir: tempDir(t, "openagi-hold-"), now });
  const release = held.holdWrites();
  for (let n = 0; n < 4; n += 1) record(held, n);
  // A batch inside a hold joins the held write.
  held.batch(() => held.setInfraDown("bb3", true));
  await null;
  assert.equal(renames.get(held.statePath), 0, "nothing is written while this run of code goes on");
  assert.equal(held.actions(10).length, 4, "reads see every change");
  await turn();
  assert.equal(renames.get(held.statePath), 1, "written once the event loop gets a turn");
  assert.equal(sameIds(fs.readFileSync(held.statePath, "utf8")), sameIds(fs.readFileSync(plain.statePath, "utf8")));
  assert.equal(sameIds(fs.readFileSync(held.journalPath, "utf8")), sameIds(fs.readFileSync(plain.journalPath, "utf8")));

  // A caller that checks its write (acquireFixLock) is written at once.
  record(held, 4);
  assert.equal(held.acquireFixLock("fix-1", "store"), true);
  assert.equal(renames.get(held.statePath), 2);
  assert.equal(JSON.parse(fs.readFileSync(held.statePath, "utf8")).actions.length, 5, "with what the hold kept back");
  await turn();
  assert.equal(renames.get(held.statePath), 2, "nothing left to write");

  // A flush writes what is pending at once, and only then.
  held.flushHeldWrites();
  assert.equal(renames.get(held.statePath), 2, "nothing pending: nothing written");
  record(held, 4.5);
  held.flushHeldWrites();
  assert.equal(renames.get(held.statePath), 3);
  assert.equal(JSON.parse(fs.readFileSync(held.statePath, "utf8")).actions.length, 6);
  await turn();
  assert.equal(renames.get(held.statePath), 3, "the queued write finds nothing left");

  // Release writes what is pending at once.
  record(held, 5);
  release();
  release();
  assert.equal(renames.get(held.statePath), 4);
  assert.equal(JSON.parse(fs.readFileSync(held.statePath, "utf8")).actions.length, 7);
  await turn();
  assert.equal(renames.get(held.statePath), 4);
  // Released: every change writes at once again.
  record(held, 6);
  assert.equal(renames.get(held.statePath), 5);
});

test("a held OutreachStore writes its snapshot once per run of code, and logs a held write's error instead of throwing it", async (t) => {
  const dir = tempDir(t, "openagi-outreach-hold-");
  const renames = countRenames(t);
  const events = captureEvents(t);
  const file = path.join(dir, "snapshot.json");
  const outreach = new OutreachStore({ dir });
  const release = outreach.holdWrites();
  const ids = [1, 2, 3].map((n) => outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: `q${n}` }, title: `Question ${n}` }).id);
  for (const id of ids) outreach.recordDelivery(id, { status: "blocked", reason: "push-off", at: new Date(NOW) });
  outreach.update(ids[0], { title: "Question 1, reworded" });
  assert.equal(renames.get(file), 0);
  await turn();
  assert.equal(renames.get(file), 1);
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(written.items, [...outreach.items.values()]);
  assert.equal(written.nextSeq, outreach.nextSeq);

  // A held write that fails is kept for the next write instead of throwing.
  const realWrite = outreach._writeSnapshot.bind(outreach);
  let failures = 0;
  outreach._writeSnapshot = () => { failures += 1; throw new Error("disk full"); };
  outreach.markSeen([ids[1]]);
  await turn();
  assert.equal(failures, 1);
  assert.match(outreach.lastWriteError, /disk full/);
  // Logged once, however often the same error comes back.
  outreach.flushHeldWrites();
  assert.equal(failures, 2);
  assert.deepEqual(events, [{ event: "outreach.write_failed", error: "disk full" }]);
  // The Supervisor's diagnosis shows it while the file is behind.
  const health = (state) => diagnose({ state, now: NOW, cheap: true }).metrics.health;
  assert.equal(health({ outreachWriteError: outreach.lastWriteError }).outreachWriteError, "disk full");
  assert.ok(!("outreachWriteError" in health({ outreachWriteError: null })), "absent when the file is written");
  outreach._writeSnapshot = realWrite;
  release();
  assert.equal(renames.get(file), 2, "the release retries it");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).items.find((item) => item.id === ids[1]).status, "seen");
  assert.equal(outreach.lastWriteError, null);
  assert.equal(events.length, 1, "a write that works logs nothing");
  // Released: every change writes at once again.
  outreach.markSeen([ids[2]]);
  assert.equal(renames.get(file), 3);
  // A reload reads what was written.
  assert.deepEqual([...new OutreachStore({ dir }).items.values()], [...outreach.items.values()]);
});

// Outreach events, each with whether its item was on disk when it went out:
// the item (same id, a seq at least the event's) in the file, and the file's
// nextSeq past the event's seq, so a restart cannot hand that seq out again.
function watchOutreachEvents(outreach) {
  const events = new EventEmitter();
  const seen = [];
  const file = path.join(outreach.dir, "snapshot.json");
  for (const name of ["outreach", "outreach-updated", "outreach-resolved"]) {
    events.on(name, (item) => {
      let onDisk = false;
      try {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        const stored = saved.items.find((entry) => entry.id === item.id);
        onDisk = Boolean(stored) && stored.seq >= item.seq && saved.nextSeq > item.seq;
      } catch { /* no file yet */ }
      seen.push({ name, id: item.id, seq: item.seq, title: item.title, status: item.status, delivery: item.delivery?.status ?? null, onDisk });
    });
  }
  outreach.bindRuntime({ events });
  return seen;
}

// The same changes, held or not.
function outreachChanges(outreach) {
  const q1 = outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q1" }, title: "Question 1" });
  const q2 = outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q2" }, title: "Question 2" });
  outreach.recordDelivery(q1.id, { status: "blocked", reason: "push-off", at: new Date(NOW) });
  outreach.update(q1.id, { title: "Question 1, reworded" });
  outreach.resolve(q2.id, "resolved", { status: "dismissed" });
  outreach.reopen(q2.id);
  outreach.resolve(q1.id, { action: "do", by: "user" });
  return [q1, q2];
}
const withoutIds = (seen) => seen.map(({ id, ...rest }) => rest);

test("a held OutreachStore sends an item's event only once the item is on disk, in the order and with the payload the change had", async (t) => {
  const renames = countRenames(t);
  const plain = new OutreachStore({ dir: tempDir(t, "openagi-outreach-events-plain-") });
  const plainSeen = watchOutreachEvents(plain);
  outreachChanges(plain);

  const outreach = new OutreachStore({ dir: tempDir(t, "openagi-outreach-events-") });
  const seen = watchOutreachEvents(outreach);
  const release = outreach.holdWrites();
  t.after(release);
  const [q1] = outreachChanges(outreach);
  await null;
  assert.equal(renames.get(path.join(outreach.dir, "snapshot.json")), 0);
  assert.deepEqual(seen, [], "no event before the write");
  await turn();
  assert.equal(renames.get(path.join(outreach.dir, "snapshot.json")), 1);
  assert.equal(seen.length, 6);
  assert.ok(seen.every((event) => event.onDisk), "every event's item was on disk when it went out");
  // The events the per-change writes sent, in the same order, each with the
  // item as it was at its change (the first still has the first title).
  assert.deepEqual(withoutIds(seen), withoutIds(plainSeen));
  assert.deepEqual(seen.map((event) => [event.name, event.seq]), [["outreach", 1], ["outreach", 2], ["outreach-updated", 3], ["outreach-resolved", 2], ["outreach", 4], ["outreach-resolved", 3]]);
  assert.equal(seen[0].title, "Question 1");

  // A flush (before a send) sends them too, after its write.
  outreach.markNudged([q1.id], { now: new Date(NOW) });
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q3" }, title: "Question 3" });
  assert.equal(seen.length, 6);
  outreach.flushHeldWrites();
  assert.equal(seen.length, 7);
  assert.ok(seen[6].onDisk);
  await turn();
  assert.equal(seen.length, 7, "each event goes out once");

  // Released: an event goes out at once, after its write, as before.
  release();
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q4" }, title: "Question 4" });
  assert.equal(seen.length, 8);
  assert.ok(seen[7].onDisk);
});

test("events a failed held write kept back go out after a later write succeeds, never before", async (t) => {
  const logged = captureEvents(t);
  const outreach = new OutreachStore({ dir: tempDir(t, "openagi-outreach-events-fail-") });
  const seen = watchOutreachEvents(outreach);
  const realWrite = outreach._writeSnapshot.bind(outreach);
  let failing = true;
  outreach._writeSnapshot = () => {
    if (failing) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return realWrite();
  };
  const release = outreach.holdWrites();
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q1" }, title: "Question 1" });
  await turn();
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q2" }, title: "Question 2" });
  outreach.flushHeldWrites();
  await turn();
  release();
  assert.deepEqual(seen, [], "nothing goes out while the writes fail, through a tick, a flush and the release");
  assert.match(outreach.lastWriteError, /ENOSPC/);

  // Released, a change outside a hold whose write fails throws as before,
  // and its event does not go out either.
  assert.throws(() => outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q3" }, title: "Question 3" }), /ENOSPC/);
  assert.deepEqual(seen, []);

  // The next write that succeeds (here a change outside a hold) sends them
  // all, in order, before the event of that change.
  failing = false;
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q4" }, title: "Question 4" });
  assert.deepEqual(seen.map((event) => [event.name, event.title]), [["outreach", "Question 1"], ["outreach", "Question 2"], ["outreach", "Question 4"]]);
  assert.ok(seen.every((event) => event.onDisk));
  assert.equal(outreach.lastWriteError, null);
  assert.equal(logged.filter((entry) => entry.event === "outreach.write_failed").length, 1, "the failure was logged once");

  // A listener that throws does not stop the events behind it, and is logged.
  const second = outreach.holdWrites();
  const events = outreach.runtime.events;
  events.prependOnceListener("outreach", () => { throw new Error("listener broke"); });
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q5" }, title: "Question 5" });
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q6" }, title: "Question 6" });
  await turn();
  second();
  assert.deepEqual(seen.slice(3).map((event) => event.title), ["Question 6"], "the throwing listener ran first for Question 5; the next event still went out");
  assert.deepEqual(logged.filter((entry) => entry.event === "outreach.event_failed"), [{ event: "outreach.event_failed", name: "outreach", error: "listener broke" }]);
});

test("a held outreach write that fails on opening its temporary file logs once, not once per attempt", async (t) => {
  const logged = captureEvents(t);
  const outreach = new OutreachStore({ dir: tempDir(t, "openagi-outreach-open-fail-") });
  // fs.writeFileSync of the temporary file fails the way an unwritable
  // directory makes it: the message names the file, with the pid and time.
  const original = fs.writeFileSync;
  let attempts = 0;
  fs.writeFileSync = function failingWrite(file, ...rest) {
    if (String(file).startsWith(outreach.dir) && String(file).endsWith(".tmp")) {
      attempts += 1;
      throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES", syscall: "open", path: String(file) });
    }
    return original.call(this, file, ...rest);
  };
  t.after(() => { fs.writeFileSync = original; });
  const release = outreach.holdWrites();
  t.after(release);
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q1" }, title: "Question 1" });
  await turn();
  for (let n = 0; n < 3; n += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3));
    outreach.flushHeldWrites();
  }
  assert.equal(attempts, 4);
  const failures = logged.filter((entry) => entry.event === "outreach.write_failed");
  assert.equal(failures.length, 1, "one line for four attempts with four temporary file names");
  assert.equal(failures[0].code, "EACCES");
  assert.match(failures[0].error, /^EACCES: permission denied, open '.*snapshot\.json\.\d+\.\d+\.tmp'$/, "with the path it failed on");
  // A different failure is logged; the same one again after a write that
  // worked is logged again.
  fs.writeFileSync = function otherFailure(file, ...rest) {
    if (String(file).startsWith(outreach.dir) && String(file).endsWith(".tmp")) {
      throw Object.assign(new Error(`EROFS: read-only file system, open '${file}'`), { code: "EROFS", syscall: "open", path: String(file) });
    }
    return original.call(this, file, ...rest);
  };
  outreach.flushHeldWrites();
  outreach.flushHeldWrites();
  assert.deepEqual(logged.filter((entry) => entry.event === "outreach.write_failed").map((entry) => entry.code), ["EACCES", "EROFS"]);
  fs.writeFileSync = original;
  outreach.flushHeldWrites();
  assert.equal(outreach.lastWriteError, null);
  fs.writeFileSync = function againFailure(file, ...rest) {
    if (String(file).startsWith(outreach.dir) && String(file).endsWith(".tmp")) {
      throw Object.assign(new Error(`EROFS: read-only file system, open '${file}'`), { code: "EROFS", syscall: "open", path: String(file) });
    }
    return original.call(this, file, ...rest);
  };
  outreach.markSeen([...outreach.items.keys()]);
  await turn();
  assert.deepEqual(logged.filter((entry) => entry.event === "outreach.write_failed").map((entry) => entry.code), ["EACCES", "EROFS", "EROFS"]);
});

function asker(n) {
  return {
    key: `codex:ask${n}`, kind: "codex", id: `ask${n}`, title: `Ask ${n}`, cwd: `/work/ask${n}`, repo: "acme/app",
    branch: `spencer/ask${n}`, workspace: null, claudeSessionId: null, agentStatus: "idle",
    lastActivityAt: ago((60 + n) * MIN), lastAgentText: `Ready on task ${n}. Want me to merge with --admin or wait for Nikhil's approval?`,
    lastAgentAt: ago((60 + n) * MIN), lastUserText: "continue", lastUserAt: ago(120 * MIN), error: null, openTasks: [], prRefs: [],
    live: null, writerLocked: false, archived: false, excluded: null, meta: { source: "cli" }
  };
}

function scanFixture(t, { threads, limits = {}, hold = true }) {
  const dataDir = tempDir(t, "openagi-scan-writes-");
  const outreach = new OutreachStore({ dir: path.join(dataDir, "outreach") });
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: "0" }, { home: dataDir, mode: "observe", limits: { ...DEFAULTS, ...limits }, managerRef: "none" });
  const supervisor = new FleetSupervisor({
    dataDir,
    config,
    runtime: { outreach },
    deps: {
      now: () => NOW,
      executor: { deliver: async (args) => ({ status: "sent", route: args.route, detail: "ok" }), inFlight: () => [], whenIdle: async () => {} },
      readLivePeers: () => new Map(),
      listCodexThreads: async () => threads.filter((thread) => thread.kind === "codex"),
      listClaudeThreads: async () => threads.filter((thread) => thread.kind === "claude"),
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      readLocalGit: async () => ({ head: HEAD, branch: "spencer/fix", upstream: null, ahead: 0, remote: "acme/app" }),
      findPrForBranch: async () => null,
      fetchPrStates: async () => new Map(),
      fetchPrStateLite: async () => new Map(),
      probeBuildBot3: async () => null,
      checkLb: async () => ({ healthy: true, detail: "200", watchLine: null }),
      findManagerSession: () => null
    }
  });
  if (!hold) supervisor.holdScanWrites = () => () => {};
  return { supervisor, outreach, dataDir };
}

test("a scan writes state.json and the outreach file once per run without waits, as the per-change writes left them", async (t) => {
  const renames = countRenames(t);
  const threads = [0, 1, 2, 3, 4].map(asker);
  const held = scanFixture(t, { threads });
  const plain = scanFixture(t, { threads, hold: false });
  const files = (fx) => ({ state: fx.supervisor.store.statePath, outreach: path.join(fx.dataDir, "outreach", "snapshot.json") });
  for (const fx of [held, plain]) await fx.supervisor.tick({ reason: "interval" });

  const plainCount = { state: renames.get(files(plain).state), outreach: renames.get(files(plain).outreach) };
  const heldCount = { state: renames.get(files(held).state), outreach: renames.get(files(held).outreach) };
  assert.ok(plainCount.outreach >= 10, `per change: ${plainCount.outreach} outreach writes`);
  assert.ok(plainCount.state >= 5, `per change: ${plainCount.state} state writes`);
  assert.equal(heldCount.outreach, 1);
  assert.equal(heldCount.state, 1);

  // What is on disk is the stores' state after the scan, the same in both.
  for (const fx of [held, plain]) {
    const saved = JSON.parse(fs.readFileSync(files(fx).outreach, "utf8"));
    assert.deepEqual(saved.items, [...fx.outreach.items.values()]);
    assert.deepEqual(JSON.parse(fs.readFileSync(files(fx).state, "utf8")), JSON.parse(JSON.stringify(fx.supervisor.store.state)));
  }
  const shape = (fx) => [...fx.outreach.items.values()].map((item) => [item.title, item.status, item.delivery.status, item.delivery.attempts, item.delivery.reason]).sort();
  assert.ok(shape(held).length >= 5);
  assert.deepEqual(shape(held), shape(plain));
  const questions = (fx) => fx.supervisor.store.openQuestions().map((q) => [q.dedupeKey, q.status, Boolean(q.outreachId)]).sort();
  assert.deepEqual(questions(held), questions(plain));

  // A second scan: again one write each, and the hold is gone afterwards.
  await held.supervisor.tick({ reason: "interval" });
  assert.equal(renames.get(files(held).outreach), 2);
  assert.equal(renames.get(files(held).state), 2);
  assert.ok(!(held.supervisor.store._holdDepth > 0));
  assert.ok(!(held.outreach._holdDepth > 0));
});

test("a scan's outreach events go out after their items are on disk, the same events as with the per-change writes", async (t) => {
  const threads = [0, 1, 2, 3, 4].map(asker);
  const held = scanFixture(t, { threads });
  const plain = scanFixture(t, { threads, hold: false });
  const heldSeen = watchOutreachEvents(held.outreach);
  const plainSeen = watchOutreachEvents(plain.outreach);
  for (const fx of [held, plain]) await fx.supervisor.tick({ reason: "interval" });
  assert.ok(heldSeen.length >= 5, `${heldSeen.length} events`);
  assert.ok(heldSeen.every((event) => event.onDisk), "every event's item was on disk when it went out");
  const shape = (seen) => seen.map(({ name, seq, title, status, delivery }) => [name, seq, title, status, delivery]);
  assert.deepEqual(shape(heldSeen), shape(plainSeen));
});

test("a scan's writes go out each time it waits, so a long wait keeps nothing back", async (t) => {
  const renames = countRenames(t);
  const threads = [0, 1].map(asker);
  const fx = scanFixture(t, { threads });
  let reachedWait = null;
  let finishWait = null;
  const list = fx.supervisor.deps.listClaudeThreads;
  fx.supervisor.deps.listClaudeThreads = async (...args) => {
    reachedWait?.();
    await new Promise((resolve) => { finishWait = resolve; });
    return list(...args);
  };
  const waiting = new Promise((resolve) => { reachedWait = resolve; });
  const statePath = fx.supervisor.store.statePath;
  // A change made before the scan reaches its wait.
  const scan = fx.supervisor.tick({ reason: "interval" });
  fx.supervisor.store.setInfraDown("lb", true);
  await waiting;
  await turn();
  assert.ok(renames.get(statePath) >= 1, "written while the scan waits");
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).infraDown.lb, new Date(NOW).toISOString(), "with the change made before the wait");
  finishWait();
  await scan;
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), JSON.parse(JSON.stringify(fx.supervisor.store.state)));
});

test("a scan's held writes put the outreach file before state.json, and reach the disk before a send or a push leaves", async (t) => {
  const renames = countRenames(t);
  const fx = scanFixture(t, { threads: [asker(0)] });
  const { supervisor, outreach } = fx;
  const statePath = supervisor.store.statePath;
  const outreachPath = path.join(fx.dataDir, "outreach", "snapshot.json");
  const written = () => renames.order.filter((file) => file === statePath || file === outreachPath).map((file) => (file === statePath ? "state" : "outreach"));
  const release = supervisor.holdScanWrites();
  t.after(release);
  const onDisk = () => ({
    infraDown: JSON.parse(fs.readFileSync(statePath, "utf8")).infraDown?.lb ?? null,
    items: JSON.parse(fs.readFileSync(outreachPath, "utf8")).items.length
  });

  // state.json changed first, then the outreach file: the queued write puts
  // the outreach file first all the same.
  supervisor.store.setInfraDown("lb", true);
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q1" }, title: "Question 1" });
  await turn();
  assert.deepEqual(written(), ["outreach", "state"]);
  // A write made at once while held (a mode change) does the same.
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q2" }, title: "Question 2" });
  supervisor.store.setMode("observe");
  assert.deepEqual(written(), ["outreach", "state", "outreach", "state"]);
  await turn();
  assert.equal(written().length, 4, "nothing left for the queued writes");

  // A send: what was changed before it is on disk when it goes out.
  let atSend = null;
  supervisor.deps.executor.deliver = async (args) => { atSend = onDisk(); return { status: "sent", route: args.route, detail: "ok" }; };
  supervisor.store.setInfraDown("lb", false);
  outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q3" }, title: "Question 3" });
  await supervisor.executor.deliver({ thread: asker(0), message: "Status?", route: "cli", playbook: "status-check" });
  assert.deepEqual(atSend, { infraDown: null, items: 3 });
  assert.deepEqual(written().slice(4), ["outreach", "state"]);

  // A phone push: the same, through the notifier's beforeSend.
  const home = tempDir(t, "openagi-hold-push-");
  fs.mkdirSync(path.join(home, ".claude", "buzz"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "buzz", "endpoint"), "https://push.example/device\n", { mode: 0o600 });
  let atPush = null;
  const notifier = createNotifier({
    config: resolveFleetConfig({}, { home, push: "buzzkit" }),
    store: supervisor.store,
    runtime: { outreach },
    fetchImpl: async () => { atPush = onDisk(); return { ok: true, status: 200 }; },
    // Noon local time: outside quiet hours.
    now: () => new Date(2026, 11, 18, 12, 0, 0),
    log: () => {},
    beforeSend: () => supervisor.flushScanWrites()
  });
  supervisor.store.setInfraDown("lb", true);
  const question = supervisor.store.upsertQuestion({ dedupeKey: "ready:acme/app#6522", threadKey: "codex:ask0", prRef: "acme/app#6522", title: "#6522 ready. Merge?", body: "CI green on abc1234. 0 open threads.", options: ["merge", "wait"] });
  const result = await notifier.notifyQuestion(question);
  assert.equal(result.pushed, true);
  assert.equal(atPush.infraDown, new Date(NOW).toISOString());
  assert.equal(atPush.items, 4, "the question's outreach item is on disk before the push");
});

test("a change held back by a scan reaches the disk when the process exits on a fatal error", (t) => {
  const dir = tempDir(t, "openagi-hold-exit-");
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  // The change and a synchronous throw in the same callback; the handler
  // exits the way boot.js's fatal uncaughtException handler does.
  const script = `
    const { FleetStore } = await import(${JSON.stringify(path.join(root, "src/fleet/store.js"))});
    const { OutreachStore } = await import(${JSON.stringify(path.join(root, "src/outreach-store.js"))});
    const store = new FleetStore({ dir: ${JSON.stringify(path.join(dir, "fleet"))} });
    const outreach = new OutreachStore({ dir: ${JSON.stringify(path.join(dir, "outreach"))} });
    store.holdWrites({ writeFirst: () => outreach.flushHeldWrites() });
    outreach.holdWrites();
    process.on("uncaughtException", () => process.exit(1));
    setImmediate(() => {
      store.setInfraDown("lb", true);
      outreach.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "q1" }, title: "Question 1" });
      throw new Error("a failure in the same run");
    });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 1, child.stderr);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, "fleet", "state.json"), "utf8")).infraDown?.lb, "state.json has the change");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "outreach", "snapshot.json"), "utf8")).items.length, 1, "the outreach file too");
});

// The prune as it ran on every save before.
function referencePrune(contracts, max = 300) {
  const entries = Object.entries(contracts);
  if (entries.length <= max) return contracts;
  const prio = (c) => (c?.status === "blocked_on_owner" || c?.status === "awaiting_owner_gate" ? 2 : 1);
  const actMs = (c) => (Number.isFinite(c?.lastOwnerTurnAtMs) && c.lastOwnerTurnAtMs > 0
    ? c.lastOwnerTurnAtMs
    : (Date.parse(c?.goalUpdatedAt || c?.createdAt || "") || 0));
  let active = entries.filter(([, c]) => c?.status !== "verified_done");
  if (active.length > max) {
    active = active
      .sort((a, b) =>
        (prio(b[1]) - prio(a[1]))
        || ((actMs(b[1]) || Date.parse(b[1]?.updatedAt ?? "") || 0) - (actMs(a[1]) || Date.parse(a[1]?.updatedAt ?? "") || 0))
        || String(b[1]?.updatedAt ?? "").localeCompare(String(a[1]?.updatedAt ?? ""))
      )
      .slice(0, max);
  }
  const done = entries.filter(([, c]) => c?.status === "verified_done")
    .sort((a, b) => String(b[1]?.updatedAt ?? "").localeCompare(String(a[1]?.updatedAt ?? "")));
  return Object.fromEntries([...active, ...done.slice(0, Math.max(0, max - active.length))]);
}

test("goal contracts are pruned exactly as before, and an identical rebuild is skipped", (t) => {
  const store = new GoalContractStore({ dir: tempDir(t, "openagi-contracts-"), now: () => NOW });
  const contract = (n, status, minutes) => ({ threadKey: `codex:c${n}`, status, updatedAt: ago(minutes * MIN) });
  const fill = (list) => { store.state.contracts = Object.fromEntries(list.map((c) => [c.threadKey, c])); };
  const check = (label) => {
    const before = store.state.contracts;
    const expected = referencePrune({ ...before });
    store.batch(() => store._save());
    assert.deepEqual(Object.keys(store.state.contracts), Object.keys(expected), label);
    assert.deepEqual(store.state.contracts, expected, label);
    return before;
  };
  // 320 open contracts: capped to MAX_CONTRACTS (300) newest first; a second save skips rebuilding.
  fill(Array.from({ length: 320 }, (_, n) => contract(n, "active", n)));
  check("all open");
  assert.equal(Object.keys(store.state.contracts).length, 300);
  const kept = check("all open settled");
  assert.equal(store.state.contracts, kept, "no rebuild");
  // Done contracts out of order, some over the budget: pruned and ordered as before.
  fill([
    ...Array.from({ length: 290 }, (_, n) => contract(n, "active", n)),
    ...Array.from({ length: 20 }, (_, n) => contract(400 + n, "verified_done", (n * 7) % 20))
  ]);
  check("done over budget");
  assert.equal(Object.keys(store.state.contracts).length, 300);
  // A second save keeps them as they are.
  const settled = check("settled");
  assert.equal(store.state.contracts, settled);
  // An open contract added after the done ones is moved before them, as before.
  store.state.contracts["codex:late"] = contract(999, "active", 1);
  check("open after done");
  assert.equal(Object.keys(store.state.contracts).length, 300);
  // Done ones within the budget but out of order are ordered, as before.
  fill([
    ...Array.from({ length: 295 }, (_, n) => contract(n, "active", n)),
    ...[3, 1, 2].map((m, n) => contract(500 + n, "verified_done", m))
  ]);
  check("done within budget, unordered");
  // At or under the cap nothing changes.
  fill([contract(1, "verified_done", 5), contract(2, "active", 1)]);
  const small = check("under the cap");
  assert.equal(store.state.contracts, small);
});

test("the Requests ledger file is rewritten only when its content changes", (t) => {
  const renames = countRenames(t);
  const filePath = path.join(tempDir(t, "openagi-ledger-"), "requests-ledger.json");
  const ledger = new RequestsLedgerStore({ filePath });
  const row = (id, stage = "doing") => ({ id, text: `request ${id}`, stage, status: "active", updatedAt: ago(MIN), mergedIds: [id] });
  ledger.recordCaptured([row("req_a"), row("req_b")]);
  assert.equal(renames.get(filePath), 1);
  // The file read back gains an empty retired list: written as it changes.
  ledger.scrubHistory((text) => text);
  assert.equal(renames.get(filePath), 2);
  const first = fs.readFileSync(filePath, "utf8");
  ledger.scrubHistory((text) => text);
  ledger.scrubHistory((text) => text);
  assert.equal(renames.get(filePath), 2, "a scrub that changes nothing writes nothing");
  assert.equal(fs.readFileSync(filePath, "utf8"), first);
  // A real change is written, in the same format as before.
  ledger.recordCaptured([row("req_a", "done")]);
  assert.equal(renames.get(filePath), 3);
  const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
  assert.equal(doc.captured.req_a.stage, "done");
  assert.equal(fs.readFileSync(filePath, "utf8"), `${JSON.stringify(doc, null, 2)}\n`);
  ledger.setStatus("req_b", { status: "dismissed", now: NOW });
  assert.equal(renames.get(filePath), 4);
  ledger.setStatus("req_b", { status: "dismissed", now: NOW });
  assert.equal(renames.get(filePath), 4, "the same override again is not rewritten");
});

const sessionThreads = [
  { key: "paseo:s1.a1", kind: "paseo", title: "Stripe invoice retry handler", repo: "acme/app", branch: "fix/stripe-retry", pr: { ref: "acme/app#701", title: "Retry failed Stripe invoices" }, state: "running", live: true, lastActivityAt: "2026-12-04T15:00:00.000Z", lastAgentText: "Added exponential backoff for failed Stripe webhook charges" },
  { key: "paseo:s1.a2", kind: "paseo", title: "Realtime microphone relay", repo: "acme/openagi", branch: "feat/hub-voice", state: "idle", live: false, lastActivityAt: "2026-12-04T16:00:00.000Z", lastAgentText: "Shared audio relay across paired Macs and phones" },
  { key: "paseo:s1.a3", kind: "paseo", title: "Legacy EKS cluster audit", repo: "acme/infra", state: "archived", archived: true, lastActivityAt: "2026-11-01T10:00:00.000Z", lastAgentText: "Audited terraform permissions" }
];

test("session search reuses its parsed rows and vectors until the index changes", async (t) => {
  const dir = tempDir(t, "openagi-search-corpus-");
  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());
  await index.indexThreads(sessionThreads, { embedBudget: 20 });
  let parsed = 0;
  const rowFromDb = index._rowFromDb.bind(index);
  index._rowFromDb = (row) => { parsed += 1; return rowFromDb(row); };
  const strip = (res) => ({ ...res, elapsedMs: 0 });
  const first = await index.searchHybrid("stripe invoice retry", { limit: 5 });
  assert.equal(first.results[0]?.key, "paseo:s1.a1");
  const afterFirst = parsed;
  assert.ok(afterFirst >= sessionThreads.length);
  // A caller changing a result never reaches the shared rows.
  first.results[0].audit.deliverables.push("changed by a caller");
  first.results[0].title = "changed";
  const second = await index.searchHybrid("stripe invoice retry", { limit: 5 });
  assert.equal(parsed, afterFirst, "no row parsed again");
  const fresh = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => fresh.close());
  assert.deepEqual(strip(second), strip(await fresh.searchHybrid("stripe invoice retry", { limit: 5 })), "the same answer as a first search");
  const archived = await index.searchHybrid("terraform audit", { limit: 5, includeArchived: false });
  assert.ok(!archived.results.some((row) => row.key === "paseo:s1.a3"));
  assert.equal(parsed, afterFirst, "the view without archived sessions reuses the parsed rows");
  assert.deepEqual(strip(archived), strip(await fresh.searchHybrid("terraform audit", { limit: 5, includeArchived: false })));
  // Read the other way round (without archived first), only the archived
  // row is parsed for the full view, and the answers are a first search's.
  const reverse = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => reverse.close());
  let reverseParsed = 0;
  const reverseRowFromDb = reverse._rowFromDb.bind(reverse);
  reverse._rowFromDb = (row) => { reverseParsed += 1; return reverseRowFromDb(row); };
  assert.deepEqual(strip(await reverse.searchHybrid("terraform audit", { limit: 5, includeArchived: false })), strip(archived));
  assert.equal(reverseParsed, 2);
  assert.deepEqual(strip(await reverse.searchHybrid("stripe invoice retry", { limit: 5 })), strip(second));
  assert.equal(reverseParsed, 3);

  // A change to the index is read by the next search.
  await index.indexThreads([{ ...sessionThreads[1], title: "Realtime microphone relay for invoices" }], { embedBudget: 20 });
  const changed = await index.searchHybrid("microphone relay invoices", { limit: 5 });
  assert.ok(parsed > afterFirst, "rows parsed again after a write");
  assert.equal(changed.results.find((row) => row.key === "paseo:s1.a2")?.title, "Realtime microphone relay for invoices");
  index.setArchived("paseo:s1.a1", true);
  const unarchivedOnly = await index.searchHybrid("stripe invoice retry", { limit: 5, includeArchived: false });
  assert.ok(!unarchivedOnly.results.some((row) => row.key === "paseo:s1.a1"));
  // A write by another connection is seen too.
  await fresh.indexThreads([{ ...sessionThreads[0], title: "Stripe invoice retry handler v2" }], { embedBudget: 20 });
  const external = await index.searchHybrid("stripe invoice retry", { limit: 5 });
  assert.equal(external.results.find((row) => row.key === "paseo:s1.a1")?.title, "Stripe invoice retry handler v2");
});

test("a transcript tail is parsed again only when its file changes", async (t) => {
  const dir = tempDir(t, "openagi-tail-cache-");
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, "{\"a\":1}\n");
  const cache = createTailCache({ max: 2 });
  let parses = 0;
  const parse = (text) => { parses += 1; return { text }; };
  const first = cache.read(file, 1024, parse);
  assert.equal(cache.read(file, 1024, parse), first, "unchanged: the same summary");
  assert.equal(parses, 1);
  assert.equal(cache.read(file, 4, parse).text, "{\"a\":1}\n".slice(-4).slice("{\"a\":1}\n".slice(-4).indexOf("\n") + 1), "another tail length is its own entry");
  assert.equal(parses, 2);
  fs.appendFileSync(file, "{\"b\":2}\n");
  assert.equal(cache.read(file, 1024, parse).text, "{\"a\":1}\n{\"b\":2}\n");
  assert.equal(parses, 3);
  // Rewritten in place to the same size: ctime moves, so it is read again.
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.writeFileSync(file, "{\"c\":3}\n{\"d\":4}\n");
  assert.equal(cache.read(file, 1024, parse).text, "{\"c\":3}\n{\"d\":4}\n");
  assert.equal(parses, 4);
  // A result keep() turns down is parsed every time.
  const other = path.join(dir, "other.jsonl");
  fs.writeFileSync(other, "x\n");
  cache.read(other, 1024, parse, { keep: () => false });
  cache.read(other, 1024, parse, { keep: () => false });
  assert.equal(parses, 6);
  // A missing file is read as before (empty), uncached.
  assert.equal(cache.read(path.join(dir, "missing.jsonl"), 1024, parse).text, "");
  assert.ok(cache.size <= 2, "bounded");
});

test("Claude threads from an unchanged transcript are the same as from a fresh parse", async (t) => {
  const home = tempDir(t, "openagi-claude-tail-");
  const config = resolveFleetConfig({}, { home });
  const project = path.join(config.paths.claudeHome, "projects", "-work-app");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, "11111111-2222-3333-4444-555555555555.jsonl");
  const row = (type, text, minutes, extra = {}) => ({ type, timestamp: ago(minutes * MIN), cwd: "/work/app", gitBranch: "spencer/feature", sessionId: "s", isSidechain: false, entrypoint: "cli", message: type === "user" ? { role: "user", content: text } : { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] }, ...extra });
  const rows = [];
  for (let n = 0; n < 6; n += 1) rows.push(row("user", `Step ${n} please`, 60 - n * 2), row("assistant", `Done step ${n}.`, 59 - n * 2));
  rows.push({ type: "pr-link", timestamp: ago(40 * MIN), prUrl: "https://github.com/acme/app/pull/9", prNumber: 9, prRepository: "acme/app" });
  // A background task the live session still runs.
  rows.push(
    { ...row("assistant", "", 39), message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "checks", description: "Run checks", run_in_background: true } }] } },
    { ...row("user", "", 39), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: bg1." }] }, toolUseResult: { backgroundTaskId: "bg1" } },
    row("assistant", "Checks running.", 38)
  );
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const peers = new Map([["11111111-2222-3333-4444-555555555555", { peerName: "app-1", pid: 1, status: "idle" }]]);
  const read = () => listClaudeThreads(config, { now: NOW, peers, firstPrompts: new Map() });
  const first = structuredClone(await read());
  assert.equal(first.length, 1);
  const second = await read();
  assert.deepEqual(second, first);
  assert.notEqual(second[0], first[0], "a new thread object each scan");
  assert.deepEqual(first[0].prRefs, ["acme/app#9"]);
  assert.deepEqual(first[0].openTasks.map((task) => task.description), ["Run checks"]);
  second[0].prRefs.push("acme/app#10");
  second[0].openTasks[0].description = "changed by a caller";
  assert.deepEqual(await read(), first, "a caller's change never reaches the kept summary");
  fs.appendFileSync(file, [
    row("assistant", "All steps finished.", 1),
    { type: "pr-link", timestamp: ago(MIN), prUrl: "https://github.com/acme/app/pull/12", prNumber: 12, prRepository: "acme/app" }
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const third = await read();
  assert.match(third[0].lastAgentText, /All steps finished/);
  assert.deepEqual(third[0].prRefs, ["acme/app#12", "acme/app#9"]);
});
