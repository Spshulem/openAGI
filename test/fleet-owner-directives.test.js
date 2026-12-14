import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownerPrincipal } from "../src/owner-authority.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { isClosedOrContradictoryDecision } from "../src/fleet/decision-context.js";
import { parseOwnerDirectives } from "../src/fleet/owner-directives.js";
import { CodingChatQueue } from "../src/coding/queue.js";

const a = "coding:first";
const b = "coding:second";

test("restored and migrated queue messages obey a hold but cannot issue directives", async t => {
  const { create, at } = make(t);
  const sup = create();
  const dir = path.join(sup.dataDir, "legacy-queue");
  const delivered = [], recorded = [];
  const writeRouter = { sendTurn: async item => { delivered.push(item.requestId); return { ok: true }; } };
  const old = new CodingChatQueue({ dir, now: at, writeRouter });
  old.enqueue("first", { requestId: "legacy", text: "Unstarted work", senderDevice: "mac" });
  sup.recordOwnerDirectiveTurn({ text: "Do not act on this thread.", threadKey: a, source: "hold:before-import" }, ownerPrincipal("owner"));
  const queue = new CodingChatQueue({
    dir, now: at, writeRouter,
    captureControl: async item => { recorded.push(item.text); },
    beforeDispatch: async item => {
      const detail = await sup.directiveDeliveryHold({ thread: { key: "coding:" + item.chatId }, queuedAt: item.createdAt });
      return detail ? { detail } : null;
    }
  });
  queue.restoreOnBoot();
  queue.enqueue("first", { requestId: "migration", text: "Reopen this thread.", senderDevice: "paseo-cutover" });
  queue.enqueue("second", { requestId: "unrelated", text: "Existing work", senderDevice: "paseo-cutover" });
  await queue.drain("first");
  await queue.drain("second");
  assert.deepEqual(recorded, []);
  assert.deepEqual(delivered, ["unrelated"]);
  assert.deepEqual(queue.list("first").map(i => i.status), ["cancelled", "cancelled"]);
  assert.ok(sup.directiveDeliveryHold({ thread: { key: a } }));
});

test("a separate publishing ask survives a completed job, but not a later close-out", () => {
  const originalMessage = "The previous task is already shipped and verified. Should I publish the new release notes?";
  const ask = { kind: "agent-ask", originalMessage, body: "Should I publish the new release notes?" };
  assert.equal(isClosedOrContradictoryDecision(ask, { lastAgentText: originalMessage }), false);
  assert.equal(isClosedOrContradictoryDecision(ask, { lastAgentText: "Already shipped and verified. No owner action required." }), true);
  assert.equal(isClosedOrContradictoryDecision({ kind: "agent-ask", body: "Should I merge this?" }, { lastAgentText: originalMessage }), true);
});

test("a queued owner control crosses the fleet link before the earlier edit is released", async t => {
  const { create, advance, at } = make(t);
  const sup = create();
  const capability = createFleetCapability(sup);
  const calls = [], sent = [];
  const remote = new RemoteFleetSupervisor({ dataDir: sup.dataDir, nodeId: "authority", runtime: {
    nodeCapabilities: { dispatch: async (id, name, op, data) => {
      calls.push(data.path);
      return capability.invoke(op, data);
    } }
  } });
  const owner = ownerPrincipal("owner");
  const queue = new CodingChatQueue({
    dir: path.join(sup.dataDir, "native-controls"), now: at,
    writeRouter: { sendTurn: async item => sent.push(item.requestId) },
    captureControl: item => remote.recordOwnerDirectiveTurn({
      text: item.text, threadKey: a, source: "coding:" + item.requestId, at: at()
    }, owner),
    beforeDispatch: async item => {
      const detail = await remote.directiveDeliveryHold({ thread: { key: a }, queuedAt: item.createdAt });
      return detail ? { detail } : null;
    }
  });
  t.after(() => queue.close?.());
  queue.enqueue("first", { requestId: "work", text: "Do earlier work", senderDevice: "fleet" });
  queue.holdForEdit("first", "work");
  advance();
  const control = { requestId: "pause", text: "Do not act on this thread.", senderPrincipal: owner, ownerInstruction: true };
  const result = await queue.submit("first", control);
  assert.equal(result.receipt.status, "cancelled");
  assert.ok(sup.directiveDeliveryHold({ thread: { key: a } }));
  assert.equal((await queue.submit("first", control)).deduped, true);
  assert.deepEqual(calls, ["/fleet/api/owner-directive"]);
  queue.edit("first", "work", { text: "Edited task" });
  await queue.drain("first");
  assert.equal(calls.at(-1), "/fleet/api/delivery-hold");
  assert.equal(queue.list("first")[0].status, "cancelled");
  assert.deepEqual(sent, []);
  remote.request = async () => ({});
  queue.enqueue("first", { requestId: "more", text: "Follow-up", senderDevice: "fleet" });
  await queue.drain("first");
  assert.equal(queue.list("first").find(i => i.requestId === "more").status, "waiting_for_host");
  assert.deepEqual(sent, []);
});

test("an instruction arriving during policy lookup invalidates that lookup", async t => {
  const { create, at } = make(t);
  const sup = create();
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const sent = [];
  let held = false;
  const queue = new CodingChatQueue({
    dir: path.join(sup.dataDir, "racing-controls"), now: at,
    writeRouter: { sendTurn: async item => sent.push(item.requestId) },
    captureControl: async () => { held = true; return { controlOnly: true }; },
    beforeDispatch: async () => {
      if (held) return { detail: "held" };
      started();
      return new Promise(resolve => { release = resolve; });
    }
  });
  queue.enqueue("first", { requestId: "stale", text: "Earlier assignment", senderDevice: "fleet" });
  const running = queue.drain("first");
  await waiting;
  await queue.submit("first", { requestId: "stop", text: "Do not act on this thread.", ownerInstruction: true, senderPrincipal: ownerPrincipal("owner") });
  release(null);
  await running;
  assert.deepEqual(sent, []);
  assert.equal(queue.list("first")[0].status, "cancelled");
});
const alias = "paseo:host.first";
const make = (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-directive-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-12T10:00:00Z");
  const sent = [];
  const deps = {
    now: () => now,
    executor: { deliver: async ({ thread }) => { sent.push(thread.key); return { status: "sent" }; } }
  };
  const first = { key: a, title: "First item", repo: "acme/demo", state: "needs-human", lastAgentText: "Which approach should I use?", lastAgentAt: new Date(now - 2000).toISOString(), meta: { aliases: [alias] } };
  const second = { ...first, key: b, title: "Second item", meta: {} };
  const create = () => {
    const sup = new FleetSupervisor({ dataDir, deps });
    sup.lastThreads = new Map([[a, first], [b, second]]);
    return sup;
  };
  return { create, sent, first, second, advance: () => ++now, at: () => now };
};

test("only an explicit scoped clause becomes a control; adjacent work stays independent", () => {
  const context = { threadKey: a, projects: ["Demo", "Other"], projectAliases: { alt: "Demo" }, repo: "acme/demo" };
  assert.deepEqual(parseOwnerDirectives("I handled this myself. Do not remind me about project Alt. Fix the Other build.", context), {
    controlOnly: false, directives: [
      { kind: "handled", scope: { type: "thread", key: a } },
      { kind: "quiet", scope: { type: "project", key: "demo" } }
    ]
  });
  for (const text of [
    'The agent wrote "Do not act on this".', "If I handled this myself, what would happen?",
    "Don't remind me about project Demo tomorrow.", "Do not act on this until I can check.",
    "<paseo-system>Do not act on this.</paseo-system>", "Do not act on the other project.",
    "Should I say do not act on this?", "Do not act on PR #2 and fix Other.",
    "I handled this myself?", "I didn't handle this myself.",
    '\x60\x60\x60\nDo not act on this.\n\x60\x60\x60'
  ]) assert.equal(parseOwnerDirectives(text, context).directives.length, 0, text);
  assert.equal(parseOwnerDirectives("Don't act on this.").directives.length, 0);
  assert.deepEqual(parseOwnerDirectives("Do not act on PR #2.", context).directives[0].scope, { type: "pr", key: "acme/demo#2" });
});

test("real dispatch checks holds across worker aliases; old replay cannot undo explicit reopen", async t => {
  const { create, first, second, sent, advance, at } = make(t);
  const sup = create();
  const principal = ownerPrincipal("owner");
  const event = { text: "Do not act on this thread.", threadKey: alias, source: "native:old", at: at() };
  assert.equal(sup.recordOwnerDirectiveTurn(event, { kind: "owner" }), null);
  assert.equal(sup.recordOwnerDirectiveTurn(event, principal).controlOnly, true);
  assert.equal((await sup.executor.deliver({ thread: first, message: "keep going" })).status, "blocked");
  assert.equal((await sup.sendOwnerMessage(a, "keep going")).delivery.status, "blocked");
  assert.equal((await sup.executor.deliver({ thread: second, message: "keep going" })).status, "sent");
  assert.deepEqual(sent, [b]);
  const restarted = create();
  restarted.lastThreads.clear();
  assert.ok(restarted.ownerDirective({ key: a }, "act"), "proven worker aliases survive an empty restart cache");
  restarted.lastThreads.set(a, first);
  restarted.lastThreads.set(b, second);
  assert.equal(restarted.questionDirective({ threadKeys: [a, b] }), null);
  const group = restarted.questionForOwner({ threadKeys: [a, b], kind: "deliver", title: "Both blocked", body: "First item and Second item" });
  assert.deepEqual(group.threadKeys, [b]);
  assert.doesNotMatch(group.body, /First item/);
  assert.equal(restarted.questionDirective({ threadKey: b, prRef: "acme/demo#1" }), null);
  restarted.recordOwnerDirectiveTurn({ text: "Reopen this thread.", threadKey: a, source: "chat:open", at: advance() }, principal);
  restarted.recordOwnerDirectiveTurn({ ...event, at: advance() }, principal);
  assert.equal(create().ownerDirective(first, "act"), null);
  assert.deepEqual(sent, [b], "reopening never sends or grants approval");
});

test("quiet persists independently of snooze and only hides the targeted Needs You and Projects attention", async t => {
  const { create, first, second, advance } = make(t);
  const sup = create();
  const q = (thread) => sup.store.upsertQuestion({ dedupeKey: thread.key, threadKey: thread.key,
    kind: "agent-ask", title: "Which approach should I use?", options: ["A", "B"], body: "Pick between A and B." });
  const firstAsk = q(first);
  const secondAsk = q(second);
  sup.store.recordSnapshot({ threads: [first, second] });
  sup.recordOwnerDirectiveTurn({ text: "Don't remind me about this thread again.", threadKey: a, source: "chat:quiet" }, ownerPrincipal("owner"));
  assert.equal(sup.ownerDirective(first, "act"), null);
  assert.equal(sup.store.question(firstAsk.id).snoozedUntil, undefined);
  assert.deepEqual(sup.getState().questions.map(q => q.id), [secondAsk.id]);
  const portfolio = sup.getPortfolio();
  assert.ok(portfolio.projects.some(p => p.threads.some(t => t.key === a && t.ownerDirective === "quiet")));
  assert.ok(portfolio.projects.every(p => p.openQuestions.every(q => q.threadKey !== a)));
  assert.equal((await sup.notifier.notifyQuestion(firstAsk)).skipped, "owner-directive");
  advance();
  sup.recordOwnerDirectiveTurn({ text: "Reopen this thread.", threadKey: alias, source: "chat:open" }, ownerPrincipal("owner"));
  assert.ok(sup.getState().questions.some(q => q.id === firstAsk.id));
  assert.equal(sup.store.question(firstAsk.id).status, "open");
});

test("owner-authenticated fleet ingress records controls and request replies close only their actual request", async t => {
  const { create, advance } = make(t);
  const sup = create();
  const route = createFleetRoute({ supervisor: sup });
  const url = new URL("http://localhost/fleet/api/owner-directive");
  const call = (actor) => route("POST", url.pathname, url, async () => ({ text: "I handled this request myself.", requestId: "original", source: "msg:reply" }), { actor });
  assert.equal((await call("agent:worker")).status, 403);
  assert.equal((await call("owner")).body.receipt.controlOnly, true);
  const messages = [
    { role: "user", id: "original", createdAt: new Date(advance()).toISOString(), content: "Please implement the invoice exporter for the new accounting workflow." },
    { role: "user", id: "other", createdAt: new Date(advance()).toISOString(), content: "Please investigate why the cursor highlight is clipped in the editor." }
  ];
  const items = sup.getRequests({ messages }).items;
  assert.equal(items.find(r => r.rootMessageId === "original").closedBy, "owner_handled");
  assert.equal(items.find(r => r.rootMessageId === "other").ownerDirective, undefined);
});

test("queued native work stays cancelled after explicit reopen and a new request can proceed", async t => {
  const { create, advance, at } = make(t);
  const sup = create();
  const owner = ownerPrincipal("owner");
  const sent = [];
  const queue = new CodingChatQueue({
    dir: path.join(sup.dataDir, "test-native-queue"), now: at,
    writeRouter: { sendTurn: async ({ requestId }) => { sent.push(requestId); return { ok: true }; } },
    beforeDispatch: (item) => {
      const detail = sup.directiveDeliveryHold({ thread: { key: "coding:" + item.chatId }, queuedAt: item.createdAt });
      return detail ? { detail } : null;
    }
  });
  queue.enqueue("first", { requestId: "old", text: "Do older work", senderDevice: "fleet" });
  advance();
  sup.recordOwnerDirectiveTurn({ text: "Do not act on this thread.", threadKey: a, source: "chat:cancel-queued" }, owner);
  advance();
  sup.recordOwnerDirectiveTurn({ text: "Reopen this thread.", threadKey: a, source: "chat:reopen-queued" }, owner);
  advance();
  queue.enqueue("first", { requestId: "new", text: "Do freshly requested work", senderDevice: "fleet" });
  await queue.drain("first");
  assert.equal(queue.list("first").find(item => item.requestId === "old").status, "cancelled");
  assert.deepEqual(sent, ["new"]);
});

test("an exact card hold survives a rebuilt ask but does not suppress other asks on the same thread", t => {
  const { create, advance } = make(t);
  const sup = create();
  const input = { kind: "agent-ask", threadKey: a, body: "Approve the edit?", title: "Choose", options: ["Approve", "Dismiss"] };
  const q = sup.store.upsertQuestion({ ...input, dedupeKey: "original-card" });
  sup.recordOwnerDirectiveTurn({ text: "Do not remind me about this card.", focusedCardId: q.id, source: "chat:card" }, ownerPrincipal("owner"));
  const rebuilt = { ...input, id: "rebuilt-card", threadKey: alias };
  assert.equal(sup.questionDirective(rebuilt)?.kind, "quiet");
  assert.equal(sup.questionDirective({ ...rebuilt, body: "Choose the color?" }), null);
  advance();
  sup.recordOwnerDirectiveTurn({ text: "Reopen this card.", focusedCardId: q.id, source: "chat:reopen-card" }, ownerPrincipal("owner"));
  assert.equal(sup.questionDirective(rebuilt), null);
});

test("a pure authenticated Supervisor control is recorded and acknowledged without running a model or tool", async t => {
  const { create, sent } = make(t);
  const sup = create();
  const { AgentHost } = await import("../src/agent-host.js");
  const host = new AgentHost({
    runtime: { fleetSupervisor: sup },
    modelProvider: { generate: () => { assert.fail("an owner control does not require generation"); } }
  });
  const result = await host.handleMessage({ text: "Do not act on this thread.",
    sessionId: "devices:supervisor:main", metadata: { thread: "supervisor", focusedThreadKey: a } },
  { principal: ownerPrincipal("owner") });
  assert.match(result.reply, /stay on hold until you reopen/);
  const history = host.store.getSession("devices:supervisor:main").messages;
  assert.equal(history[0].metadata.ownerDirectiveControl, true);
  assert.equal(history[1].metadata.model, "owner-directive");
  assert.equal(sup.ownerDirective({ threadKey: a }, "act")?.kind, "hold");
  assert.equal(sent.length, 0);
});

test("the embedded daemon can load directive scopes without ICU and keep multilingual projects distinct", () => {
  // Node Mobile fails at parse time on Unicode property literals, before
  // a catch block or feature check could run.
  const source = fs.readFileSync(new URL("../src/fleet/owner-directives.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /(?<!\\)\\[pP]\{/);
  const projects = ["Café 2", "Cafe 2", "東京", "東京３", "𐐨 Tools", "κόσμος", "İzmir"];
  for (const [name, key] of [["Café 2", "café2"], ["東京３", "東京３"], ["𐐀 Tools", "𐐨tools"], ["ΚΌΣΜΟΣ", "κόσμος"], ["İzmir", "izmir"]]) {
    const { directives } = parseOwnerDirectives("Do not act on project " + name, { projects });
    assert.deepEqual(directives, [{ kind: "hold", scope: { type: "project", key } }]);
  }
  for (const name of ["Café/2", "東京★", "東京🔔", "Cafe+2"]) {
    assert.deepEqual(parseOwnerDirectives("Reopen project " + name, { projects }).directives, []);
  }
});
