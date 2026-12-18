import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor, OWNER_REQUEST_INTAKE_COALESCE_MS } from "../src/fleet/supervisor.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { createNodeControlWorker } from "../src/node-control.js";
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

test("the fleet capability builds the state once for a GET /fleet/api/state reply, and sends the same reply", async () => {
  let reads = 0;
  // Every read returns an equal but separate object, as getState() does.
  const state = () => ({
    mode: "observe", snapshot: { threads: [{ key: "codex:t1" }] }, actions: [],
    questions: [{ id: "fq_1", status: "open", title: "Merge?", contextSnapshot: { repo: "acme/app" } }],
    reviewClosed: [{ id: "fq_0", status: "answered", answeredAt: "2026-12-17T00:00:00Z", contextSnapshot: { repo: "acme/app" } }],
    cards: [{ id: "fq_1", questionId: "fq_1", headline: "Merge?" }]
  });
  const supervisor = { getState: () => { reads += 1; return state(); }, getActiveWork: () => ({ items: [] }), trackWork: () => ({ id: "aw_1" }) };
  const capability = createFleetCapability(supervisor);
  const wire = await capability.invoke("request", { method: "GET", path: "/fleet/api/state" });
  assert.equal(reads, 1);
  // What the old reply held: the route's body, then a second, separate read.
  const route = createFleetCapability({ ...supervisor, getState: state });
  const old = await route.invoke("request", { method: "GET", path: "/fleet/api/state" });
  assert.equal(JSON.stringify(wire), JSON.stringify({ response: old.response, state: state(), activeWork: { items: [] } }));
  assert.deepEqual(wire.state, state());
  assert.equal(wire.response.status, 200);
  assert.ok(wire.response.body.cards[0].revision);

  // Any other request still reads the state for the envelope after the route.
  reads = 0;
  const other = await capability.invoke("request", { method: "POST", path: "/fleet/api/active-work", body: { goal: "Check the preview" } });
  assert.deepEqual(other.response.body, { id: "aw_1" });
  assert.deepEqual(other.state, state());
  assert.equal(reads, 1);
  // A lightweight read sends no state at all.
  reads = 0;
  const light = await capability.invoke("request", { method: "GET", path: "/fleet/api/state", lightweight: true });
  assert.equal(light.lightweight, true);
  assert.equal(light.state, undefined);
  assert.equal(reads, 1);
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

test("a card built from the deck's complete known sets equals one that rebuilds them", () => {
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
    assert.deepEqual(buildSupervisorCard(q, { ...common, knownComplete: true }), buildSupervisorCard(q, common), q.id);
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

function intakeSupervisor(t, delayMs) {
  const dir = tempDir(t, "openagi-intake-coalesce-");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [], ...(delayMs === undefined ? {} : { ownerRequestIntakeCoalesceMs: delayMs }) }
  });
  let runs = 0;
  const intake = sup.reconcileOwnerRequestIntake.bind(sup);
  sup.reconcileOwnerRequestIntake = (...args) => { runs += 1; return intake(...args); };
  t.after(() => sup.stop());
  return { sup, runs: () => runs };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("owner chat turns run the request intake once per burst, after the coalescing delay", async (t) => {
  assert.equal(OWNER_REQUEST_INTAKE_COALESCE_MS, 15_000);
  const { sup, runs } = intakeSupervisor(t, 40);
  sup.scheduleOwnerRequestIntake();
  sup.scheduleOwnerRequestIntake();
  await wait(10);
  sup.scheduleOwnerRequestIntake();
  assert.equal(runs(), 0, "nothing runs before the delay");
  await wait(80);
  assert.equal(runs(), 1, "one run reads the whole burst");
  // A later turn starts a new window.
  sup.scheduleOwnerRequestIntake();
  await wait(80);
  assert.equal(runs(), 2);
});

test("a scan's intake after the last owner turn stands in for the turn's own run", async (t) => {
  const { sup, runs } = intakeSupervisor(t, 40);
  sup.scheduleOwnerRequestIntake();
  sup.reconcileOwnerRequestIntake({ now: NOW }); // the scan's own, at its end
  await wait(80);
  assert.equal(runs(), 1, "the turn was read by the scan's run: no second run");

  // A turn after the scan's run is not covered by it: the window's run
  // still goes ahead.
  sup.scheduleOwnerRequestIntake();
  await wait(10);
  sup.reconcileOwnerRequestIntake({ now: NOW });
  assert.equal(runs(), 2);
  sup.scheduleOwnerRequestIntake();
  await wait(80);
  assert.equal(runs(), 3, "the turn after the scan's run gets its own run");
});

test("stopping the supervisor drops a pending chat-turn intake", async (t) => {
  const { sup, runs } = intakeSupervisor(t, 30);
  sup.scheduleOwnerRequestIntake();
  sup.stop();
  await wait(60);
  assert.equal(runs(), 0);
});
