// Who worded a check-in travels with the message: from the node that posts
// it, through the hub's append route, into the stored conversation, where
// the next owner turn reads it. And the hub tells a node whether a check-in
// it did not append is already in the owner's chat or was voted down, since
// only the first means the owner has seen those decisions.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { createHubProactiveGuard, isDecisionCheckinMessage } from "../src/fleet/proactive-gate.js";
import { CHECKIN_MARKS_KEPT, appendSharedThreadMessages } from "../src/shared-conversations.js";

const SUPERVISOR_CHAT = "devices:supervisor:main";
const checkin = (id, composedBy, key = "ready:acme/app#12") => ({
  id, role: "assistant", text: `**Supervisor check-in: one decision needs you.**\n\n**New: Release train**\n${id}`, at: "2026-12-16T18:00:00.000Z", proactive: true,
  proactiveMeta: { kind: "proactive_supervisor_delta", decisionKeys: [key], decisionTokens: [`${key}:h1`], decisionKinds: ["ready"], ...(composedBy ? { composedBy } : {}) }
});

test("composedBy survives the stored conversation for 'agent' and 'template'; any other value is dropped", () => {
  const store = new InMemoryAgentStore();
  appendSharedThreadMessages(store, "supervisor", { conversationId: "main", messages: [
    checkin("m_agent", "agent"), checkin("m_template", "template"), checkin("m_owner", "owner"), checkin("m_none", null)
  ] });
  const byId = new Map(store.getSession(SUPERVISOR_CHAT).messages.map((m) => [m.id, m]));
  assert.equal(byId.get("m_agent").metadata.proactiveMeta.composedBy, "agent");
  assert.equal(byId.get("m_template").metadata.proactiveMeta.composedBy, "template");
  assert.equal("composedBy" in byId.get("m_owner").metadata.proactiveMeta, false, "a forged value is not stored");
  assert.equal("composedBy" in byId.get("m_none").metadata.proactiveMeta, false);
  for (const message of byId.values()) assert.equal(isDecisionCheckinMessage(message), true);
  assert.equal(isDecisionCheckinMessage({ role: "assistant", content: "The agent finished. Open the PR?", metadata: { proactive: true, proactiveMeta: { kind: "follow_through_verification" } } }), false);
});

test("the hub guard says when a duplicate is of a check-in that reached the chat, and not when it was voted down", async () => {
  let nowMs = Date.parse("2026-12-16T18:00:00.000Z");
  let send = true;
  const guard = createHubProactiveGuard({
    getPreferences: () => ({ cadence: "balanced", checkinCooldownMinutes: 0 }),
    getRecentMessages: () => [],
    judgeProactiveUpdate: async () => ({ send, reason: send ? "new" : "the owner said to stop" }),
    now: () => nowMs,
    timeZone: "UTC"
  });
  const ask = (n) => ({ text: `**Supervisor check-in: one decision needs you.**\nPR #${n}`, kind: "proactive_supervisor_delta", decisionKeys: [`ready:repo#${n}`], decisionTokens: [`ready:repo#${n}:h1`], decisionKinds: ["ready"] });
  assert.equal((await guard.evaluate(ask(1))).send, true);
  nowMs += 60_000;
  const again = await guard.evaluate(ask(1));
  assert.equal(again.send, false);
  assert.equal(again.alreadyPosted, true, "the owner has this one");

  send = false;
  nowMs += 60_000;
  const voted = await guard.evaluate(ask(2));
  assert.equal(voted.send, false);
  assert.notEqual(voted.alreadyPosted, true);
  nowMs += 60_000;
  const repeat = await guard.evaluate(ask(2));
  assert.equal(repeat.send, false);
  assert.notEqual(repeat.alreadyPosted, true, "a repeat of a check-in nobody was shown is not 'already posted'");
});

test("POST /conversations/supervisor/append keeps the marker and reports alreadyPosted for a second node's copy", { timeout: 30_000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkin-marker-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const runtime = createDurableRuntime({ dataDir });
  const store = new InMemoryAgentStore();
  runtime.agentHost = {
    store,
    modelProvider: { name: "openai", isConfigured: () => true, async generate() { return { text: JSON.stringify({ send: true, reason: "a new decision" }) }; } },
    handleMessage: async () => ({ reply: "ok", session: { id: SUPERVISOR_CHAT } })
  };
  const app = createHostedInterface(runtime, { dataDir, port: 0, authToken: "", proactiveTimeZone: "UTC", proactiveNow: () => Date.parse("2026-12-16T18:00:00.000Z") });
  t.after(async () => { await app.close(); await runtime.observations?.close?.(); });
  const { url } = await app.listen();
  const post = (message) => fetch(`${url}/conversations/supervisor/append`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: "main", messages: [message] })
  }).then((r) => r.json());

  // A node asks first whether this hub keeps the mark; asking stores nothing.
  // The same request without the question is what a hub from before the mark
  // sees, and refuses: that refusal is the node's "no".
  const ask = (body) => fetch(`${url}/conversations/supervisor/append`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const asked = await ask({ conversationId: "main", messages: [], probe: true });
  assert.equal(asked.status, 200);
  assert.deepEqual((await asked.json()).keeps, [...CHECKIN_MARKS_KEPT]);
  assert.deepEqual(CHECKIN_MARKS_KEPT, ["composedBy"]);
  assert.equal(store.getSession(SUPERVISOR_CHAT)?.messages?.length ?? 0, 0);
  assert.equal((await ask({ conversationId: "main", messages: [] })).status, 400);

  const first = await post(checkin("msg_sup_delta_one", "agent"));
  assert.equal(first.appended.length, 1);
  const stored = store.getSession(SUPERVISOR_CHAT).messages.find((m) => m.id === "msg_sup_delta_one");
  assert.equal(stored.metadata.proactiveMeta.composedBy, "agent", "the hub's copy says a model worded it");
  assert.equal(stored.metadata.proactiveMeta.kind, "proactive_supervisor_delta");

  // While the owner has not replied, more check-ins wait rather than pile up
  // (the existing cap); that is a deferral, not "already posted".
  const waiting = await post({ ...checkin("msg_sup_delta_two", "agent"), text: "**Supervisor check-in: one decision needs you.**\n\n**New: Release train**\nother words" });
  assert.equal(waiting.deferred, true);
  assert.notEqual(waiting.alreadyPosted, true);
  store.appendMessage(SUPERVISOR_CHAT, { role: "user", content: "Looking at it now.", createdAt: "2026-12-16T18:00:30.000Z" });

  // Another node worded the same decision differently, under another id.
  const second = await post({ ...checkin("msg_sup_delta_two", "agent"), text: "**Supervisor check-in: one decision needs you.**\n\n**New: Release train**\nother words" });
  assert.equal(second.suppressed, true);
  assert.equal(second.alreadyPosted, true);
  assert.equal(second.proactiveGuarded, true);
  assert.equal(store.getSession(SUPERVISOR_CHAT).messages.filter((m) => isDecisionCheckinMessage(m)).length, 1, "one copy in the owner's chat");
});
