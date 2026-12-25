import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetSupervisor } from "../src/fleet/supervisor.js";

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-single-answer-items-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const delivered = [];
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    config: { mode: "propose", quietHours: { enabled: false } },
    deps: {
      executor: {
        deliver: async (req) => {
          delivered.push(req);
          return { status: "sent", route: "paseo-send", detail: "Sent to Paseo." };
        }
      }
    }
  });
  const threadKey = "paseo:srv_test.agent_1";
  supervisor.lastThreads.set(threadKey, {
    key: threadKey,
    kind: "paseo",
    id: "agent_1",
    title: "Customer-Led Manifesto strategy",
    state: "needs-human",
    live: true,
    agentStatus: "idle"
  });
  return { supervisor, threadKey, delivered };
}

function openSingleAgentCard(supervisor, threadKey, suffix = "1") {
  return supervisor.store.upsertQuestion({
    kind: "agent-card",
    dedupeKey: `agent-card:${threadKey}:${suffix}`,
    threadKey,
    title: "Customer-Led Manifesto strategy: Please sign in to Goodreads",
    body: "Please sign in to the existing Goodreads account in Paseo, then let me know.",
    options: ["Signed in in Paseo", "I'll sign in later", "Dismiss"],
    meta: {
      app: "paseo",
      cardId: `permission-call_${suffix}`,
      itemId: `permission-call_${suffix}:0`,
      itemIds: [`permission-call_${suffix}:0`],
      count: "1",
      freeText: "1",
      multiSelect: "0",
      labels: ["Signed in in Paseo", "I'll sign in later"],
      paseoPermissionId: `permission-call_${suffix}`
    }
  });
}

test("actCard routes single-item answer_items option to answer on single-question agent-card", async (t) => {
  const { supervisor, threadKey, delivered } = makeFixture(t);
  const q = openSingleAgentCard(supervisor, threadKey, "opt");

  const res = await supervisor.actCard(q.id, {
    op: "answer_items",
    items: [{ itemId: "permission-call_opt:0", answer: "Signed in in Paseo" }]
  });
  assert.equal(res.ok, true, `expected ok=true, got ${JSON.stringify(res)}`);
  assert.equal(res.kind, "answer");
  assert.equal(supervisor.store.question(q.id).status, "answered");
  assert.equal(delivered.length, 1);
});

test("actCard routes single-item free-text answer_items to reply on single-question agent-card", async (t) => {
  const { supervisor, threadKey, delivered } = makeFixture(t);
  const q = openSingleAgentCard(supervisor, threadKey, "free");

  const res = await supervisor.actCard(q.id, {
    op: "answer_items",
    items: [{ itemId: "permission-call_free:0", answer: "Signed in on Safari instead, please check" }]
  });
  assert.equal(res.ok, true, `expected ok=true, got ${JSON.stringify(res)}`);
  assert.equal(res.kind, "reply");
  assert.equal(supervisor.store.question(q.id).status, "answered");
  assert.equal(delivered.length, 1);
  assert.match(String(delivered[0]?.message ?? delivered[0]?.text ?? JSON.stringify(delivered[0])), /Signed in on Safari instead/);
});

test("actCard routes skip-only answer_items on single-question card to defer and still rejects review_items or multi-item payloads", async (t) => {
  const { supervisor, threadKey } = makeFixture(t);
  const q = openSingleAgentCard(supervisor, threadKey, "skip");

  const reviewRes = await supervisor.actCard(q.id, { op: "review_items" });
  assert.equal(reviewRes.ok, false);
  assert.equal(reviewRes.detail, "This card has a single question.");

  const multiRes = await supervisor.actCard(q.id, {
    op: "answer_items",
    items: [
      { itemId: "a", answer: "One" },
      { itemId: "b", answer: "Two" }
    ]
  });
  assert.equal(multiRes.ok, false);
  assert.equal(multiRes.detail, "This card has a single question.");

  const skipRes = await supervisor.actCard(q.id, {
    op: "answer_items",
    items: [],
    skip: ["permission-call_skip:0"]
  });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.status, "snoozed");
});
