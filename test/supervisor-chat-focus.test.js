// The iPhone's Supervisor chat is one durable conversation on the hub
// ("devices:supervisor:main"). A message sent while a Needs You card or a
// coding thread is selected carries that item's id, and the hub resolves it
// against the live fleet state into the turn's context. A follow-up such as
// "what does that unblock?" then reaches the model with the earlier turns
// and the same item. Switching cards switches the context: a reply must
// never be about a card the owner has moved off. Synthetic fixture data; the
// model is a recorder and no card is ever acted on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry } from "../src/node-registry.js";
import { submissionDigest } from "../src/conversation-queue.js";

const SESSION = "devices:supervisor:main";
const phone = { id: "mobile:focus-phone", token: "f".repeat(43) };
const THREAD_A = "paseo:srv_fixture.aaaaaaaa-0000-4000-8000-000000000001";
const THREAD_B = "paseo:srv_fixture.bbbbbbbb-0000-4000-8000-000000000002";
const THREAD_LONE = "paseo:srv_fixture.cccccccc-0000-4000-8000-000000000003";

function fixtureState() {
  return {
    enabled: true,
    mode: "suggest",
    lastTickAt: "2026-11-28T20:00:00.000Z",
    questions: [
      { id: "fq_fixture_a", title: "Fixture A: rename the staging bucket to qa-assets?", body: "Unblocks the QA asset upload.", kind: "decision", options: ["Rename", "Keep"], threadKey: THREAD_A },
      { id: "fq_fixture_b", title: "Fixture B: pin the docs build to Node 22?", body: "Unblocks the docs deploy.", kind: "decision", options: ["Pin", "Hold"], threadKey: THREAD_B }
    ],
    cards: [
      { id: "fq_fixture_a", questionId: "fq_fixture_a", kind: "decision", headline: "Fixture A: rename the staging bucket", threadKey: THREAD_A, primaryAction: { op: "answer", label: "Rename", value: "Rename" } },
      { id: "card_fixture_b", questionId: "fq_fixture_b", kind: "decision", headline: "Fixture B: pin docs build to Node 22", threadKey: THREAD_B, primaryAction: { op: "answer", label: "Pin", value: "Pin" } }
    ],
    snapshot: {
      threads: [
        { key: THREAD_A, kind: "paseo", title: "Fixture A coding thread", state: "waiting", reason: "waiting on owner" },
        { key: THREAD_B, kind: "paseo", title: "Fixture B coding thread", state: "waiting", reason: "waiting on owner" },
        { key: THREAD_LONE, kind: "paseo", title: "Fixture lone coding thread", repo: "fixture/repo", branch: "fixture-branch", state: "running", health: "green", reason: "turn in progress", lastAgentText: "Running the fixture test suite." }
      ]
    }
  };
}

async function hub(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-focus-"));
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  nodeRegistry.enroll(phone.id, phone.token, { platform: "mobile", name: "iPhone" });
  const runtime = createDurableRuntime({ dataDir });
  let acted = 0;
  runtime.fleetSupervisor = {
    getState: () => fixtureState(),
    actCard: async () => { acted += 1; throw new Error("fixture cards are read-only"); }
  };
  const calls = [];
  runtime.agentHost.modelProvider = {
    name: "focus-test", model: "test", isConfigured: () => true,
    async generate(request) {
      calls.push({
        input: request.input,
        turnContext: String(request.turnContext ?? ""),
        history: (request.messages ?? []).filter((m) => ["user", "assistant"].includes(m.role)).map((m) => m.content)
      });
      return { id: `r${calls.length}`, text: `Reply ${calls.length}`, provider: "test", model: "test", toolCalls: [] };
    }
  };
  const app = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, authToken: "owner", dataDir, nodeRegistry, tickerMs: 60_000 });
  const { url: base } = await app.listen();
  t.after(async () => { await app.close().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const headers = { authorization: `Bearer ${phone.token}`, "x-openagi-node-id": phone.id, "content-type": "application/json" };
  return {
    runtime, calls, acted: () => acted,
    send: async (body) => {
      const response = await fetch(`${base}/message`, { method: "POST", headers: { ...headers, accept: "application/json" }, body: JSON.stringify({ thread: "supervisor", ...body }) });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    history: async () => (await (await fetch(`${base}/conversations/supervisor/messages`, { headers })).json()),
    stored: () => runtime.agentHost.store.getSession(SESSION).messages.filter((m) => m.role === "user")
  };
}

test("a follow-up about 'that' reaches the model with the earlier turns and the same selected decision", async (t) => {
  const h = await hub(t);
  const first = await h.send({ text: "What is this decision about?", focusedCardId: "fq_fixture_a", requestId: "ios-focus-0001" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.sessionId ?? first.body.session?.id ?? SESSION, SESSION);
  const followUp = await h.send({ text: "What does that unblock?", focusedCardId: "fq_fixture_a", requestId: "ios-focus-0002" });
  assert.equal(followUp.status, 200);

  assert.equal(h.calls.length, 2);
  assert.match(h.calls[0].turnContext, /Fixture A: rename the staging bucket/);
  assert.match(h.calls[1].turnContext, /Fixture A: rename the staging bucket/, "the follow-up keeps the selected decision");
  assert.match(h.calls[1].turnContext, /‘that’/, "the context tells the model what 'that' refers to");
  assert.match(h.calls[1].turnContext, /Unblocks the QA asset upload/, "the decision's own text comes with it");
  assert.doesNotMatch(h.calls[1].turnContext, /Fixture B/);
  assert.deepEqual(h.calls[1].history.slice(-3), ["What is this decision about?", "Reply 1", "What does that unblock?"], "the follow-up carries the earlier turns of the same conversation");

  // One durable conversation: both turns and replies, in order, and the
  // stored user turns keep which card they were about.
  const history = await h.history();
  assert.deepEqual(history.messages.map((m) => m.text ?? m.content), ["What is this decision about?", "Reply 1", "What does that unblock?", "Reply 2"]);
  assert.deepEqual(h.stored().map((m) => m.metadata?.focusedCardId), ["fq_fixture_a", "fq_fixture_a"]);
  assert.equal(h.acted(), 0, "asking about a card never acts on it");
});

test("switching to another decision switches the context; the earlier card is not the target", async (t) => {
  const h = await hub(t);
  await h.send({ text: "Tell me about this one", focusedCardId: "fq_fixture_a", requestId: "ios-switch-0001" });
  await h.send({ text: "And this one?", focusedCardId: "card_fixture_b", requestId: "ios-switch-0002" });
  assert.match(h.calls[1].turnContext, /Fixture B: pin the docs build to Node 22/);
  assert.match(h.calls[1].turnContext, /Unblocks the docs deploy/, "a card whose id differs from its question still brings the question");
  assert.doesNotMatch(h.calls[1].turnContext, /"questionId":"fq_fixture_a"/, "the previous card is not the selected item any more");
  assert.deepEqual(h.stored().map((m) => m.metadata?.focusedCardId), ["fq_fixture_a", "card_fixture_b"]);

  // No selection: the overview, never a remembered card.
  await h.send({ text: "Anything else waiting?", requestId: "ios-switch-0003" });
  assert.match(h.calls[2].turnContext, /Coding-agent supervisor/);
  assert.equal(h.stored().at(-1).metadata?.focusedCardId, undefined);
});

test("asking from a coding thread carries the thread: its card when it has one, the thread itself when not", async (t) => {
  const h = await hub(t);
  const lone = await h.send({ text: "How is this going?", focusedThreadKey: THREAD_LONE, requestId: "ios-thread-0001" });
  assert.equal(lone.status, 200, JSON.stringify(lone.body));
  assert.match(h.calls[0].turnContext, /Fixture lone coding thread/);
  assert.match(h.calls[0].turnContext, /Running the fixture test suite\./);
  assert.match(h.calls[0].turnContext, new RegExp(THREAD_LONE.replace(/[.]/g, "\\.")));
  assert.equal(h.stored()[0].metadata?.focusedThreadKey, THREAD_LONE);

  await h.send({ text: "What is it waiting on?", focusedThreadKey: THREAD_B, requestId: "ios-thread-0002" });
  assert.match(h.calls[1].turnContext, /Fixture B: pin the docs build to Node 22/, "a thread with a decision card gets that card's context");

  // A key no longer in the scan falls back to the overview.
  await h.send({ text: "And the old one?", focusedThreadKey: "paseo:srv_fixture.gone", requestId: "ios-thread-0003" });
  assert.match(h.calls[2].turnContext, /Coding-agent supervisor/);
});

test("a malformed thread key is refused before any turn runs", async (t) => {
  const h = await hub(t);
  for (const focusedThreadKey of ["not a key", "shell:rm -rf", 42, "paseo:" + "x".repeat(200)]) {
    const res = await h.send({ text: "hi", focusedThreadKey, requestId: "ios-badkey-0001" });
    assert.equal(res.status, 400, `refuses ${JSON.stringify(focusedThreadKey)}`);
  }
  assert.equal(h.calls.length, 0);
});

test("the queue digest is unchanged for messages without a thread, and distinguishes threads", () => {
  const base = { text: "hello", attachments: [], focusedCardId: "card_x" };
  assert.equal(submissionDigest(base), submissionDigest({ ...base, focusedThreadKey: null }));
  assert.notEqual(submissionDigest({ ...base, focusedThreadKey: THREAD_A }), submissionDigest({ ...base, focusedThreadKey: THREAD_B }));
  assert.notEqual(submissionDigest({ ...base, focusedThreadKey: THREAD_A }), submissionDigest(base));
});
