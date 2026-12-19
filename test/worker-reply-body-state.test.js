import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { createFleetRoute, STATE_IN_ENVELOPE } from "../src/fleet/routes.js";

// The replies a worker sends its main over the node link. A full reply
// carries the whole state in its envelope; its body used to carry a second
// copy that no main reads, which doubled owner actions to ~8-9 MB.

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const roundTrip = (value) => JSON.parse(JSON.stringify(value));
const url = (p) => new URL(p, "http://localhost");

// A fleet computer's supervisor, enough for the routes below. Every
// getState() returns an equal but separate object, as the real one does,
// and is counted.
function stubSupervisor() {
  let mode = "observe";
  const counts = { reads: 0 };
  const state = () => ({
    mode, enabled: true, lastError: null, settings: { tickMinutes: 5 },
    snapshot: { threads: [{ key: "codex:t1", title: "Thread one" }] },
    actions: [{ id: "fa_1", status: "done" }],
    questions: [{ id: "fq_1", status: "open", title: "Merge?", options: ["Merge", "Wait"], threadKey: "codex:t1", contextSnapshot: { repo: "acme/app" } }],
    reviewClosed: [{ id: "fq_0", status: "answered", answeredAt: "2026-12-17T00:00:00Z", contextSnapshot: { repo: "acme/app" } }],
    cards: [{ id: "fq_1", questionId: "fq_1", headline: "Merge?" }],
    ledger: { "codex:t1": { nudges: 1 } }, lastPrReads: { "acme/app#1": "2026-12-18T04:00:00Z" }
  });
  const supervisor = {
    counts,
    getState: () => { counts.reads += 1; return state(); },
    getActiveWork: () => ({ items: [{ id: "aw_1" }], prompts: [{ id: "p1", mark: "m1" }] }),
    dismissQuestion: async (id) => ({ id, status: "dismissed" }),
    muteThread: async () => ({ until: "2026-12-18T06:00:00.000Z" }),
    unmuteThread: async () => ({ until: null }),
    setMode: async (next) => { mode = next; return next; },
    tick: async () => ({}),
    catchUpActions: async () => ({ actions: [{ id: "fa_1" }], full: true }),
    actCard: async () => null,
    closedCardDetail: () => ({ detail: "That decision was answered.", reason: "answered" }),
    sendOwnerMessage: async () => ({ delivery: { status: "sent", route: "codex-send" } })
  };
  return { supervisor, state };
}

// What a worker before this change sent: the route's answer with its copy
// of the state as the body, the state and Active Work in the envelope.
function oldCapability(supervisor) {
  const route = createFleetRoute({ supervisor });
  return async (payload) => {
    const response = await route(payload.method, payload.path, url(payload.path), async () => payload.body ?? {}, { remote: true });
    if (payload.lightweight === true) return { response, lightweight: true };
    return { response, state: supervisor.getState(), activeWork: supervisor.getActiveWork() };
  };
}

const REQUESTS = [
  { method: "POST", path: "/fleet/api/questions/fq_1", body: { dismiss: true } },
  { method: "POST", path: "/fleet/api/threads/codex:t1/mute", body: { hours: 2 } },
  { method: "POST", path: "/fleet/api/threads/codex:t1/unmute", body: {} },
  { method: "GET", path: "/fleet/api/catch-up/actions", body: {} },
  { method: "POST", path: "/fleet/api/send", body: { threadKey: "codex:t1", message: "Please rebase." } },
  { method: "POST", path: "/fleet/api/cards/fq_9/act", body: { op: "primary" } }
];

test("a full fleet reply carries the state once, in its envelope: the body keeps every other field", async () => {
  for (const request of REQUESTS) {
    const before = stubSupervisor();
    const after = stubSupervisor();
    const old = roundTrip(await oldCapability(before.supervisor)(request));
    const now = roundTrip(await createFleetCapability(after.supervisor).invoke("request", request));
    assert.ok(old.response.body.state, `${request.path}: the old body held a copy`);
    assert.equal(now.response.body.state, undefined, `${request.path}: no copy in the body`);
    assert.equal(now.response.status, old.response.status, request.path);
    const { state: _copy, ...rest } = old.response.body;
    assert.deepEqual(now.response.body, rest, `${request.path}: every other field as before`);
    assert.deepEqual(now.state, old.state, `${request.path}: the same envelope state`);
    assert.deepEqual(now.state, after.state());
    assert.deepEqual(now.activeWork, old.activeWork);
    // The copy was one more state read per reply.
    assert.equal(after.supervisor.counts.reads, before.supervisor.counts.reads - 1, `${request.path}: one state read fewer`);
    assert.ok(JSON.stringify(now).length < JSON.stringify(old).length, request.path);
  }
});

test("scan and mode answer over the link with the envelope marker, and with the state everywhere else", async () => {
  for (const [request, check] of [
    [{ method: "POST", path: "/fleet/api/scan", body: {} }, () => {}],
    [{ method: "POST", path: "/fleet/api/mode", body: { mode: "auto" } }, (state) => assert.equal(state.mode, "auto")]
  ]) {
    const { supervisor } = stubSupervisor();
    const reply = roundTrip(await createFleetCapability(supervisor).invoke("request", request));
    assert.deepEqual(reply.response, { status: 200, body: STATE_IN_ENVELOPE }, request.path);
    check(reply.state);
    assert.ok(Array.isArray(reply.state.questions) && Array.isArray(reply.state.actions));
    // A lightweight request (no main sends one for these) has no envelope:
    // its body is still the whole state.
    const light = roundTrip(await createFleetCapability(stubSupervisor().supervisor).invoke("request", { ...request, lightweight: true }));
    assert.equal(light.lightweight, true);
    assert.ok(Array.isArray(light.response.body.questions), `${request.path}: lightweight body is the state`);
    // The HTTP route (a main's apps, a worker's own page) still answers with the state.
    const local = createFleetRoute({ supervisor: stubSupervisor().supervisor });
    const answer = await local(request.method, request.path, url(request.path), async () => request.body);
    assert.equal(answer.status, 200);
    assert.ok(Array.isArray(answer.body.questions), `${request.path}: HTTP route answers with the state`);
    assert.ok(answer.body.cards[0].revision, "with card revisions, as before");
  }
  // A mode the fleet computer refuses: the same error, without the copy.
  const { supervisor } = stubSupervisor();
  supervisor.setMode = async () => "observe";
  const refused = roundTrip(await createFleetCapability(supervisor).invoke("request", { method: "POST", path: "/fleet/api/mode", body: { mode: "auto" } }));
  assert.equal(refused.response.status, 503);
  assert.deepEqual(Object.keys(refused.response.body), ["error"]);
});

test("the HTTP route still puts its state in every body", async () => {
  for (const request of REQUESTS) {
    const { supervisor } = stubSupervisor();
    const answer = await createFleetRoute({ supervisor })(request.method, request.path, url(request.path), async () => request.body);
    assert.ok(Array.isArray(answer.body.state?.questions), `${request.path}: HTTP body keeps its state`);
    assert.equal(answer.body.state.ledger, undefined, "the slimmed copy, as before");
  }
});

test("a lightweight reply leaves out the state copy too, and is otherwise unchanged", async () => {
  const { supervisor } = stubSupervisor();
  const request = { method: "GET", path: "/fleet/api/ask-supervisor", lightweight: true };
  const old = roundTrip(await oldCapability(stubSupervisor().supervisor)(request));
  const now = roundTrip(await createFleetCapability(supervisor).invoke("request", request));
  assert.equal(now.lightweight, true);
  assert.equal(now.state, undefined);
  const { state: _copy, ...rest } = old.response.body;
  assert.ok(_copy);
  assert.deepEqual(now.response.body, rest);
});

test("a main applies a reply without the copy exactly as one with it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-18T12:00:00Z") });
  const answers = [];
  for (const capability of [(sup) => oldCapability(sup), (sup) => (payload) => createFleetCapability(sup).invoke("request", payload)]) {
    const { supervisor } = stubSupervisor();
    const invoke = capability(supervisor);
    const runtime = { nodeCapabilities: { dispatch: async (nodeId, cap, op, payload) => roundTrip(await invoke(payload)) } };
    const main = new RemoteFleetSupervisor({ runtime, nodeId: "worker-a", dataDir: tempDir(t, "openagi-main-") });
    t.after(() => main.stop());
    const route = createFleetRoute({ supervisor: main });
    await main.refresh();
    const seen = [];
    for (const request of [...REQUESTS, { method: "POST", path: "/fleet/api/scan", body: {} }, { method: "POST", path: "/fleet/api/mode", body: { mode: "auto" } }]) {
      const answer = await route(request.method, request.path, url(request.path), async () => request.body, { actor: "owner" });
      seen.push({ request: request.path, status: answer.status, body: roundTrip(answer.body), mirror: roundTrip(main.getState()), activeWork: main.activeWorkSignature });
    }
    // Methods that hand the worker's body back: only its state key goes.
    const sent = await main.sendOwnerMessage("codex:t1", "Please rebase.");
    const { state: _sentState, ...sentRest } = roundTrip(sent);
    seen.push({ sendOwnerMessage: sentRest, dismissed: roundTrip(await main.dismissQuestion("fq_1")), ticked: roundTrip(await main.tick()), mode: await main.setMode("observe") });
    answers.push(seen);
  }
  assert.deepEqual(answers[1], answers[0]);
  assert.equal(answers[1][0].status, 200);
});
