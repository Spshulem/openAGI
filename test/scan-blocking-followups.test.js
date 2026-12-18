import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor, OWNER_REQUEST_INTAKE_DELAY_MS, OWNER_REQUEST_INTAKE_MIN_GAP_MS } from "../src/fleet/supervisor.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { createFleetRoute, STATE_IN_ENVELOPE } from "../src/fleet/routes.js";
import { createNodeControlWorker, MAX_NODE_RESULT_BYTES } from "../src/node-control.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { requestMatchingForTests as m } from "../src/fleet/requests-ledger.js";

// A scan, the main's 30-second state read and the owner-request intake each
// blocked the service for seconds on a large fleet. These tests hold the
// faster paths to what the old ones produced.

const NOW = Date.parse("2026-12-18T05:00:00Z");

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Count completed atomic writes (temp file renamed over the target) per path.
function countRenames(t) {
  const counts = new Map();
  const original = fs.renameSync;
  fs.renameSync = function countingRename(from, to) {
    const result = original.call(this, from, to);
    counts.set(String(to), (counts.get(String(to)) ?? 0) + 1);
    return result;
  };
  t.after(() => { fs.renameSync = original; });
  return counts;
}

const sameIds = (text) => text.replace(/"fa_[0-9a-f]{16}"/g, "\"fa_id\"");

function record(store, n) {
  return store.recordAction({ kind: "decisions", threadKey: `codex:t${n}`, playbook: "status-check", verdict: n % 2 ? "wait" : "send", status: "done", reason: `verdict ${n}` });
}

test("a FleetStore batch writes state.json once, with the same contents and journal as per-record saves", (t) => {
  const now = () => NOW;
  const plainDir = tempDir(t, "openagi-store-plain-");
  const batchDir = tempDir(t, "openagi-store-batch-");
  const renames = countRenames(t);
  const plain = new FleetStore({ dir: plainDir, now });
  for (let n = 0; n < 5; n += 1) record(plain, n);
  plain.setInfraDown("bb3", true);
  assert.equal(renames.get(plain.statePath), 6);

  const batched = new FleetStore({ dir: batchDir, now });
  const result = batched.batch(() => {
    for (let n = 0; n < 4; n += 1) record(batched, n);
    // Nested batches still write once, at the end of the outermost one.
    batched.batch(() => record(batched, 4));
    batched.setInfraDown("bb3", true);
    assert.equal(renames.get(batched.statePath), undefined, "nothing is written until the batch ends");
    // Reads inside the batch see every change.
    assert.equal(batched.actions(10).length, 5);
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(renames.get(batched.statePath), 1);
  assert.equal(sameIds(fs.readFileSync(batched.statePath, "utf8")), sameIds(fs.readFileSync(plain.statePath, "utf8")));
  // The journal is still appended record by record, exactly as before.
  assert.equal(sameIds(fs.readFileSync(batched.journalPath, "utf8")), sameIds(fs.readFileSync(plain.journalPath, "utf8")));
  assert.deepEqual(new FleetStore({ dir: batchDir, now }).actions(10).map(a => a.reason), plain.actions(10).map(a => a.reason));

  // Outside a batch every change saves immediately again.
  record(batched, 5);
  assert.equal(renames.get(batched.statePath), 2);
  // A batch with no changes writes nothing.
  batched.batch(() => batched.actions(3));
  assert.equal(renames.get(batched.statePath), 2);
});

test("a FleetStore batch still writes when its work throws, and reports that error", (t) => {
  const dir = tempDir(t, "openagi-store-throw-");
  const renames = countRenames(t);
  const store = new FleetStore({ dir, now: () => NOW });
  const failure = new Error("pass failed half way");
  assert.throws(() => store.batch(() => {
    record(store, 1);
    record(store, 2);
    throw failure;
  }), error => error === failure);
  assert.equal(renames.get(store.statePath), 1);
  assert.deepEqual(new FleetStore({ dir, now: () => NOW }).actions(10).map(a => a.threadKey), ["codex:t2", "codex:t1"]);
  // The batch is closed: the next change saves on its own.
  record(store, 3);
  assert.equal(renames.get(store.statePath), 2);
});

test("a write whose caller checks it lands at once inside a batch, and a failed batch write is reported", (t) => {
  const dir = tempDir(t, "openagi-store-checked-");
  const renames = countRenames(t);
  const store = new FleetStore({ dir, now: () => NOW });
  store.batch(() => {
    record(store, 1);
    // A mode change must know it was saved: written now, with what the batch changed before it.
    assert.equal(store.setMode("auto"), "auto");
    assert.equal(renames.get(store.statePath), 1);
    assert.equal(new FleetStore({ dir, now: () => NOW }).actions(5).length, 1);
    record(store, 2);
  });
  assert.equal(renames.get(store.statePath), 2);
  assert.equal(new FleetStore({ dir, now: () => NOW }).actions(5).length, 2);

  // A batch whose single write fails keeps the error like any other save.
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(path.join(blocked, "inside"), { recursive: true });
  store.statePath = blocked;
  store.batch(() => record(store, 3));
  assert.ok(store.lastWriteError, "the failed write is kept in lastWriteError");
  // The journal append is not part of the batch and still happened.
  assert.equal(fs.readFileSync(store.journalPath, "utf8").trim().split("\n").length, 3);
});

test("a checked write that fails inside a batch leaves the batch's earlier changes for its own write", (t) => {
  const dir = tempDir(t, "openagi-store-checked-fail-");
  const store = new FleetStore({ dir, now: () => NOW });
  const statePath = store.statePath;
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(path.join(blocked, "inside"), { recursive: true });
  store.batch(() => {
    record(store, 1);
    store.statePath = blocked;
    assert.throws(() => store.setMode("auto"), /could not be saved/);
    assert.notEqual(store.state.mode, "auto", "the mode change is undone");
    store.statePath = statePath;
  });
  assert.equal(store.lastWriteError, null);
  const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.deepEqual(saved.actions.map(a => a.threadKey), ["codex:t1"], "the record made before the failed write reached the disk");
  assert.notEqual(saved.mode, "auto");
});

test("a failover claim inside a batch keeps the batch's earlier changes, in memory and on disk", (t) => {
  const dir = tempDir(t, "openagi-store-claim-");
  const store = new FleetStore({ dir, now: () => NOW });
  record(store, 1);
  const claim = store.batch(() => {
    record(store, 2);
    // The claim reloads state.json under its lock: the batch's change must
    // reach the file first, or the reload drops it.
    return store.claimFailoverIntent("codex:old");
  });
  assert.deepEqual(claim, { claimed: true, status: "pending" });
  assert.deepEqual(store.actions(5).map(a => a.threadKey), ["codex:t2", "codex:t1"]);
  const saved = new FleetStore({ dir, now: () => NOW });
  assert.deepEqual(saved.actions(5).map(a => a.threadKey), ["codex:t2", "codex:t1"]);
  assert.equal(saved.failoverIntent("codex:old")?.status, "pending");

  // If that first write fails, nothing is claimed and the batch's change
  // stays in memory for the batch's own write.
  const statePath = store.statePath;
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(path.join(blocked, "inside"), { recursive: true });
  const failed = store.batch(() => {
    record(store, 3);
    store.statePath = blocked;
    const outcome = store.claimFailoverIntent("codex:other");
    store.statePath = statePath;
    return outcome;
  });
  assert.deepEqual(failed, { claimed: false, status: "write-failed" });
  assert.equal(store.failoverIntent("codex:other"), null);
  assert.equal(store.lastWriteError, null, "the batch's own write at its end succeeded");
  assert.deepEqual(new FleetStore({ dir, now: () => NOW }).actions(5).map(a => a.threadKey), ["codex:t3", "codex:t2", "codex:t1"]);
});

test("a FleetStore batch refuses an async function before running it, and logs a returned promise once", async (t) => {
  const dir = tempDir(t, "openagi-store-async-");
  const renames = countRenames(t);
  const store = new FleetStore({ dir, now: () => NOW });
  let ran = false;
  assert.throws(() => store.batch(async () => { ran = true; }), TypeError);
  assert.equal(ran, false);
  // The batch was never opened: a change saves on its own.
  record(store, 1);
  assert.equal(renames.get(store.statePath), 1);

  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(line));
  const pending = store.batch(() => Promise.resolve().then(() => record(store, 2)));
  store.batch(() => Promise.resolve());
  await pending;
  assert.deepEqual(warnings.map(line => JSON.parse(line).event), ["store.batch.async_fn"]);
  // Nothing is lost: the change after the batch closed saved on its own.
  assert.equal(new FleetStore({ dir, now: () => NOW }).actions(5).length, 2);
  // A synchronous batch logs nothing.
  store.batch(() => record(store, 3));
  assert.equal(warnings.length, 1);
});

function gateSupervisor(t, { batch = true } = {}) {
  const dir = tempDir(t, "openagi-gate-");
  const verdicts = ["wait", "ask-owner", "send", "error"];
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } },
    forceMode: "auto",
    deps: {
      judge: null,
      modelBudget: () => ({ exceeded: false }),
      decisionsGate: {
        enabled: true,
        model: "stub",
        evaluateBatch: async (items) => new Map(items.map((item, n) => [item.thread.key, verdicts[n % 4] === "error"
          ? { action: "error", error: "stub unavailable", cached: false }
          : { action: verdicts[n % 4], reason: `stub verdict ${n}`, cached: n === 5 }]))
      }
    }
  });
  sup.now = () => NOW;
  if (!batch) sup.store.batch = null;
  const items = Array.from({ length: 9 }, (_, n) => {
    const key = `codex:t${n}`;
    return {
      thread: { key, kind: "codex", title: `Thread ${n}`, repo: "acme/app", prRefs: [], lastAgentText: "Done with the step." },
      classified: null,
      pr: null,
      ledger: sup.store.ledgerFor(key),
      decision: { threadKey: key, targetKey: key, action: "nudge", playbook: "status-check", route: "codex-send", message: "Status check", reason: "idle", state: "idle-no-pr" }
    };
  });
  return { sup, items };
}

test("the decisions pass writes state.json once for all its new verdicts, recording the same actions", async (t) => {
  const renames = countRenames(t);
  const batched = gateSupervisor(t);
  const plain = gateSupervisor(t, { batch: false });
  await batched.sup.judgeNudges(batched.items, { started: NOW });
  await plain.sup.judgeNudges(plain.items, { started: NOW });
  // Nine verdicts, one of them cached: eight new records.
  assert.equal(plain.sup.store.actions(20).length, 8);
  assert.equal(renames.get(plain.sup.store.statePath), 8);
  assert.equal(renames.get(batched.sup.store.statePath), 1);
  assert.equal(sameIds(fs.readFileSync(batched.sup.store.statePath, "utf8")), sameIds(fs.readFileSync(plain.sup.store.statePath, "utf8")));
  assert.equal(sameIds(fs.readFileSync(batched.sup.store.journalPath, "utf8")), sameIds(fs.readFileSync(plain.sup.store.journalPath, "utf8")));
  assert.deepEqual(batched.items.map(item => item.decision), plain.items.map(item => item.decision));
});

test("the fleet capability's state reply carries the state once, in its envelope, and the main applies it as before", async (t) => {
  let reads = 0;
  // Every read returns an equal but separate object, as getState() does.
  const state = () => ({
    mode: "observe", enabled: true, lastError: null, snapshot: { threads: [{ key: "codex:t1" }] }, actions: [],
    questions: [{ id: "fq_1", status: "open", title: "Merge?", contextSnapshot: { repo: "acme/app" } }],
    reviewClosed: [{ id: "fq_0", status: "answered", answeredAt: "2026-12-17T00:00:00Z", contextSnapshot: { repo: "acme/app" } }],
    cards: [{ id: "fq_1", questionId: "fq_1", headline: "Merge?" }],
    ledger: { "codex:t1": { nudges: 1 } }, lastPrReads: { "acme/app#1": "2026-12-18T04:00:00Z" }
  });
  const activeWork = () => ({ items: [{ id: "aw_1" }], prompts: [{ id: "p1", mark: "m1" }] });
  const supervisor = { getState: () => { reads += 1; return state(); }, getActiveWork: activeWork, trackWork: () => ({ id: "aw_1" }) };
  const capability = createFleetCapability(supervisor);
  const wire = await capability.invoke("request", { method: "GET", path: "/fleet/api/state" });
  assert.equal(reads, 1, "one state read per reply");
  assert.deepEqual(wire.response, { status: 200, body: STATE_IN_ENVELOPE });
  assert.deepEqual(wire.state, state());
  assert.deepEqual(wire.activeWork, activeWork());

  // What the old reply held: the route's full answer as its body (the HTTP
  // route still answers with it), then a second read in the envelope.
  const route = createFleetRoute({ supervisor: { ...supervisor, getState: state } });
  const body = (await route("GET", "/fleet/api/state", new URL("http://localhost/fleet/api/state"), async () => ({}))).body;
  assert.ok(body.cards[0].revision, "the HTTP route's own answer is unchanged");
  assert.equal(body.ledger, undefined);
  const old = { response: { status: 200, body }, state: state(), activeWork: activeWork() };
  assert.ok(JSON.stringify(wire).length < JSON.stringify(old).length * 0.75);

  // The main applies either reply the same way: same state, same mirrored
  // Active Work, same answer from its own state route.
  const mains = [old, wire].map((reply) => {
    const dir = tempDir(t, "openagi-main-");
    const runtime = { nodeCapabilities: { dispatch: async () => JSON.parse(JSON.stringify(reply)) } };
    const main = new RemoteFleetSupervisor({ runtime, nodeId: "worker-a", dataDir: dir });
    t.after(() => main.stop());
    return main;
  });
  const routes = mains.map((main) => createFleetRoute({ supervisor: main }));
  const answers = [];
  for (const [n, main] of mains.entries()) {
    // The state read still answers with a state: the old body, or (from a
    // worker that sends it only in the envelope) the state this main holds.
    const returned = await main.request("GET", "/fleet/api/state");
    assert.equal(returned.questions[0].id, "fq_1");
    assert.equal(returned.mode, "observe");
    if (n === 1) assert.equal(returned, main.state);
    const answer = await routes[n]("GET", "/fleet/api/state", new URL("http://localhost/fleet/api/state"), async () => ({}));
    answers.push({ state: main.getState(), activeWork: main.activeWorkSignature, answer: answer.body, status: answer.status });
  }
  assert.equal(answers[1].status, 200);
  assert.deepEqual(answers[1], answers[0]);
  assert.equal(answers[1].state.questions[0].id, "fq_1");

  // Any other request still reads the state for the envelope after the route.
  reads = 0;
  const other = await capability.invoke("request", { method: "POST", path: "/fleet/api/active-work", body: { goal: "Check the preview" } });
  assert.deepEqual(other.response.body, { id: "aw_1" });
  assert.deepEqual(other.state, state());
  assert.equal(reads, 1);
  // A lightweight state read sends no envelope state: its body is the full answer.
  reads = 0;
  const light = await capability.invoke("request", { method: "GET", path: "/fleet/api/state", lightweight: true });
  assert.equal(light.lightweight, true);
  assert.equal(light.state, undefined);
  assert.deepEqual(light.response.body, body);
  assert.equal(reads, 1);
});

test("a state read whose reply lands after a newer one's answers with the newer state the main holds", async (t) => {
  const reply = (mode) => ({ response: { status: 200, body: STATE_IN_ENVELOPE }, state: { mode, settings: { tickMinutes: 5 }, questions: [], actions: [] }, activeWork: { items: [], prompts: [] } });
  const releases = [];
  const runtime = { nodeCapabilities: { dispatch: () => new Promise((resolve) => releases.push(resolve)) } };
  const main = new RemoteFleetSupervisor({ runtime, nodeId: "worker-a", dataDir: tempDir(t, "openagi-main-order-") });
  t.after(() => main.stop());
  const first = main.request("GET", "/fleet/api/state");
  const second = main.request("GET", "/fleet/api/state");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releases.length, 2);
  releases[1](reply("auto"));
  const newer = await second;
  releases[0](reply("observe"));
  const older = await first;
  assert.equal(main.state.mode, "auto", "the newer reply stays applied");
  assert.equal(older, main.state, "the older read answers with what the main holds, not its own stale state");
  assert.equal(newer, main.state);
  assert.equal(older.settings.remoteNode, "worker-a");
});

test("a state read leaves out a duplicate question it resolves itself, as the second read of the old reply did", async (t) => {
  const dir = tempDir(t, "openagi-dup-questions-");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } }
  });
  let clock = NOW;
  sup.now = () => clock;
  sup.store.now = () => clock;
  const stuck = { kind: "stuck", threadKey: "codex:t1", prRef: "acme/app#7", title: "Stuck on #7", body: "CI keeps failing.", options: ["continue", "stop"] };
  const older = sup.store.upsertQuestion({ ...stuck, dedupeKey: "stuck-a" });
  clock += 60_000;
  const newer = sup.store.upsertQuestion({ ...stuck, dedupeKey: "stuck-b" });
  assert.notEqual(older.id, newer.id);
  assert.equal(sup.store.openQuestions().length, 2);
  // The main's state read: the worker's only getState() for that reply.
  const wire = await createFleetCapability(sup).invoke("request", { method: "GET", path: "/fleet/api/state" });
  assert.equal(sup.store.question(older.id).status, "resolved");
  assert.deepEqual(wire.state.questions.map(q => q.id), [newer.id], "the superseded question is not sent as open");
  assert.deepEqual(sup.getState().questions.map(q => q.id), [newer.id]);
});

test("a node result is serialised once, and the upload is exactly that serialisation", async (t) => {
  let serialised = 0;
  const result = { toJSON() { serialised += 1; return { response: { status: 200, body: { ok: true } }, state: { questions: [], actions: [] } }; } };
  let handOut = true;
  let uploaded = null;
  let done;
  const delivered = new Promise((resolve) => { done = resolve; });
  const worker = createNodeControlWorker({
    remote: "https://main.example.test", token: "scoped", nodeId: "node-a",
    capabilities: async () => [], retryMs: 1,
    execute: async () => result,
    fetchImpl: async (url, { signal, body }) => {
      if (url.endsWith("/poll")) {
        if (!handOut) return new Promise((_, reject) => signal.addEventListener("abort", reject));
        handOut = false;
        return Response.json({ command: { id: "state-read", nodeId: "node-a", operation: "request", expiresAt: new Date(Date.now() + 30_000).toISOString() } });
      }
      uploaded = body;
      done();
      return Response.json({ ok: true });
    }
  });
  t.after(() => worker.stop());
  worker.start();
  await delivered;
  assert.equal(serialised, 1, "the size check's JSON is the one sent");
  assert.equal(typeof uploaded, "string");
  assert.equal(uploaded, JSON.stringify({ nodeId: "node-a", commandId: "state-read", result: result.toJSON() }));
});

test("a node result near the transport limit is logged with its size, still sent", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(line));
  const result = { blob: "x".repeat(Math.ceil(MAX_NODE_RESULT_BYTES * 0.85)) };
  let handOut = true;
  let uploaded = 0;
  let done;
  const delivered = new Promise((resolve) => { done = resolve; });
  const worker = createNodeControlWorker({
    remote: "https://main.example.test", token: "scoped", nodeId: "node-a",
    capabilities: async () => [], retryMs: 1,
    execute: async () => result,
    fetchImpl: async (url, { signal, body }) => {
      if (url.endsWith("/poll")) {
        if (!handOut) return new Promise((_, reject) => signal.addEventListener("abort", reject));
        handOut = false;
        return Response.json({ command: { id: "state-read", nodeId: "node-a", capability: "fleet-supervisor", operation: "request",
          payload: { method: "GET", path: "/fleet/api/state" }, expiresAt: new Date(Date.now() + 30_000).toISOString() } });
      }
      uploaded = Buffer.byteLength(body);
      done();
      return Response.json({ ok: true });
    }
  });
  t.after(() => worker.stop());
  worker.start();
  await delivered;
  assert.equal(warnings.length, 1);
  const logged = JSON.parse(warnings[0]);
  assert.deepEqual({ ...logged, bytes: undefined }, { event: "node.result_large", capability: "fleet-supervisor", operation: "request",
    method: "GET", path: "/fleet/api/state", bytes: undefined, limitBytes: MAX_NODE_RESULT_BYTES, sent: true });
  assert.equal(logged.bytes, uploaded);
});

// A worker whose transport hands out each command given to it (a poll waits
// for the next one), and answers each result upload with the next status
// (200 when none is left).
function scriptedWorker(t, { statuses = [], execute }) {
  const uploads = [];
  const queued = [];
  const polls = [];
  const waiters = [];
  const worker = createNodeControlWorker({
    remote: "https://main.example.test", token: "scoped", nodeId: "node-a",
    capabilities: async () => [], retryMs: 1,
    execute,
    fetchImpl: async (url, { signal, body }) => {
      if (url.endsWith("/poll")) {
        const next = queued.shift() ?? await new Promise((resolve, reject) => {
          polls.push(resolve);
          signal.addEventListener("abort", reject);
        });
        return Response.json({ command: { nodeId: "node-a", capability: "fleet-supervisor", operation: "request",
          payload: { method: "GET", path: "/fleet/api/state" }, expiresAt: new Date(Date.now() + 30_000).toISOString(), ...next } });
      }
      uploads.push(body);
      const status = statuses.shift() ?? 200;
      for (const waiter of waiters.splice(0)) waiter();
      return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: "no" }), { status });
    }
  });
  t.after(() => worker.stop());
  const give = (command) => {
    const poll = polls.shift();
    if (poll) poll(command);
    else queued.push(command);
  };
  // Resolves once count results were uploaded and the worker handled the
  // last answer (a timer keeps the test's event loop alive meanwhile).
  const uploaded = async (count) => {
    const keepAlive = setInterval(() => {}, 1_000);
    try {
      while (uploads.length < count) await new Promise((resolve) => waiters.push(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      clearInterval(keepAlive);
    }
  };
  return { worker, uploads, uploaded, give };
}

test("a worker keeps only a small terminal reply for a result the main accepted", async (t) => {
  let executions = 0;
  const result = { state: { questions: ["x".repeat(4096)] } };
  const { worker, uploads, uploaded, give } = scriptedWorker(t, { statuses: [503], execute: async () => { executions += 1; return result; } });
  worker.start();
  give({ id: "cmd-1" });
  // A failed upload keeps the whole result for its retry.
  await uploaded(2);
  const full = JSON.stringify({ nodeId: "node-a", commandId: "cmd-1", result });
  assert.deepEqual(uploads, [full, full]);
  // The same command id handed out again after its result was accepted (a
  // revocation the main kept queued does this).
  give({ id: "cmd-1" });
  await uploaded(3);
  assert.deepEqual(JSON.parse(uploads[2]), { nodeId: "node-a", commandId: "cmd-1", error: "node-result-already-delivered" });
  assert.equal(executions, 1, "never run twice");
});

test("a node result over the limit, or refused with a 413, is logged even after a near-limit line", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(JSON.parse(line)));
  const sizes = { near: Math.ceil(MAX_NODE_RESULT_BYTES * 0.85), over: MAX_NODE_RESULT_BYTES + 1, twice: MAX_NODE_RESULT_BYTES * 2 };
  const { worker, uploads, uploaded, give } = scriptedWorker(t, { execute: async (command) => ({ blob: "x".repeat(sizes[command.id]) }) });
  worker.start();
  for (const id of ["near", "over", "twice"]) give({ id });
  await uploaded(3);
  assert.deepEqual(warnings.map(w => [w.event, w.sent, w.path]), [
    ["node.result_large", true, "/fleet/api/state"],
    ["node.result_large", false, "/fleet/api/state"]
  ], "the first unsent result is logged although a sent one was just logged; the next waits out its window");
  assert.ok(warnings[1].bytes > MAX_NODE_RESULT_BYTES);
  assert.deepEqual(uploads.slice(1).map(body => JSON.parse(body).error), ["node-result-too-large", "node-result-too-large"]);
});

test("a node result a hub or proxy refuses with a 413 below the limit is logged", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(JSON.parse(line)));
  const { worker, uploads, uploaded, give } = scriptedWorker(t, { statuses: [413], execute: async () => ({ blob: "x".repeat(MAX_NODE_RESULT_BYTES / 2) }) });
  worker.start();
  give({ id: "half" });
  await uploaded(2);
  assert.equal(warnings.length, 1);
  assert.deepEqual({ ...warnings[0], bytes: undefined }, { event: "node.result_large", capability: "fleet-supervisor", operation: "request",
    method: "GET", path: "/fleet/api/state", bytes: undefined, limitBytes: MAX_NODE_RESULT_BYTES, sent: false, rejectedStatus: 413 });
  assert.equal(warnings[0].bytes, Buffer.byteLength(uploads[0]));
  assert.deepEqual(JSON.parse(uploads[1]), { nodeId: "node-a", commandId: "half", error: "node-result-too-large" });
});

test("a card built from the deck's known sets equals one that builds them itself", () => {
  const rowsByKey = new Map([
    ["codex:a", { key: "codex:a", repo: "acme/app", pr: { ref: "acme/app#12", state: "OPEN" }, prRefs: ["acme/app#12"], openPrs: [{ repo: "acme/lib", number: 7 }] }],
    ["codex:b", { key: "codex:b", repo: "acme/lib", prRefs: ["acme/lib#7"] }]
  ]);
  const threadsByKey = new Map([["codex:a", { key: "codex:a", repo: "acme/app", prRefs: ["acme/app#12"] }], ["codex:c", { key: "codex:c", repo: "other/site", pr: { ref: "other/site#3" } }]]);
  const prsByKey = new Map([["acme/app#12", { ref: "acme/app#12", state: "OPEN" }], ["codex:a", { ref: "acme/app#12", state: "OPEN" }]]);
  // What buildSupervisorDeck passes: every repo and PR of these rows, threads and PRs, in canonical form.
  const knownRepos = new Set(["acme/app", "acme/lib", "other/site"]);
  const knownPrRefs = new Set(["acme/app#12", "acme/lib#7", "other/site#3", "acme/app#40"]);
  const questions = [
    { id: "fq_1", kind: "ready", status: "open", threadKey: "codex:a", prRef: "acme/app#12", title: "Merge #12?", body: "CI is green on #12; lib#7 waits.", options: ["merge", "wait"], createdAt: "2026-12-18T04:00:00Z" },
    { id: "fq_2", kind: "agent-ask", status: "open", threadKey: "codex:b", title: "Which fix for #7 and acme/app#40?", body: "Pick one.", options: ["a", "b"], createdAt: "2026-12-18T04:10:00Z" },
    { id: "fq_3", kind: "agent-ask", status: "open", threadKey: "codex:c", title: "Ship site #3?", body: "Ready.", options: ["yes"], createdAt: "2026-12-18T04:20:00Z" }
  ];
  for (const q of questions) {
    const common = { rowsByKey, threadsByKey, prsByKey, knownRepos, knownPrRefs, now: NOW };
    assert.deepEqual(buildSupervisorCard(q, { ...common, knownSets: { repos: knownRepos, prRefs: knownPrRefs } }), buildSupervisorCard(q, common), q.id);
  }
});

// The PR comparison of the ledger's matchers, before indexing.
function plainPositions(list, refsOf, ref) {
  const out = [];
  list.forEach((entry, i) => { if (refsOf(entry).some(theirs => theirs && m.prMatches(ref, theirs))) out.push(i); });
  return out;
}

test("the PR ref index finds exactly the entries a pass comparing every ref finds", () => {
  const refs = ["acme/app#12", "ACME/App#12", "app#12", "#12", "12", "other/app#12", "acme/app#120", "acme/lib#7", "lib#7", "#7", "Acme/Lib#7", "x/y/z#7", "y/z#7", "z#7", null, "", 42];
  const entries = [];
  for (let i = 0; i < refs.length; i += 1) entries.push({ prRef: refs[i], evidenceLinks: [{ kind: "pr", ref: refs[(i * 5 + 3) % refs.length] }, { kind: "issue", ref: refs[(i + 1) % refs.length] }] });
  entries.push(null);
  const awRefs = aw => (aw ? [aw.prRef, ...aw.evidenceLinks.filter(l => l?.kind === "pr").map(l => l.ref)] : []);
  const matcher = m.prRefMatcher(entries, awRefs);
  for (const ref of refs.filter(Boolean)) {
    assert.deepEqual([...matcher(ref)], plainPositions(entries, awRefs, ref), String(ref));
    assert.equal(matcher(ref), matcher(ref), "asked again: the same answer");
  }
  const threads = refs.map((ref, i) => ({ key: `codex:t${i}`, pr: i % 3 ? { ref } : null, prRefs: i % 2 ? [refs[(i + 4) % refs.length]] : undefined }));
  const threadRefs = t => [t?.pr?.ref, ...(Array.isArray(t?.prRefs) ? t.prRefs : [])];
  const byThread = m.prRefMatcher(threads, threadRefs);
  for (const ref of refs.filter(Boolean)) assert.deepEqual([...byThread(ref)], plainPositions(threads, threadRefs, ref), String(ref));
});

test("the match index lists a thread's Active Work rows in their original order", () => {
  const rows = [
    { id: "w1", owner: { threadKey: "codex:a" } },
    null,
    { id: "w2", ownerThreadKey: "codex:a" },
    { id: "w3", owner: { threadKey: "codex:b" }, ownerThreadKey: "codex:a" },
    { id: "w4" },
    { id: "w5", owner: { threadKey: "codex:a" } }
  ];
  const index = m.buildMatchIndex({ activeWorkItems: rows, threads: [] });
  for (const key of ["codex:a", "codex:b", "codex:none"]) {
    const plain = rows.filter(aw => aw && (aw?.owner?.threadKey ?? aw?.ownerThreadKey ?? null) === key);
    assert.deepEqual(index.activeWorkOwnedBy(key).map(aw => aw.id), plain.map(aw => aw.id), key);
  }
});

function intakeSupervisor(t) {
  const dir = tempDir(t, "openagi-intake-schedule-");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });
  let runs = 0;
  const intake = sup.reconcileOwnerRequestIntake.bind(sup);
  sup.reconcileOwnerRequestIntake = (...args) => { runs += 1; return intake(...args); };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  t.after(() => sup.stop());
  return { sup, runs: () => runs };
}

const DELAY = OWNER_REQUEST_INTAKE_DELAY_MS;
const GAP = OWNER_REQUEST_INTAKE_MIN_GAP_MS;

test("an owner chat turn runs the request intake soon after it, and turns while a run waits join it", (t) => {
  assert.equal(DELAY, 250);
  assert.equal(GAP, 15_000);
  const { sup, runs } = intakeSupervisor(t);
  // A turn with no intake in the last GAP runs as before, DELAY later.
  sup.scheduleOwnerRequestIntake();
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(DELAY - 1);
  assert.equal(runs(), 0);
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(1);
  assert.equal(runs(), 1, "one run reads the turns so far");
  // A turn soon after that run waits until GAP after it ended, and every
  // turn meanwhile joins it.
  t.mock.timers.tick(1_000);
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(5_000);
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(GAP - 6_000 - 1);
  assert.equal(runs(), 1, "no second run within GAP of the first");
  t.mock.timers.tick(1);
  assert.equal(runs(), 2, "one run, GAP after the last ended");
  // Long after, a turn runs DELAY later again.
  t.mock.timers.tick(GAP);
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(DELAY);
  assert.equal(runs(), 3);
  sup.stop();
});

test("a scan's intake spaces out the next chat-turn run, and stands in for it when it read every turn", (t) => {
  const { sup, runs } = intakeSupervisor(t);
  // A turn just before the scan's intake: that intake read it, so the turn's
  // own run is skipped.
  sup.scheduleOwnerRequestIntake();
  sup.reconcileOwnerRequestIntake({ now: NOW }); // the scan's own, at its end
  t.mock.timers.tick(GAP);
  assert.equal(runs(), 1, "the turn was read by the scan's run: no second run");

  // A turn just after the scan's intake waits GAP from it, then runs.
  sup.reconcileOwnerRequestIntake({ now: NOW });
  t.mock.timers.tick(2_000);
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(GAP - 2_000 - 1);
  assert.equal(runs(), 2);
  t.mock.timers.tick(1);
  assert.equal(runs(), 3, "the turn after the scan's run gets its own run");

  // A failing run still counts for the spacing, and the next turn retries.
  const intake = sup.reconcileOwnerRequestIntake;
  let failing = true;
  sup.reconcileOwnerRequestIntake = (...args) => { if (failing) { failing = false; throw new Error("intake failed"); } return intake(...args); };
  t.mock.timers.tick(GAP);
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(DELAY);
  assert.equal(failing, false, "the run threw and was swallowed");
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(GAP - 1);
  assert.equal(runs(), 3);
  t.mock.timers.tick(1);
  assert.equal(runs(), 4, "the next turn retries after the gap");
  sup.stop();
});

test("a scan's intake while a chat-turn run waits moves that run to GAP after the scan's", (t) => {
  const { sup, runs } = intakeSupervisor(t);
  // Turn 1 sets a run for DELAY; the scan's intake reads it at +100 ms;
  // turn 2 arrives after that and joins the waiting run.
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(100);
  sup.reconcileOwnerRequestIntake({ now: NOW }); // the scan's own
  sup.scheduleOwnerRequestIntake();
  assert.equal(runs(), 1);
  t.mock.timers.tick(GAP - 1);
  assert.equal(runs(), 1, "never within GAP of the scan's intake");
  t.mock.timers.tick(1);
  assert.equal(runs(), 2, "turn 2 read GAP after the scan's intake");

  // A run set for later: the scan's intake half way, a turn after it.
  t.mock.timers.tick(1_000);
  sup.scheduleOwnerRequestIntake(); // set for GAP after run 2 (14 s from now)
  t.mock.timers.tick(6_000);
  sup.reconcileOwnerRequestIntake({ now: NOW }); // the scan's, 7 s after run 2
  t.mock.timers.tick(1_000);
  sup.scheduleOwnerRequestIntake();
  assert.equal(runs(), 3);
  t.mock.timers.tick(GAP - 1_000 - 1);
  sup.scheduleOwnerRequestIntake(); // still joins the waiting run
  assert.equal(runs(), 3, "the run set for 14 s waits GAP after the scan's intake");
  t.mock.timers.tick(1);
  assert.equal(runs(), 4);
  t.mock.timers.tick(GAP * 2);
  assert.equal(runs(), 4, "one run for every turn that waited");

  // Stopping while the run waits again drops it.
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(100);
  sup.reconcileOwnerRequestIntake({ now: NOW });
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(DELAY);
  sup.stop();
  t.mock.timers.tick(GAP);
  assert.equal(runs(), 5, "only the scan's intake ran");
});

test("stopping the supervisor drops a pending chat-turn intake", (t) => {
  const { sup, runs } = intakeSupervisor(t);
  sup.scheduleOwnerRequestIntake();
  sup.stop();
  t.mock.timers.tick(GAP);
  assert.equal(runs(), 0);
  // A later turn schedules again.
  sup.scheduleOwnerRequestIntake();
  t.mock.timers.tick(DELAY);
  assert.equal(runs(), 1);
  sup.stop();
});
