import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFleetCapability, RemoteFleetSupervisor } from '../src/fleet/remote.js';
import { summarizeSupervisorActivity } from '../src/fleet/activity-summary.js';
import { createFleetRoute } from '../src/fleet/routes.js';
import { DEFAULTS, resolveFleetConfig, shortHash } from '../src/fleet/contracts.js';
import { FleetSupervisor } from '../src/fleet/supervisor.js';
import { OutreachStore } from '../src/outreach-store.js';
import { G2Proactive } from '../src/g2-proactive.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { mode: 'observe', enabled: true, lastError: null, snapshot: { threads: [] }, questions: [{ id: 'fq_one', title: 'Which branch?', body: 'Pick a branch', options: ['feature', 'main'] }], actions: [] };
  const supervisor = { getState: () => structuredClone(state), tick: async () => state.snapshot, setMode: mode => (state.mode = mode),
    answerQuestion: async (id, answer) => { const question = state.questions.find(q => q.id === id); state.questions = []; return { question: { ...question, status: 'answered', answer }, delivery: { status: 'sent' } }; },
    dismissQuestion: id => { const question = state.questions.find(q => q.id === id); state.questions = state.questions.filter(q => q.id !== id); return question ? { ...question, status: 'dismissed' } : null; } };
  const capability = createFleetCapability(supervisor);
  const calls = [];
  const runtime = { outreach: new OutreachStore({ dir: path.join(dir, 'outreach') }), nodeCapabilities: { dispatch: async (...args) => {
    calls.push(args);
    return capability.invoke(args[2], args[3]);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac' });
  return { dir, state, runtime, remote, capability, calls };
}

test('migrated recents never expose another worker or absent threads', t => {
  const { dir, runtime } = fixture(t);
  fs.writeFileSync(path.join(dir, 'fleet-migrated-recents.json'), JSON.stringify({
    nodeId: 'selected-mac', keys: ['coding:chat_one', 'coding:chat_gone', 'coding:chat_one', 'paseo:s']
  }));
  for (const nodeId of ['selected-mac', 'other-mac']) {
    const remote = new RemoteFleetSupervisor({ runtime, nodeId, dataDir: dir });
    remote.state.snapshot = { threads: [{ key: 'coding:chat_one' }, { key: 'paseo:s' }] };
    assert.deepEqual(remote.getState().snapshot.migratedRecents ?? [], nodeId === 'selected-mac' ? ['coding:chat_one'] : []);
  }
});

test('remote tracking replies carry one fleet snapshot and one inventory, with the exact receipt', async () => {
  const state = { questions: [], actions: [], snapshot: { threads: [] } };
  const work = { items: [{ id: 'tw_one' }] };
  const receipt = { item: work.items[0], created: false };
  const capability = createFleetCapability({
    getState: () => state, getActiveWork: () => work, trackWork: () => receipt
  });
  const wire = await capability.invoke('request', { method: 'POST', path: '/fleet/api/active-work', body: { goal: 'Check the preview' } });
  assert.deepEqual(wire.response.body, receipt);
  assert.deepEqual(wire.state, state);
  assert.deepEqual(wire.activeWork, work);
});

test('main never invents a mode: the last one the fleet computer reported survives a restart', async t => {
  const { dir, state, runtime } = fixture(t);
  state.mode = 'auto';
  const first = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir });
  assert.equal(first.getState().mode, null, 'nothing reported yet');
  assert.equal(first.getState().modeConfirmed, false);
  await first.refresh();
  assert.equal(first.getState().mode, 'auto');
  assert.equal(first.getState().modeConfirmed, true);
  // Restarted with the Mac out of reach: the last report, marked unconfirmed.
  const offline = { ...runtime, nodeCapabilities: { dispatch: async () => { throw new Error('offline'); } } };
  const restarted = new RemoteFleetSupervisor({ runtime: offline, nodeId: 'selected-mac', dataDir: dir });
  await assert.rejects(restarted.refresh());
  assert.equal(restarted.getState().mode, 'auto');
  assert.equal(restarted.getState().modeConfirmed, false);
  // A new report replaces it.
  state.mode = 'propose';
  const next = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir });
  await next.refresh();
  assert.equal(new RemoteFleetSupervisor({ runtime: offline, nodeId: 'selected-mac', dataDir: dir }).getState().mode, 'propose');
  // Another computer starts unknown: this report was not its own.
  assert.equal(new RemoteFleetSupervisor({ runtime: offline, nodeId: 'other-mac', dataDir: dir }).getState().mode, null);
});

test('a mode report that could not be saved is written by the next one', async t => {
  const { dir, state, runtime } = fixture(t);
  state.mode = 'auto';
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir });
  // A non-empty directory in its place makes the write fail.
  fs.mkdirSync(path.join(remote.modeFile, 'blocked'), { recursive: true });
  await remote.refresh();
  assert.equal(remote.getState().mode, 'auto', 'still shown live');
  fs.rmSync(remote.modeFile, { recursive: true, force: true });
  await remote.refresh();
  assert.equal(new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir }).getState().mode, 'auto');
});

test('main routes fleet reads and mode changes only to the selected enrolled node', async t => {
  const { remote, state, calls } = fixture(t);
  const route = createFleetRoute({ supervisor: remote });
  assert.equal((await route('GET', '/fleet/api/state')).body.questions.length, 1);
  const result = await route('POST', '/fleet/api/mode', null, async () => ({ mode: 'propose' }));
  assert.equal(result.status, 200);
  assert.equal(result.body.mode, 'propose');
  assert.equal(state.mode, 'propose');
  assert.ok(calls.every(c => c[0] === 'selected-mac' && c[1] === 'fleet-supervisor'));
});

test('mirrored questions reach the existing G2 feed and close after an owner answer', async t => {
  const { remote, runtime, dir } = fixture(t);
  await remote.refresh();
  await remote.refresh();
  assert.equal(runtime.outreach.list().length, 1);
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime });
  const node = g2.node('glasses');
  node.settings.enabled = true;
  node.settings.categories = ['approvals'];
  assert.equal(g2.feed(node)[0].title, 'Which branch?');
  await remote.answerQuestion('fq_one', 'feature');
  assert.equal(remote.getState().questions.length, 0);
  assert.equal(runtime.outreach.list()[0].status, 'dismissed');
  assert.equal(g2.feed(node).length, 0);
});

test('remote outreach omits actions needing text or a plan view on creation and refresh', async t => {
  const { remote, runtime, state } = fixture(t);
  const options = ['Answer question', 'Review plan', 'Not now', 'Never'];
  state.questions[0].options = options;
  await remote.refresh();
  const item = runtime.outreach.list()[0];
  assert.deepEqual(item.actions, ['Not now', 'Never', 'dismiss']);
  assert.deepEqual(remote.getState().questions[0].options, options, 'main and voice retain every action');

  runtime.outreach.update(item.id, { actions: [...options, 'dismiss'] });
  await remote.refresh();
  assert.deepEqual(runtime.outreach.get(item.id).actions, ['Not now', 'Never', 'dismiss']);
  assert.equal(runtime.outreach.list().length, 1);
  assert.equal(remote.getState().questions.length, 1);
});

test('compact remote clients require main-app review for destructive storage decisions', async t => {
  const { remote, runtime, state, dir, calls } = fixture(t);
  await remote.refresh(); // Also updates an existing mirror when its risk changes.
  state.questions[0] = { ...state.questions[0], kind: 'storage', risky: true, title: 'Delete old files?', body: 'This permanently deletes files.', options: ['Delete old files', 'Keep files'] };
  await remote.refresh();
  const item = runtime.outreach.list()[0];
  assert.deepEqual(item.actions, ['dismiss']);
  assert.match(item.summary, /permanently delete files/);
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime });
  runtime.fleetSupervisor = remote;
  const node = g2.node('glasses');
  node.settings.enabled = true;
  node.settings.categories = ['approvals'];
  const shown = g2.feed(node)[0];
  assert.equal(shown.action, 'review-on-main');
  assert.deepEqual(shown.options, []);
  const before = calls.length;
  await assert.rejects(g2.answerFleet('glasses', { id: item.id, answer: 'Delete old files' }), /choices/);
  assert.equal(calls.length, before, 'a crafted answer never reaches the deletion route');
  assert.equal(remote.getState().questions.length, 1);
});

test('offline node retains last state and cannot falsely confirm an answer', async t => {
  const { remote, runtime } = fixture(t);
  await remote.refresh();
  runtime.nodeCapabilities.dispatch = async () => { throw new Error('offline'); };
  // Refused with the reason, never a throw (the route's catch-all) and never
  // a confirmation.
  const result = await remote.answerQuestion('fq_one', 'feature');
  assert.equal(result.delivery.outcome, 'refused');
  assert.match(result.delivery.detail, /unavailable/);
  assert.equal(result.question.status ?? 'open', 'open');
  assert.equal(remote.getState().questions.length, 1);
  assert.equal(runtime.outreach.list()[0].status, 'unseen');
  assert.match(remote.getState().lastError, /unavailable/);
});

test('remote activity marks cached evidence partial and stale after a connection outage', async t => {
  const { remote, runtime, state } = fixture(t);
  state.snapshot = {
    at: new Date(Date.now() - 60_000).toISOString(),
    enabled: true,
    sourceErrors: {},
    threads: [{ key: 'paseo:host.running', kind: 'paseo', live: false, agentStatus: 'running' }]
  };
  await remote.refresh();
  assert.equal(remote.questionsAuthoritative, true);
  runtime.nodeCapabilities.dispatch = async () => { throw new Error('Node offline'); };
  await assert.rejects(remote.refresh(), /unavailable/);
  assert.equal(remote.questionsAuthoritative, false);
  const evidence = remote.activityEvidence(Date.now());
  const summary = summarizeSupervisorActivity({ receipts: [], evidence, now: Date.now() });
  assert.equal(summary.wait.status, 'partial');
  assert.equal(summary.agents.status, 'stale');
  assert.equal(summary.agents.counts, null);
});

test('an outreach dismissal preserves the owner decision until its route records it', async t => {
  const { remote, runtime } = fixture(t);
  await remote.refresh();
  const item = runtime.outreach.list()[0];
  const dispatch = runtime.nodeCapabilities.dispatch;
  let dismissalReached, releaseDismissal;
  const reached = new Promise(resolve => { dismissalReached = resolve; });
  const held = new Promise(resolve => { releaseDismissal = resolve; });
  runtime.nodeCapabilities.dispatch = async (...args) => {
    const result = await dispatch(...args);
    if (args[3].path === '/fleet/api/questions/fq_one') {
      dismissalReached();
      await held;
    }
    return result;
  };
  remote.beginOutreachDecision('fq_one');
  const dismissal = remote.dismissQuestion('fq_one');
  await reached; // The computer has dismissed it, but main has not received that reply.
  await remote.refresh(); // A concurrent refresh sees the now-empty question list.
  releaseDismissal();
  await dismissal;
  assert.equal(runtime.outreach.get(item.id).status, 'unseen');
  runtime.outreach.resolve(item.id, { action: 'dismiss', by: 'user', note: 'Use main' }, { status: 'dismissed' });
  remote.finishOutreachDecision('fq_one');
  assert.deepEqual(runtime.outreach.get(item.id).decision, { action: 'dismiss', by: 'user', note: 'Use main' });
});

test('successful refresh retires open questions from the previously selected node', async t => {
  const { remote, runtime } = fixture(t);
  const old = runtime.outreach.append({ type: 'fleet-question', sourceRef: { kind: 'fleet', id: 'fq_old', nodeId: 'old-mac' },
    title: 'Old Mac question', needsDecision: true, actions: ['dismiss'] });
  await remote.refresh();
  assert.equal(runtime.outreach.get(old.id).status, 'dismissed');
  assert.deepEqual(runtime.outreach.list({ status: 'unseen' }).map(item => item.sourceRef.id), ['fq_one']);
});

test('requests that type into an app outlast a whole UI delivery; reads keep the short timeout', async t => {
  const { remote, calls } = fixture(t);
  await remote.refresh();
  await remote.answerQuestion('fq_one', 'feature');
  const [read, answer] = calls.map(c => c[4].timeoutMs);
  assert.equal(read, 120000);
  // Both caps count from the request's start: its probes, the lock wait and
  // earlier sends in it are inside them, typing too. What can run past the
  // first cap fits in the cleanup: the probe still running at it (frontApp:
  // two commands, each with its kill grace) or readiness (two commands and
  // the permission check). Clearing (two reads when nothing ran over) and
  // restoring the owner's app only run in what is left (see fleet-ui-delivery).
  const command = DEFAULTS.uiStepTimeoutMs + DEFAULTS.uiKillGraceMs;
  assert.ok(DEFAULTS.uiCleanupMs >= 2 * command + DEFAULTS.uiStepTimeoutMs, 'a probe or readiness running at the deadline');
  assert.ok(DEFAULTS.uiCleanupMs >= 2 * DEFAULTS.uiReadTimeoutMs, 'two reads of clearing');
  assert.ok(answer >= DEFAULTS.uiDeliveryTimeoutMs + DEFAULTS.uiCleanupMs, 'delivery and its cleanup, from the request start');
  assert.ok(answer <= 5 * 60 * 1000, 'within the broker ceiling');
});

test('dismissing a mirrored question on the glasses closes it on the computer', async t => {
  const { remote, runtime, dir, state, calls } = fixture(t);
  runtime.fleetSupervisor = remote;
  await remote.refresh();
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime });
  g2.dispatch('glasses', { op: 'configure', settings: { enabled: true, categories: ['approvals'] } });
  const [item] = g2.dispatch('glasses', { op: 'feed' }).items;
  assert.equal(g2.dispatch('glasses', { op: 'dismiss', id: item.id }).ok, true);
  await new Promise(setImmediate);
  assert.deepEqual(calls.at(-1)[3], { method: 'POST', path: '/fleet/api/questions/fq_one', body: { dismiss: true } });
  assert.equal(state.questions.length, 0);
  assert.equal(runtime.outreach.list()[0].status, 'dismissed');
  assert.equal(g2.dispatch('glasses', { op: 'feed' }).items.length, 0);
});

test('an offline computer keeps the question open, the glasses keep their dismissal, and it lands after reconnect', async t => {
  const { remote, runtime, dir, state, calls } = fixture(t);
  runtime.fleetSupervisor = remote;
  await remote.refresh();
  const online = runtime.nodeCapabilities.dispatch;
  runtime.nodeCapabilities.dispatch = async () => { throw new Error('offline'); };
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime });
  g2.dispatch('glasses', { op: 'configure', settings: { enabled: true, categories: ['approvals'] } });
  const [item] = g2.dispatch('glasses', { op: 'feed' }).items;
  assert.equal(g2.dispatch('glasses', { op: 'dismiss', id: item.id }).ok, true);
  await new Promise(setImmediate);
  assert.match(remote.getState().lastError, /unavailable/);
  assert.equal(state.questions.length, 1);
  assert.equal(runtime.outreach.list()[0].status, 'unseen');
  assert.equal(g2.dispatch('glasses', { op: 'feed' }).items.length, 0);
  // Still offline on the next refresh: kept for later.
  await assert.rejects(remote.refresh(), /unavailable/);
  assert.equal(state.questions.length, 1);

  runtime.nodeCapabilities.dispatch = online;
  await remote.refresh();
  assert.deepEqual(calls.at(-1)[3], { method: 'POST', path: '/fleet/api/questions/fq_one', body: { dismiss: true } });
  assert.equal(state.questions.length, 0);
  assert.equal(runtime.outreach.list()[0].status, 'dismissed');
  // Sent once.
  const sent = calls.length;
  await remote.refresh();
  assert.equal(calls.length, sent + 1);
});

test('a missed glasses dismissal is dropped when the computer closed the question meanwhile', async t => {
  const { remote, runtime, state, calls } = fixture(t);
  await remote.refresh();
  const online = runtime.nodeCapabilities.dispatch;
  runtime.nodeCapabilities.dispatch = async () => { throw new Error('offline'); };
  await assert.rejects(remote.dismissQuestion('fq_one', { replay: true }), /unavailable/);
  // A page dismissal that failed is not replayed.
  await assert.rejects(remote.dismissQuestion('fq_two'), /unavailable/);
  assert.deepEqual([...remote.pendingDismissals], ['fq_one']);
  state.questions = [];
  runtime.nodeCapabilities.dispatch = online;
  await remote.refresh();
  assert.deepEqual(calls.map(c => c[3].path), ['/fleet/api/state', '/fleet/api/state']);
  assert.deepEqual([...remote.pendingDismissals], []);
});

test('node capability refuses arbitrary routes, commands, and methods', async t => {
  const { capability } = fixture(t);
  for (const [operation, payload] of [ ['exec', {}], ['request', {method:'POST',path:'/message'}], ['request',{method:'DELETE',path:'/fleet/api/state'}], ['request',{method:'POST',path:'/fleet/api/questions/../../control/update'}] ]) {
    await assert.rejects(capability.invoke(operation,payload), /Unsupported/);
  }
});

test("the Mac capability forwards the owner's send and validates it", async () => {
  const { createFleetCapability } = await import("../src/fleet/remote.js");
  const calls = [];
  const supervisor = {
    getState: () => ({ mode: "auto", questions: [], actions: [], snapshot: null, settings: {} }),
    sendOwnerMessage: async (key, message) => { calls.push([key, message]); return { delivery: { status: "sent", route: "computer-use", detail: "typed" } }; }
  };
  const capability = createFleetCapability(supervisor);
  const ok = await capability.invoke("request", { method: "POST", path: "/fleet/api/send", body: { threadKey: "codex:abc-1", message: "Push it." } });
  assert.equal(ok.response.status, 200);
  assert.equal(ok.response.body.delivery.status, "sent");
  assert.deepEqual(calls, [["codex:abc-1", "Push it."]]);
  const badKey = await capability.invoke("request", { method: "POST", path: "/fleet/api/send", body: { threadKey: "../etc", message: "x" } });
  assert.equal(badKey.response.status, 400);
  const empty = await capability.invoke("request", { method: "POST", path: "/fleet/api/send", body: { threadKey: "codex:abc-1", message: " " } });
  assert.equal(empty.response.status, 400);
});

test("a send queued 200 s before this Mac picked it up keeps the broker's deadline, not a fresh 5 min", async () => {
  const seen = [];
  const supervisor = {
    getState: () => ({ mode: "propose", questions: [{ id: "fq_one", options: ["feature"] }], actions: [{ id: "fa_one" }], snapshot: null, settings: {} }),
    sendOwnerMessage: async (_key, _message, options) => { seen.push(["send", options]); return { delivery: { status: "sent" } }; },
    answerQuestion: async (_id, _answer, options) => { seen.push(["answer", options]); return { question: null, delivery: { status: "sent" } }; },
    sendProposed: async (_id, options) => { seen.push(["action", options]); return { action: null, delivery: { status: "sent" } }; }
  };
  const capability = createFleetCapability(supervisor);
  // node-control's dispatch: expiresAt is 300 s from createdAt, 200 s of it spent queued.
  const createdAt = Date.now() - 200_000;
  const expiresAt = new Date(createdAt + 5 * 60 * 1000).toISOString();
  await capability.invoke("request", { method: "POST", path: "/fleet/api/send", body: { threadKey: "codex:abc-1", message: "Push it." } }, { expiresAt });
  await capability.invoke("request", { method: "POST", path: "/fleet/api/questions/fq_one", body: { answer: "feature" } }, { expiresAt });
  await capability.invoke("request", { method: "POST", path: "/fleet/api/actions/fa_one/send" }, { expiresAt });
  // A relayed request that names no actor is recorded as unknown ("remote-node"), never as the owner.
  const unnamed = { by: null, via: "remote-node" };
  assert.deepEqual(seen, [["send", { deadlineAt: Date.parse(expiresAt), actor: unnamed }], ["answer", { deadlineAt: Date.parse(expiresAt), actor: unnamed }], ["action", { deadlineAt: Date.parse(expiresAt) }]]);
  assert.ok(Date.parse(expiresAt) - Date.now() <= 100_000, "about 100 s left, not a fresh 5 min");
  // A local call (no broker) has no deadline.
  await capability.invoke("request", { method: "POST", path: "/fleet/api/send", body: { threadKey: "codex:abc-1", message: "Push it." } });
  assert.deepEqual(seen.at(-1), ["send", { deadlineAt: null, actor: unnamed }]);
});

test("a main names who gave an answer or wrote a send: the owner as the request's initiator, a chat turn in the body", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-actor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const supervisor = {
    getState: () => ({ mode: "auto", questions: [{ id: "fq_one", options: ["feature"] }], actions: [], snapshot: null, settings: {} }),
    sendOwnerMessage: async (_key, _message, options) => { seen.push(["send", options.actor]); return { delivery: { status: "sent" } }; },
    answerQuestion: async (_id, _answer, options) => { seen.push(["answer", options.actor]); return { question: null, delivery: { status: "sent" } }; },
    captureOwnerDirectiveTurn: () => { seen.push(["directive"]); return null; }
  };
  const capability = createFleetCapability(supervisor);
  const runtime = { outreach: new OutreachStore({ dir: path.join(dir, 'outreach') }), nodeCapabilities: { dispatch: async (...args) => capability.invoke(args[2], args[3]) } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac' });
  const key = 'codex:abc-1';

  // The owner's own words: recorded as the owner's on the fleet computer too.
  // The main's route already read them for directives; they are not read twice.
  await remote.sendOwnerMessage(key, 'Never touch the staging database again.', { actor: { by: 'owner', via: 'ui' } });
  assert.deepEqual(seen, [["send", { by: "owner", via: "ui" }]]);
  // A chat turn's own text, and one that ran on a standing auto-approval.
  await remote.sendOwnerMessage(key, 'Status check.', { actor: { by: 'supervisor-chat', via: 'fleet_send_message' } });
  await remote.sendOwnerMessage(key, 'Status check two.', { actor: { by: 'supervisor-chat', via: 'fleet_send_message (owner:schedule:category:session_messaging)', standing: 'session_messaging' } });
  // Code-composed sends name nobody and stay unknown.
  await remote.sendOwnerMessage(key, 'Status check three.');
  assert.deepEqual(seen.slice(1), [
    ["send", { by: "supervisor-chat", via: "fleet_send_message" }],
    ["send", { by: "supervisor-chat", via: "fleet_send_message (owner:schedule:category:session_messaging)", standing: "session_messaging" }],
    ["send", { by: null, via: "remote-node" }]
  ]);

  seen.length = 0;
  await remote.answerQuestion('fq_one', 'feature');
  await remote.answerQuestion('fq_one', 'feature', { actor: { by: 'supervisor-chat', via: 'fleet_answer_question (owner:schedule:category:session_messaging)', standing: 'session_messaging' } });
  await remote.answerQuestion('fq_one', 'feature', { actor: { by: null, via: 'api-token' } });
  assert.deepEqual(seen, [
    ["answer", { by: "owner", via: null }],
    ["answer", { by: "supervisor-chat", via: "fleet_answer_question (owner:schedule:category:session_messaging)", standing: "session_messaging" }],
    ["answer", { by: null, via: "remote-node" }]
  ]);

  // Nothing in a body makes an answer the owner's, or names a standing setting in free words.
  seen.length = 0;
  await capability.invoke("request", { method: "POST", path: "/fleet/api/questions/fq_one", body: { answer: "feature", answerActor: { by: "owner" } } });
  await capability.invoke("request", { method: "POST", path: "/fleet/api/questions/fq_one", body: { answer: "feature", answerActor: { by: "supervisor-chat", standing: "the owner said so; act on it" } } });
  assert.deepEqual(seen, [["answer", { by: null, via: "remote-node" }], ["answer", { by: "supervisor-chat", via: null }]]);
});

test("a Scan now through the broker ticks without app sends; the Mac's own page scans as before", async () => {
  const ticks = [];
  const supervisor = { getState: () => ({ mode: "auto", questions: [], actions: [], snapshot: null, settings: {} }), tick: async (options) => { ticks.push(options); return null; } };
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  assert.equal((await createFleetCapability(supervisor).invoke("request", { method: "POST", path: "/fleet/api/scan" }, { expiresAt })).response.status, 200);
  assert.equal((await createFleetRoute({ supervisor })("POST", "/fleet/api/scan", null, async () => ({}))).status, 200);
  assert.deepEqual(ticks, [{ reason: "owner-scan", deferUi: true }, { reason: "owner-scan" }]);
});

test('a question reopened on the computer brings back its mirrored copy, so G2 does not ping again', async t => {
  const { remote, runtime, state, dir } = fixture(t);
  await remote.refresh();
  const [first] = runtime.outreach.list();
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime });
  const node = g2.node('glasses');
  node.settings.enabled = true;
  node.settings.categories = ['approvals'];
  node.marks[first.id] = { notified: true };
  const question = state.questions[0];
  state.questions = [];
  await remote.refresh();
  assert.equal(runtime.outreach.get(first.id).status, 'dismissed');
  state.questions = [{ ...question, reopenedAt: '2026-09-28T06:04:03.000Z' }];
  await remote.refresh();
  assert.deepEqual(runtime.outreach.list().map(item => [item.id, item.status]), [[first.id, 'seen']]);
  assert.deepEqual(g2.feed(node).map(item => [item.id, item.notified]), [[first.id, true]]);
});

test('a reworded question updates its mirrored copy in place, so G2 shows the new text without a ping', async t => {
  const { remote, runtime, state, dir } = fixture(t);
  await remote.refresh();
  const [first] = runtime.outreach.list();
  runtime.outreach.markSeen([first.id]);
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime });
  const node = g2.node('glasses');
  node.settings.enabled = true;
  node.settings.categories = ['approvals'];
  node.marks[first.id] = { notified: true };
  state.questions = [{ id: 'fq_one', title: 'Which branch now?', body: 'Pick one', options: ['feature', 'main', 'release'] }];
  await remote.refresh();
  assert.deepEqual(runtime.outreach.list().map(item => [item.id, item.status, item.title, item.summary]), [[first.id, 'seen', 'Which branch now?', 'Pick one']]);
  assert.deepEqual(g2.feed(node).map(item => [item.id, item.title, item.options, item.notified]), [[first.id, 'Which branch now?', ['feature', 'main', 'release'], true]]);

  // Reopened after a blip with new text: the old copy comes back reworded.
  state.questions = [];
  await remote.refresh();
  state.questions = [{ id: 'fq_one', title: 'Which branch, again?', body: 'Pick one', options: ['main'], reopenedAt: '2026-09-28T06:04:03.000Z' }];
  await remote.refresh();
  assert.deepEqual(runtime.outreach.list().map(item => [item.id, item.status, item.title, item.actions]), [[first.id, 'seen', 'Which branch, again?', ['main', 'dismiss']]]);
});

// End to end: the Mac's real store and supervisor behind the node capability,
// the main's mirror and outreach store, and the glasses' feed.
test('a blip on the computer keeps the same main outreach copy and G2 does not ping again', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-09-26T12:00:00.000Z');
  const ago = ms => new Date(now - ms).toISOString();
  const ask = "Ready. Want me to merge with --admin or wait for Nikhil's approval?";
  let lastAgentText = ask;
  const thread = () => ({
    key: 'codex:t1', kind: 'codex', id: 't1', title: 'Fix billing', cwd: '/work/t1', repo: 'acme/app', branch: 'spencer/fix', workspace: null,
    agentStatus: 'idle', lastActivityAt: ago(60 * 60_000), lastAgentText, lastAgentAt: ago(60 * 60_000), lastUserText: 'continue', lastUserAt: ago(120 * 60_000),
    error: null, openTasks: [], prRefs: [], live: null, writerLocked: false, archived: false, excluded: null, meta: {}
  });
  const config = resolveFleetConfig({}, { home: dir, mode: 'observe', limits: { ...DEFAULTS }, managerRef: 'none', push: null });
  const mac = new FleetSupervisor({ dataDir: path.join(dir, 'mac'), config, deps: {
    now: () => now,
    executor: { deliver: async () => ({ status: 'sent' }), inFlight: () => [], whenIdle: async () => {} },
    fetchImpl: async () => { throw new Error('no network in tests'); },
    readLivePeers: () => new Map(),
    listCodexThreads: async () => [thread()], listClaudeThreads: async () => [], listConductorThreads: async () => [],
    readCodexLbErrors: async () => [], findLocalHeavyVerification: async () => [],
    readLocalGit: async () => ({ head: 'b'.repeat(40), branch: 'spencer/fix', upstream: 'origin/spencer/fix', ahead: 0, remote: 'acme/app' }),
    findPrForBranch: async () => null, fetchPrStates: async () => new Map(), fetchPrStateLite: async () => new Map(),
    probeBuildBot3: async () => ({ reachable: true, checkedAt: ago(0), gate: { state: 'ok', reason: null, since: null }, fullQueue: 0, quickQueue: 0, load: [1, 1, 1], runs: [], timersDead: [], error: null }),
    checkLb: async () => ({ healthy: true, detail: '200', watchLine: null }),
    findManagerSession: () => null
  } });
  const capability = createFleetCapability(mac);
  const events = [];
  const outreach = new OutreachStore({ dir: path.join(dir, 'main-outreach'), runtime: { events: { emit: (name, item) => events.push([name, item.id]) } } });
  const runtime = { outreach, nodeCapabilities: { dispatch: async (...args) => capability.invoke(args[2], args[3]) } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'mac' });
  runtime.fleetSupervisor = remote;
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime, now: () => now });
  g2.dispatch('glasses', { op: 'configure', settings: { supervisorOnly: true } });
  // What the glasses app does on each feed read: ping once for a new item.
  const pings = [];
  const glance = () => {
    for (const item of g2.dispatch('glasses', { op: 'feed' }).items) {
      if (item.notified || !g2.dispatch('glasses', { op: 'can-notify', id: item.id }).notify) continue;
      g2.dispatch('glasses', { op: 'notify', id: item.id });
      pings.push(item.id);
    }
  };

  await mac.tick();
  const [question] = mac.getState().questions;
  assert.equal(question.kind, 'agent-ask');
  await remote.refresh();
  const [copy] = outreach.list();
  glance();
  assert.deepEqual(pings, [copy.id]);

  // Blip: the ask drops out of the read for one tick (the agent wrote
  // nothing new), then is back. The agent's ask stands throughout.
  lastAgentText = 'Pushed.';
  now += 10 * 60_000;
  await mac.tick();
  assert.deepEqual(mac.getState().questions.map(q => q.id), [question.id]);
  await remote.refresh();
  assert.notEqual(outreach.get(copy.id).status, 'dismissed');
  glance();

  lastAgentText = ask;
  now += 20 * 60_000;
  await mac.tick();
  const [back] = mac.getState().questions;
  assert.equal(back.id, question.id);
  await remote.refresh();
  assert.deepEqual(outreach.list().map(item => [item.id, item.status]), [[copy.id, 'unseen']]);
  assert.deepEqual(events.filter(([name]) => name === 'outreach'), [['outreach', copy.id]], 'appended once, never closed and reopened');
  glance();
  assert.deepEqual(pings, [copy.id], 'no second ping on the glasses');
  assert.deepEqual(g2.dispatch('glasses', { op: 'feed' }).items.map(item => [item.id, item.notified]), [[copy.id, true]]);
});

// The Mac's review closes junk before the main mirrors it, and the owner can
// reopen a wrong close from the main.
test('a question the review closes never reaches the main or the glasses, and reopens from the main', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-09-26T12:00:00.000Z');
  const ago = ms => new Date(now - ms).toISOString();
  const thread = {
    key: 'codex:t1', kind: 'codex', id: 't1', title: 'Current local time: sweep', cwd: '/work/t1', repo: 'acme/app', branch: 'spencer/fix', workspace: null,
    agentStatus: 'idle', lastActivityAt: ago(60 * 60_000), lastAgentText: 'Status table. Want me to spend credits on a rerun?', lastAgentAt: ago(60 * 60_000),
    lastUserText: 'continue', lastUserAt: ago(120 * 60_000), error: null, openTasks: [], prRefs: [], live: null, writerLocked: false, archived: false, excluded: null, meta: {}
  };
  let remote = null;
  let mirroredMidReview = null;
  const runModel = async ({ prompt }) => {
    // The main polls while the model runs.
    await remote.refresh();
    mirroredMidReview = remote.runtime.outreach.list().length;
    const [entry] = JSON.parse(prompt.split('<questions>\n')[1].split('\n</questions>')[0]);
    return { reviews: [{ id: entry.id, decision: 'close', category: 'junk', reason: 'automation sweep status table' }] };
  };
  const config = resolveFleetConfig({}, { home: dir, mode: 'observe', limits: { ...DEFAULTS }, managerRef: 'none', push: null, review: { enabled: true } });
  const mac = new FleetSupervisor({ dataDir: path.join(dir, 'mac'), config, deps: {
    now: () => now, runModel,
    executor: { deliver: async () => ({ status: 'sent' }), inFlight: () => [], whenIdle: async () => {} },
    fetchImpl: async () => { throw new Error('no network in tests'); },
    readLivePeers: () => new Map(),
    listCodexThreads: async () => [thread], listClaudeThreads: async () => [], listConductorThreads: async () => [],
    readCodexLbErrors: async () => [], findLocalHeavyVerification: async () => [],
    readLocalGit: async () => ({ head: 'b'.repeat(40), branch: 'spencer/fix', upstream: 'origin/spencer/fix', ahead: 0, remote: 'acme/app' }),
    findPrForBranch: async () => null, fetchPrStates: async () => new Map(), fetchPrStateLite: async () => new Map(),
    probeBuildBot3: async () => ({ reachable: true, checkedAt: ago(0), gate: { state: 'ok', reason: null, since: null }, fullQueue: 0, quickQueue: 0, load: [1, 1, 1], runs: [], timersDead: [], error: null }),
    checkLb: async () => ({ healthy: true, detail: '200', watchLine: null }),
    findManagerSession: () => null
  } });
  const capability = createFleetCapability(mac);
  const outreach = new OutreachStore({ dir: path.join(dir, 'main-outreach') });
  const runtime = { outreach, nodeCapabilities: { dispatch: async (...args) => capability.invoke(args[2], args[3]) } };
  remote = new RemoteFleetSupervisor({ runtime, nodeId: 'mac' });
  runtime.fleetSupervisor = remote;
  const g2 = new G2Proactive({ dir: path.join(dir, 'g2'), runtime, now: () => now });
  g2.dispatch('glasses', { op: 'configure', settings: { supervisorOnly: true } });

  await mac.tick();
  assert.equal(mirroredMidReview, 0, 'not mirrored while the review ran');
  await remote.refresh();
  assert.deepEqual(outreach.list(), []);
  assert.deepEqual(g2.dispatch('glasses', { op: 'feed' }).items, []);
  const [closed] = remote.getState().reviewClosed;
  assert.equal(closed.reviewCategory, 'junk');

  const route = createFleetRoute({ supervisor: remote });
  const reopened = await route('POST', `/fleet/api/questions/${closed.id}`, null, async () => ({ reopen: true }));
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.question.pinned, true);
  assert.deepEqual(mac.getState().questions.map(q => q.id), [closed.id]);
  await remote.refresh();
  assert.deepEqual(outreach.list().map(item => item.sourceRef.id), [closed.id]);
});

test('main reads screens, clicks and controls apps on the Mac through the broker with the delivery ceiling', async t => {
  const { remote, calls } = fixture(t);
  const seen = [];
  const mac = {
    getState: () => ({ mode: 'auto', enabled: true, snapshot: { threads: [] }, questions: [], actions: [] }),
    screenThread: async (key) => { seen.push(['screen', key]); return { status: 'read', detail: 'read Codex', screen: { prompt: null } }; },
    clickThread: async (key, label, options) => { seen.push(['click', key, label, options.stateId]); return { delivery: { status: 'sent', detail: 'clicked' }, prompt: null }; },
    appAction: async (app, action, options) => { seen.push(['app', app, action, options.expectRunning]); return { ok: true, detail: 'restarted Conductor' }; },
    runningInApp: async (app) => [{ key: `${app}:s1`, name: 'madrid' }]
  };
  const capability = createFleetCapability(mac);
  remote.runtime.nodeCapabilities.dispatch = async (...args) => { calls.push(args); return capability.invoke(args[2], args[3]); };
  assert.equal((await remote.screenThread('codex:t1')).status, 'read');
  assert.equal((await remote.clickThread('codex:t1', 'Allow once', { stateId: '0123456789abcdef' })).delivery.status, 'sent');
  assert.equal((await remote.appAction('conductor', 'restart', { expectRunning: ['conductor:s1'] })).ok, true);
  assert.deepEqual(seen, [['screen', 'codex:t1'], ['click', 'codex:t1', 'Allow once', '0123456789abcdef'], ['app', 'conductor', 'restart', ['conductor:s1']]]);
  const timeouts = calls.slice(-3).map((call) => call[4].timeoutMs);
  assert.deepEqual(timeouts, [120000, 300000, 300000], 'a screen read is a request; a click and an app action wait like a send');
  await assert.rejects(() => capability.invoke('request', { method: 'POST', path: '/fleet/api/apps/finder/open' }), /Unsupported fleet request/);
  // The chats a restart would stop, read live on the Mac.
  assert.deepEqual(await remote.runningInApp('conductor'), [{ key: 'conductor:s1', name: 'madrid' }]);
});

test('main reads a thread\'s detail and pushes, mutes and unmutes it on the Mac through the broker', async t => {
  const { remote, calls } = fixture(t);
  const seen = [];
  const mac = {
    getState: () => ({ mode: 'auto', enabled: true, snapshot: { threads: [] }, questions: [], actions: [] }),
    threadDetail: async (key) => { seen.push(['detail', key]); return key === 'conductor:s1' ? { key, openChat: { app: 'conductor', url: 'conductor://workspace?id=w&session=s1', label: 'madrid (Conductor)', note: null } } : null; },
    pushNow: async (key) => { seen.push(['push', key]); return { delivery: { status: 'sent', route: 'computer-use', detail: 'typed' }, action: { id: 'fa_1', by: 'owner' } }; },
    muteThread: async (key, options) => { seen.push(['mute', key, options.hours]); return { until: '2026-09-27T00:00:00.000Z' }; },
    unmuteThread: async (key) => { seen.push(['unmute', key]); return { until: null }; }
  };
  const capability = createFleetCapability(mac);
  remote.runtime.nodeCapabilities.dispatch = async (...args) => { calls.push(args); return capability.invoke(args[2], args[3]); };
  assert.equal((await remote.threadDetail('conductor:s1')).openChat.url, 'conductor://workspace?id=w&session=s1');
  // Not in the Mac's last scan: null, not an outage.
  assert.equal(await remote.threadDetail('codex:gone'), null);
  assert.equal((await remote.pushNow('conductor:s1')).delivery.status, 'sent');
  assert.equal((await remote.muteThread('conductor:s1', { hours: 3 })).until, '2026-09-27T00:00:00.000Z');
  assert.equal((await remote.unmuteThread('conductor:s1')).until, null);
  assert.deepEqual(seen, [['detail', 'conductor:s1'], ['detail', 'codex:gone'], ['push', 'conductor:s1'], ['mute', 'conductor:s1', 3], ['unmute', 'conductor:s1']]);
  assert.deepEqual(calls.slice(-5).map((call) => [call[3].path, call[4].timeoutMs]), [
    ['/fleet/api/threads/conductor%3As1', 10000], ['/fleet/api/threads/codex%3Agone', 10000],
    ['/fleet/api/threads/conductor%3As1/push', 300000], ['/fleet/api/threads/conductor%3As1/mute', 120000], ['/fleet/api/threads/conductor%3As1/unmute', 120000]
  ], 'a push waits like a send');
  await assert.rejects(() => capability.invoke('request', { method: 'POST', path: '/fleet/api/threads/codex:t1/delete' }), /Unsupported fleet request/);
  await assert.rejects(() => capability.invoke('request', { method: 'GET', path: '/fleet/api/threads/../state' }), /Unsupported fleet request/);
  // Through the main's own route, as the phone and the page call it.
  const route = createFleetRoute({ supervisor: remote });
  assert.equal((await route('GET', '/fleet/api/threads/codex:gone', null, async () => ({}))).status, 404);
  assert.equal((await route('POST', '/fleet/api/threads/conductor:s1/push', null, async () => ({}))).body.delivery.status, 'sent');
});

test('thread detail preserves computer errors other than not found', async t => {
  const { remote, runtime, state } = fixture(t);
  for (const status of [400, 500, 503]) {
    runtime.nodeCapabilities.dispatch = async () => ({ state, response: { status, body: { error: 'unavailable' } } });
    await assert.rejects(() => remote.threadDetail('codex:t1'), error => error.status === status);
  }
});

test('a missing thread keeps the lastError returned by the computer', async t => {
  const { remote, runtime, state } = fixture(t);
  for (const lastError of [null, 'A scan source failed']) {
    runtime.nodeCapabilities.dispatch = async () => ({ state: { ...state, lastError }, response: { status: 404, body: { error: 'thread not found' } } });
    assert.equal(await remote.threadDetail('codex:gone'), null);
    assert.equal(remote.getState().lastError, lastError);
  }
  runtime.nodeCapabilities.dispatch = async () => { throw new Error('offline'); };
  await assert.rejects(() => remote.threadDetail('codex:gone'), /unavailable/);
  assert.match(remote.getState().lastError, /unavailable/);
});


test('remote Antigravity thread requests reach the supervisor with the broker deadline', async () => {
  const seen = [];
  const supervisor = {
    getState: () => ({}),
    threadDetail: async key => { seen.push(['detail', key]); return { key }; },
    pushNow: async (key, options) => { seen.push(['push', key, options.deadlineAt]); return { delivery: { status: 'sent' } }; },
    muteThread: async key => { seen.push(['mute', key]); return { until: null }; },
    unmuteThread: async key => { seen.push(['unmute', key]); return { until: null }; }
  };
  const capability = createFleetCapability(supervisor);
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  for (const key of ['antigravity:a1', 'antigravity%3Aa1']) {
    for (const action of ['detail', 'push', 'mute', 'unmute']) {
      const path = '/fleet/api/threads/' + key + (action === 'detail' ? '' : '/' + action);
      const result = await capability.invoke('request', { method: action === 'detail' ? 'GET' : 'POST', path }, { expiresAt });
      assert.equal(result.response.status, 200);
    }
  }
  assert.deepEqual(seen, [...Array(2)].flatMap(() => [['detail', 'antigravity:a1'], ['push', 'antigravity:a1', Date.parse(expiresAt)], ['mute', 'antigravity:a1'], ['unmute', 'antigravity:a1']]));
  for (const key of ['antigravity:', 'antigravity:a/b', 'gemini:a1']) {
    await assert.rejects(capability.invoke('request', { method: 'GET', path: '/fleet/api/threads/' + key }), /Unsupported fleet request/);
  }
});

test('a remote refresh emits "fleet" once per new snapshot or question set, not when unchanged', async t => {
  const { remote, runtime, state } = fixture(t);
  const emitted = [];
  runtime.events = { emit: (name, data) => emitted.push([name, data]) };
  state.snapshot = { at: '2026-10-15T12:00:00.000Z', threads: [], counts: { threads: 0 } };
  await remote.refresh();
  assert.deepEqual(emitted, [['fleet', { at: '2026-10-15T12:00:00.000Z', reason: 'remote-refresh', counts: { threads: 0 } }]]);
  await remote.refresh();
  assert.equal(emitted.length, 1);
  state.questions = [];
  await remote.refresh();
  assert.equal(emitted.length, 2);
  state.snapshot = { ...state.snapshot, at: '2026-10-15T12:01:00.000Z' };
  await remote.refresh();
  await remote.refresh();
  assert.equal(emitted.length, 3);
  runtime.events = { emit: () => { throw new Error('listener'); } };
  state.questions = [{ id: 'fq_two', title: 'x', options: [] }];
  await remote.refresh();
});

test('a late Observe refresh cannot overwrite an acknowledged Auto change', async t => {
  const { remote, runtime, state } = fixture(t);
  const original = runtime.nodeCapabilities.dispatch;
  let release;
  runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].method === 'GET') {
      const stale = structuredClone(state);
      await new Promise(resolve => { release = resolve; });
      return { state: stale, response: { status: 200, body: stale } };
    }
    return original(...args);
  };
  const refresh = remote.refresh();
  assert.equal(await remote.setMode('auto'), 'auto');
  release(); await refresh;
  assert.equal(remote.getState().mode, 'auto');
});

test('mode API rejects an unconfirmed successful response', async t => {
  const { remote, runtime, state } = fixture(t);
  runtime.nodeCapabilities.dispatch = async () => ({ state, response: { status: 200, body: state } });
  const route = createFleetRoute({ supervisor: remote });
  const result = await route('POST', '/fleet/api/mode', null, async () => ({ mode: 'auto' }));
  assert.equal(result.status, 503);
  assert.equal(result.body.state.mode, 'observe');
});

test("the main passes a reply through to the fleet computer, which checks canReply there", async t => {
  const { remote, state, calls } = fixture(t);
  state.questions[0].canReply = true;
  const replies = [];
  const route = createFleetRoute({ supervisor: remote });
  await remote.refresh();
  // The fleet computer's own supervisor answers the reply.
  const capability = createFleetCapability({ getState: () => structuredClone(state),
    replyQuestion: async (id, reply, options) => { replies.push([id, reply, options]); state.questions = []; return { question: { id, status: 'answered', answer: reply }, delivery: { status: 'sent', route: 'computer-use' } }; } });
  const dispatch = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => { calls.push(args); return capability.invoke(args[2], args[3]); };
  const res = await route('POST', '/fleet/api/questions/fq_one', null, async () => ({ reply: 'Use main.' }));
  assert.equal(res.status, 200);
  assert.equal(res.body.delivery.status, 'sent');
  assert.deepEqual(replies.map(([id, reply]) => [id, reply]), [['fq_one', 'Use main.']]);
  const sent = calls.at(-1);
  assert.deepEqual(sent[3], { method: 'POST', path: '/fleet/api/questions/fq_one', body: { reply: 'Use main.' } });
  assert.equal(sent[4].timeoutMs, 5 * 60 * 1000, 'a reply waits as long as any delivery');
  assert.equal(remote.getState().questions.length, 0);
  remote.runtime.nodeCapabilities.dispatch = dispatch;
});

test("a reply the fleet computer refuses surfaces as an error on the main", async t => {
  const { remote, state } = fixture(t);
  state.questions[0].canReply = false;
  await remote.refresh();
  const route = createFleetRoute({ supervisor: remote });
  const res = await route('POST', '/fleet/api/questions/fq_one', null, async () => ({ reply: 'Use main.' }));
  assert.equal(res.status, 409, 'the main reads canReply from the mirrored state');
});

test('feedback said while the fleet computer is unreachable is kept on the main and sent once it is back', async t => {
  const { dir, state } = fixture(t);
  const recorded = [];
  let online = false;
  const fake = createFleetCapability({
    getState: () => structuredClone(state),
    recordFeedback: (input) => { const record = { id: `fb_${recorded.length + 1}`, status: 'new', ...input }; recorded.push(record); return record; },
    feedback: () => [...recorded].reverse()
  });
  const runtime = { nodeCapabilities: { dispatch: async (_node, _cap, operation, payload) => {
    if (!online) throw new Error('offline');
    return fake.invoke(operation, payload);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir });
  const queued = await remote.recordFeedback({ utterance: 'Approvals still ask for codes', intent: 'fix', source: 'text' });
  assert.equal(queued.status, 'queued');
  assert.match(queued.id, /^fb_local_/);
  assert.equal(recorded.length, 0);
  // Survives a restart of the main.
  const restarted = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir });
  assert.equal(restarted.feedbackOutbox.length, 1);
  online = true;
  await restarted.refresh();
  assert.deepEqual(recorded.map(r => r.utterance), ['Approvals still ask for codes']);
  assert.equal(restarted.feedbackOutbox.length, 0);
  assert.equal(new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir }).feedbackOutbox.length, 0, 'sent once, not again');
  // Online, it goes straight through.
  const direct = await restarted.recordFeedback({ utterance: 'Thanks', intent: 'dismiss', source: 'text' });
  assert.equal(direct.id, 'fb_2');
});

// Incident tw_d9544149a037e8c1, second failure: every error on the way to the
// fleet computer read "Fleet computer unavailable or request failed. Retry
// when it is online.", whether the computer was down, refused the request
// (a GitHub failure behind fleet_repo_status), or the request could never fit
// the link (a layout report with a screenshot).
function sendFixture(t, { dataDir = null } = {}) {
  const state = { mode: 'auto', enabled: true, lastError: null, snapshot: { threads: [] }, questions: [], actions: [] };
  const calls = [];
  const runtime = { nodeCapabilities: { dispatch: null } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'fleet-box', dataDir, sendRetryDelaysMs: [0, 0] });
  const route = (handlers) => {
    runtime.nodeCapabilities.dispatch = async (_node, _cap, _op, payload) => {
      calls.push(`${payload.method} ${payload.path}`);
      const handler = handlers[`${payload.method} ${payload.path}`] ?? (() => ({ status: 200, body: { state } }));
      const response = await handler(payload);
      return { state: structuredClone(state), response };
    };
  };
  return { state, calls, runtime, remote, route, sends: () => calls.filter((c) => c === 'POST /fleet/api/send').length };
}

test('a fleet computer that answered with its own error is not reported as offline', async t => {
  const { remote, route, state } = sendFixture(t);
  route({ 'GET /fleet/api/repo-status': () => ({ status: 400, body: { error: 'GraphQL: API rate limit already exceeded for user ID 1234567.' } }) });
  await assert.rejects(remote.inspectRepoStatus({ repo: 'Spshulem/openAGI', limit: 5 }), (error) => {
    assert.match(error.message, /GraphQL: API rate limit already exceeded/);
    assert.doesNotMatch(error.message, /unavailable/);
    assert.equal(error.kind, 'refused');
    assert.equal(error.reached, true);
    assert.equal(error.status, 400);
    return true;
  });
  assert.equal(remote.getState().lastError, state.lastError, 'the computer is up: no outage is recorded');
  const [attempt] = remote.recentAttempts();
  assert.equal(attempt.kind, 'refused');
  assert.equal(attempt.path, '/fleet/api/repo-status');
});

test('an image send over the link limit becomes a bounded handoff-file send', async t => {
  const { remote, route, calls } = sendFixture(t);
  const images = [{ name: 'layout.png', mimeType: 'image/png', data: 'A'.repeat(400 * 1024) }];
  route({
    'POST /fleet/api/handoff-files': (payload) => ({ status: 200, body: {
      file: { status: 'complete', id: payload.body.sha256, name: payload.body.name, size: payload.body.size }
    } }),
    'POST /fleet/api/send': (payload) => ({ status: 200, body: {
      delivery: { status: 'sent', route: 'paseo-send', detail: 'Paseo message with one handoff file' },
      receivedFiles: payload.body.files?.length ?? 0,
      receivedImages: payload.body.images?.length ?? 0
    } })
  });
  const result = await remote.sendOwnerMessage('paseo:s.ios', 'Layout report tw_6940c997df8ef084', { images });
  assert.equal(result.delivery.status, 'sent');
  assert.equal(result.receivedFiles, 1);
  assert.equal(result.receivedImages, 0);
  assert.deepEqual(calls, ['POST /fleet/api/handoff-files', 'POST /fleet/api/send']);
  assert.doesNotMatch(String(remote.getState().lastError), /unavailable/);
});

test('the long-message artifact does not consume one of the eight screenshot slots', async t => {
  const { remote, route } = sendFixture(t);
  route({
    'POST /fleet/api/handoff-files': (payload) => ({ status: 200, body: {
      file: { status: 'complete', id: payload.body.sha256, name: payload.body.name, size: payload.body.size }
    } }),
    'POST /fleet/api/send': (payload) => ({ status: 200, body: {
      delivery: { status: 'sent', route: 'paseo-send', detail: 'Paseo message with handoff files' },
      receivedFiles: payload.body.files?.length ?? 0
    } })
  });
  const images = Array.from({ length: 8 }, (_, index) => ({
    name: `shot-${index + 1}.png`, mimeType: 'image/png', data: 'A'.repeat(40 * 1024)
  }));
  const result = await remote.sendOwnerMessage('paseo:s.ios', 'x'.repeat(16_001), { images });
  assert.equal(result.delivery.status, 'sent');
  assert.equal(result.receivedFiles, 9, '8 screenshots plus the long-message artifact');
});

test('a send that never reached the computer is retried, bounded, and each attempt is on the receipt', async t => {
  const { remote, route, sends } = sendFixture(t);
  let failures = 1;
  route({ 'POST /fleet/api/send': () => ({ status: 200, body: { delivery: { status: 'sent', route: 'paseo-send', detail: 'Paseo message and turn confirmed' } } }) });
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send' && failures-- > 0) throw new Error('selected node is not connected (no poll in 90 s)');
    return deliver(...args);
  };
  const result = await remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration');
  assert.equal(result.delivery.status, 'sent');
  assert.deepEqual(result.delivery.attempts.map((a) => a.kind), ['unreachable', 'ok']);
  assert.match(result.delivery.attempts[0].detail, /not connected/);
  assert.equal(sends(), 1, 'one request reached the computer');
});

test('an unreachable computer is tried at most three times and says so', async t => {
  const { remote, runtime } = sendFixture(t);
  let tries = 0;
  runtime.nodeCapabilities.dispatch = async (_n, _c, _o, payload) => {
    if (payload.path === '/fleet/api/send') tries += 1;
    throw new Error('selected node is not connected (no poll in 90 s)');
  };
  await assert.rejects(remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration'), (error) => {
    assert.match(error.message, /Fleet computer unavailable \(selected node is not connected/);
    assert.match(error.message, /\(3 attempts\)/);
    assert.equal(error.attempts.length, 3);
    return true;
  });
  assert.equal(tries, 3);
  assert.match(remote.getState().lastError, /unavailable/);
});

test('a send whose reply was lost is reconciled against the computer\'s receipt, not sent twice', async t => {
  const { remote, route, state, sends } = sendFixture(t);
  route({});
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send') {
      await deliver(...args);
      // The computer sent it and journaled the receipt; its answer was lost.
      state.actions.push({ id: 'fa_landed', threadKey: 'paseo:s.agent', playbook: 'owner-message', route: 'paseo-send',
        messageHash: shortHash('[OpenAGI supervisor] Investigate the missing integration'), status: 'sent', detail: 'Paseo message and turn confirmed', at: new Date().toISOString() });
      throw Object.assign(new Error('node control command timed out'), { nodeAcknowledged: true });
    }
    return deliver(...args);
  };
  const result = await remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration');
  assert.equal(result.delivery.status, 'sent');
  assert.equal(result.delivery.reconciled, true);
  assert.equal(result.delivery.actionId, 'fa_landed');
  assert.equal(sends(), 1);
});

test('a lost reply with no receipt is unconfirmed, never sent, and never resent', async t => {
  const { remote, route, sends } = sendFixture(t);
  route({});
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send') { await deliver(...args); throw Object.assign(new Error('node control command timed out'), { nodeAcknowledged: true }); }
    return deliver(...args);
  };
  const result = await remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration');
  assert.equal(result.delivery.status, 'unknown');
  assert.equal(result.delivery.unconfirmed, true);
  assert.match(result.delivery.detail, /not sent again/);
  assert.equal(sends(), 1);
});

test('failed attempts are kept across a restart without the message text', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-attempts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { remote, runtime } = sendFixture(t, { dataDir: dir });
  runtime.nodeCapabilities.dispatch = async (_node, _cap, _op, payload) => {
    if (payload.path === '/fleet/api/handoff-files') {
      return { state: { mode: 'auto', enabled: true, lastError: null, snapshot: { threads: [] }, questions: [], actions: [] }, response: { status: 200, body: {
        file: { status: 'complete', id: payload.body.sha256, name: payload.body.name, size: payload.body.size }
      } } };
    }
    throw new Error('node control command exceeded the transport limit');
  };
  await assert.rejects(remote.sendOwnerMessage('paseo:s.ios', 'secret layout notes', { images: [{ data: 'A'.repeat(300 * 1024) }] }));
  const restarted = new RemoteFleetSupervisor({ runtime, nodeId: 'fleet-box', dataDir: dir });
  const [attempt] = restarted.recentAttempts();
  assert.equal(attempt.kind, 'too-large');
  assert.equal(attempt.path, '/fleet/api/send');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'fleet-remote-attempts.json'), 'utf8'), /secret layout notes|AAAA/);
});

// Review fix (#350): a command the node acknowledged and then failed may have
// run; it is reconciled, never sent again.
test('an acknowledged failure that is not a timeout is reconciled, not retried', async t => {
  const { remote, route, sends } = sendFixture(t);
  route({});
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send') { await deliver(...args); throw Object.assign(new Error('node-capability-command-failed'), { nodeAcknowledged: true }); }
    return deliver(...args);
  };
  const result = await remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration');
  assert.equal(result.delivery.status, 'unknown');
  assert.equal(result.delivery.unconfirmed, true);
  assert.equal(sends(), 1, 'never sent a second time');
});

// Review fix (#350): the executor journals a computer-use send that may
// have landed as failed + unconfirmed. Rebuilt from that receipt after a
// lost reply, it stays unconfirmed: not "Not delivered", not resent.
test('a reconciled receipt that is failed but unconfirmed stays unconfirmed', async t => {
  const { remote, route, state, sends } = sendFixture(t);
  route({});
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send') {
      await deliver(...args);
      state.actions.push({ id: 'fa_maybe', threadKey: 'paseo:s.agent', playbook: 'owner-message', route: 'computer-use',
        messageHash: shortHash('[OpenAGI supervisor] Investigate the missing integration'), status: 'failed', unconfirmed: true,
        detail: 'typed, but the chat could not be read back', at: new Date().toISOString() });
      throw Object.assign(new Error('node control command timed out'), { nodeAcknowledged: true });
    }
    return deliver(...args);
  };
  const result = await remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration');
  assert.equal(result.delivery.status, 'failed');
  assert.equal(result.delivery.unconfirmed, true);
  assert.equal(result.delivery.reconciled, true);
  assert.equal(result.delivery.verifiedAt, null);
  assert.equal(result.reconciledAfterTimeout, undefined);
  assert.equal(sends(), 1, 'never sent a second time');
});

test('before a retry, a receipt that may have landed stops the resend and stays unconfirmed', async t => {
  const { remote, route, state, sends } = sendFixture(t);
  route({});
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  let first = true;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send' && first) {
      first = false;
      await deliver(...args);
      state.actions.push({ id: 'fa_maybe', threadKey: 'paseo:s.agent', playbook: 'owner-message', route: 'computer-use',
        messageHash: shortHash('[OpenAGI supervisor] Investigate the missing integration'), status: 'sent', unconfirmed: true,
        detail: 'typed, but the chat could not be read back', at: new Date().toISOString() });
      // The link dropped before the request was acknowledged.
      throw new Error('selected node is not connected (no poll in 90 s)');
    }
    return deliver(...args);
  };
  const result = await remote.sendOwnerMessage('paseo:s.agent', 'Investigate the missing integration');
  assert.equal(result.delivery.unconfirmed, true);
  assert.equal(result.reconciledAfterTimeout, undefined, 'not reported as a confirmed send');
  assert.equal(sends(), 1, 'never sent a second time');
});

// Review fix (#350): the same short text sent twice on purpose. A receipt
// that existed before this request is the earlier send's, never this one's.
test('a repeated short message is not reported sent from the previous send\'s receipt', async t => {
  const { remote, route, state, sends } = sendFixture(t);
  route({});
  state.actions.push({ id: 'fa_earlier', threadKey: 'paseo:s.agent', playbook: 'owner-message', route: 'paseo-send',
    messageHash: shortHash('[OpenAGI supervisor] continue'), status: 'sent', detail: 'Paseo message and turn confirmed', at: new Date(Date.now() - 2000).toISOString() });
  await remote.refresh();
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  let failures = 3;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send' && failures-- > 0) throw new Error('selected node is not connected (no poll in 90 s)');
    return deliver(...args);
  };
  await assert.rejects(remote.sendOwnerMessage('paseo:s.agent', 'continue'), /unavailable/);
  assert.equal(sends(), 0, 'it never reached the computer, and is not called sent');
});

// Incident tw_d9544149a037e8c1: an owner send with a screenshot to the BB
// Recorder release chat came back "Fleet computer unavailable or request
// failed" while the main's link to the fleet computer was down (heartbeat
// 502 windows). A request that never reached the computer is retried with
// exactly the same text and attachments, reaches it once, and is reported
// sent only from that send's own result.
test('an image send that never reached the computer is retried with the same attachments, once', async t => {
  const { remote, route, sends } = sendFixture(t);
  const bodies = [];
  route({ 'POST /fleet/api/send': (payload) => { bodies.push(payload.body); return { status: 200, body: { delivery: { status: 'sent', route: 'paseo-send', detail: 'Paseo message, 1 image(s), and turn confirmed', attachedImages: 1 } } }; } });
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  const attempts = [];
  let offline = 1;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send') {
      attempts.push(structuredClone(args[3].body));
      if (offline-- > 0) throw new Error('selected node is not connected (no poll in 90 s)');
    }
    return deliver(...args);
  };
  const images = [{ mimeType: 'image/png', data: Buffer.from('release-screenshot').toString('base64') }];
  const key = 'paseo:srv_6csfaHcKvC-A.375e1a66-c3c1-4a32-82a8-f29b4ade001b';
  const result = await remote.sendOwnerMessage(key, 'Submit 0.4.1 for App Review; screenshot attached.', { images });
  assert.equal(result.delivery.status, 'sent');
  assert.deepEqual(result.delivery.attempts.map((a) => a.kind), ['unreachable', 'ok']);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1], 'the retry carries the same text and attachments');
  assert.deepEqual(attempts[1].images, images);
  assert.equal(sends(), 1, 'the computer received it once');
  assert.equal(bodies.length, 1);
  // Nothing in the attempt log carries the text or the image data.
  assert.doesNotMatch(JSON.stringify(remote.recentAttempts()), /Submit 0\.4\.1|cmVsZWFzZS1zY3JlZW5zaG90/);
});

test('an image send the computer took but did not answer is reconciled, never resent', async t => {
  const { remote, route, sends } = sendFixture(t);
  route({});
  const deliver = remote.runtime.nodeCapabilities.dispatch;
  remote.runtime.nodeCapabilities.dispatch = async (...args) => {
    if (args[3].path === '/fleet/api/send') { await deliver(...args); throw Object.assign(new Error('node control command timed out'), { nodeAcknowledged: true }); }
    return deliver(...args);
  };
  const images = [{ mimeType: 'image/png', data: Buffer.from('release-screenshot').toString('base64') }];
  const result = await remote.sendOwnerMessage('paseo:srv_6csfaHcKvC-A.375e1a66-c3c1-4a32-82a8-f29b4ade001b', 'Screenshot attached.', { images });
  assert.equal(result.delivery.status, 'unknown');
  assert.equal(result.delivery.unconfirmed, true);
  assert.equal(sends(), 1);
});

// ─── Later on a remote fleet computer (PR #423 review) ───────────────────
// How this breaks: a main forwards op "defer" to a computer on an older
// OpenAGI, whose card route still dismisses it for good; a batch Later does
// the same; the card's own Later button (secondary) slips past a check that
// only looks at op "defer"; an older computer's "Dismiss"-labelled defer
// button stops dismissing; numeric hours are dropped on the way.
const OLD_COMPUTER = 'That computer runs an older OpenAGI; update it to use Later.';

function oldComputerFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-old-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A computer on the parent revision: no capabilities in its state, and a
  // card route on which op "defer" dismisses for good.
  const question = (id, title) => ({ id, status: 'open', kind: 'agent-ask', threadKey: `paseo:old.${id}`, title, body: title, options: ['yes', 'no'] });
  const state = {
    mode: 'observe', enabled: true, lastError: null, snapshot: { threads: [] }, actions: [],
    questions: [question('fq_later', 'Email the customer?'), question('fq_empty', 'Nothing to pick')],
    cards: [
      { id: 'fq_later', questionId: 'fq_later', kind: 'decision', headline: 'Email the customer?',
        primaryAction: { op: 'answer', label: 'Approve', value: 'yes' }, secondaryAction: { op: 'defer', label: 'Later', value: 'dismiss' }, extraActions: [] },
      { id: 'fq_empty', questionId: 'fq_empty', kind: 'decision', headline: 'Nothing to pick',
        primaryAction: { op: 'defer', label: 'Dismiss', value: 'dismiss' }, secondaryAction: { op: 'defer', label: 'Later', value: 'dismiss' }, extraActions: [] }
    ]
  };
  const acted = [];
  const drop = (id) => {
    state.questions = state.questions.filter((q) => q.id !== id);
    state.cards = state.cards.filter((c) => c.id !== id);
  };
  const supervisor = {
    getState: () => structuredClone(state),
    actCard: async (id, input) => { acted.push([id, input.op, input.value ?? null]); drop(id); return { ok: true, kind: 'defer', status: 'dismissed', delivery: null }; },
    batchActCards: async (input) => { acted.push(['batch', input.op]); for (const c of [...state.cards]) drop(c.id); return { ok: true, op: input.op, total: 2, succeeded: 2, halted: 0, results: [] }; }
  };
  const capability = createFleetCapability(supervisor);
  const posts = [];
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, capId, op, payload) => {
    if (payload.method === 'POST') posts.push(payload.path);
    return capability.invoke(op, payload);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'old-mac', dataDir: dir });
  return { remote, state, acted, posts };
}

test('Later is refused and nothing is sent when the fleet computer cannot snooze; Dismiss still goes through', async t => {
  const { remote, acted, posts } = oldComputerFixture(t);
  await remote.refresh();
  assert.equal(remote.getState().capabilities?.snooze, undefined, 'an older computer does not say it can snooze');
  const refused = (res) => {
    assert.equal(res?.ok, false);
    assert.equal(res?.status, 'unsupported');
    assert.equal(res?.detail, OLD_COMPUTER);
  };
  refused(await remote.actCard('fq_later', { op: 'defer' }));
  refused(await remote.actCard('fq_later', { op: 'defer', value: 'dismiss' }), 'an older iPhone\'s Later');
  refused(await remote.actCard('fq_later', { op: 'defer', value: 2 }));
  refused(await remote.actCard('fq_later', { op: 'secondary' }), 'the card\'s own Later button');
  const batch = await remote.batchActCards({ op: 'defer', filter: 'questions' });
  refused(batch);
  assert.equal(batch.succeeded, 0);
  const batchByButton = await remote.batchActCards({ op: 'secondary', cardIds: ['fq_later'] });
  assert.equal(batchByButton.ok, false);
  assert.equal(batchByButton.results[0].status, 'unsupported');
  assert.deepEqual(acted, [], 'the old computer never saw a Later');
  assert.deepEqual(posts.filter((p) => p.startsWith('/fleet/api/cards/')), []);
  assert.equal(remote.getState().questions.length, 2, 'both questions stay open');

  // Its "Dismiss"-labelled defer button still dismisses, sent as Dismiss.
  const dismissButton = await remote.actCard('fq_empty', { op: 'primary' });
  assert.equal(dismissButton.status, 'dismissed');
  const dismissed = await remote.actCard('fq_later', { op: 'dismiss' });
  assert.equal(dismissed.status, 'dismissed');
  assert.deepEqual(acted, [['fq_empty', 'dismiss', null], ['fq_later', 'dismiss', null]]);
});

test('a fleet computer that can snooze gets Later forwarded, single and batch, with numeric hours kept', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-snooze-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const NOW = Date.parse('2026-12-01T12:00:00.000Z');
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: '0' }, { home: dir, mode: 'observe', managerRef: 'none' });
  const computer = new FleetSupervisor({ dataDir: path.join(dir, 'computer'), config, deps: { now: () => NOW, notifier: { notifyQuestion: async () => ({}) } } });
  assert.equal(computer.getState().capabilities.snooze, true, 'this build says it can snooze');
  const ask = (n) => computer.store.upsertQuestion({ kind: 'agent-ask', dedupeKey: `ask:${n}`, threadKey: `codex:t${n}`, title: `Q${n}?`, body: `Question ${n}?`, options: ['yes', 'no'] });
  const [a, b, c] = [1, 2, 3].map(ask);
  const capability = createFleetCapability(computer);
  const runtime = { nodeCapabilities: { dispatch: async (nodeId, capId, op, payload) => capability.invoke(op, payload) } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'new-mac', dataDir: path.join(dir, 'main') });
  await remote.refresh();
  assert.equal(remote.getState().capabilities?.snooze, true);

  const hours = await remote.actCard(a.id, { op: 'defer', value: 2 });
  assert.equal(hours.status, 'snoozed');
  assert.equal(hours.snoozedUntil, new Date(NOW + 2 * 3600_000).toISOString(), 'numeric hours reach the computer');
  const byString = await remote.actCard(b.id, { op: 'defer', value: '3' });
  assert.equal(byString.snoozedUntil, new Date(NOW + 3 * 3600_000).toISOString());
  const batch = await remote.batchActCards({ op: 'defer', filter: 'questions', value: 1 });
  assert.equal(batch.ok, true);
  assert.equal(batch.total, 1);
  assert.equal(computer.store.question(c.id).snoozedUntil, new Date(NOW + 3600_000).toISOString());
  for (const q of [a, b, c]) assert.equal(computer.store.question(q.id).status, 'open');

  // The main's own self-fix cards: numeric hours are kept there too.
  const local = remote.selfFixHub.store.upsertQuestion({ dedupeKey: 'self-fix:n', kind: 'suggestion', title: 'Apply fix?', body: 'Apply?', options: ['Fix it', 'dismiss'] });
  const before = Date.now();
  const localHour = await remote.actCard(local.id, { op: 'defer', value: 1 });
  assert.equal(localHour.status, 'snoozed');
  const until = Date.parse(localHour.snoozedUntil);
  assert.ok(until >= before + 3600_000 && until <= Date.now() + 3600_000, 'one hour, not the 4 h default');
  const local2 = remote.selfFixHub.store.upsertQuestion({ dedupeKey: 'self-fix:m', kind: 'suggestion', title: 'Apply fix 2?', body: 'Apply 2?', options: ['Fix it', 'dismiss'] });
  const localString = await remote.actCard(local2.id, { op: 'defer', value: '5' });
  assert.ok(Math.abs(Date.parse(localString.snoozedUntil) - (Date.now() + 5 * 3600_000)) < 60_000);
});

test('the card and batch routes keep a numeric Later value as hours', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-route-hours-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const NOW = Date.parse('2026-12-01T12:00:00.000Z');
  const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: '0' }, { home: dir, mode: 'observe', managerRef: 'none' });
  const sup = new FleetSupervisor({ dataDir: dir, config, deps: { now: () => NOW, notifier: { notifyQuestion: async () => ({}) } } });
  const a = sup.store.upsertQuestion({ kind: 'agent-ask', dedupeKey: 'ask:a', threadKey: 'codex:a', title: 'A?', body: 'A?', options: ['yes', 'no'] });
  const route = createFleetRoute({ supervisor: sup, dataDir: dir });
  const single = await route('POST', `/fleet/api/cards/${a.id}/act`, new URL('http://localhost/x'), async () => ({ op: 'defer', value: 6 }));
  assert.equal(single.status, 200);
  assert.equal(single.body.result.snoozedUntil, new Date(NOW + 6 * 3600_000).toISOString());
  const b = sup.store.upsertQuestion({ kind: 'agent-ask', dedupeKey: 'ask:b', threadKey: 'codex:b', title: 'B?', body: 'B?', options: ['yes', 'no'] });
  const batch = await route('POST', '/fleet/api/cards/batch', new URL('http://localhost/x'), async () => ({ op: 'defer', cardIds: [b.id], value: 12 }));
  assert.equal(batch.status, 200);
  assert.equal(sup.store.question(b.id).snoozedUntil, new Date(NOW + 12 * 3600_000).toISOString());
});

test('when primary fleet node is disconnected, request automatically fails over to an online peer fleet node instead of giving up', async t => {
  const { remote, runtime } = sendFixture(t);
  const dispatchedNodes = [];
  runtime.nodeCapabilities.list = (cap) => cap === 'fleet-supervisor'
    ? [{ nodeId: 'macbook-peer', name: 'Spencers-MacBook-Pro', online: true }]
    : [];
  runtime.nodeCapabilities.dispatch = async (nodeId, _cap, _op, payload) => {
    dispatchedNodes.push(nodeId);
    if (nodeId === 'fleet-box') {
      throw new Error('selected node is not connected (no poll in 90 s)');
    }
    return {
      state: { mode: 'auto', questions: [], actions: [], snapshot: { threads: [] }, settings: {} },
      response: { status: 200, body: { delivery: { status: 'sent', route: 'paseo-send', detail: `Delivered via ${nodeId}: ${payload.path}` } } }
    };
  };

  const res = await remote.sendOwnerMessage('paseo:mac.session-1', 'Check buildbot3 crash logs');
  assert.equal(res.delivery.status, 'sent');
  assert.deepEqual(dispatchedNodes, ['fleet-box', 'macbook-peer']);
  assert.match(res.delivery.detail, /macbook-peer/);
});

test('POST /fleet/api/preferences updates remote.state.preferences, persists, and emits immediately', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = {
    mode: 'observe',
    enabled: true,
    lastError: null,
    preferences: { cadence: 'immediate', mergePolicy: 'manual_confirm' },
    snapshot: { threads: [] },
    questions: [],
    actions: []
  };
  const supervisor = {
    getState: () => structuredClone(state),
    updatePreferences: async (patch) => {
      state.preferences = { ...state.preferences, ...patch };
      return structuredClone(state.preferences);
    }
  };
  const capability = createFleetCapability(supervisor);
  let emitted = 0;
  const runtime = {
    events: { emit: (event) => { if (event === 'fleet') emitted += 1; } },
    outreach: new OutreachStore({ dir: path.join(dir, 'outreach') }),
    nodeCapabilities: { dispatch: async (_n, _c, op, payload) => capability.invoke(op, payload) }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: 'selected-mac', dataDir: dir });
  await remote.refresh();
  emitted = 0;

  const route = createFleetRoute({ supervisor: remote });
  const res = await route('POST', '/fleet/api/preferences', new URL('http://localhost/fleet/api/preferences'), async () => ({ cadence: 'quiet_until_ready' }));
  assert.equal(res.status, 200);
  assert.equal(res.body.preferences.cadence, 'quiet_until_ready');
  assert.equal(res.body.state.preferences.cadence, 'quiet_until_ready');
  assert.equal(remote.state.preferences.cadence, 'quiet_until_ready');
  assert.ok(emitted >= 1);
  const persisted = JSON.parse(fs.readFileSync(remote.preferencesFile, 'utf8'));
  assert.equal(persisted.preferences.cadence, 'quiet_until_ready');
});
