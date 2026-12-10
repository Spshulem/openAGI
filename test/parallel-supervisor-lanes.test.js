import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationQueue, submissionDigest } from "../src/conversation-queue.js";
import { LiveTurns } from "../src/message-turns.js";
import { canConsiderParallelTurn, classifyParallelTurnWithDecisions } from "../src/fleet/decisions-gate.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("canConsiderParallelTurn blocks short replies, back-references, and same focused card/thread", () => {
  const running = [{ text: "Please go through all 48 things that need me.", focusedCardId: "fq_1", focusedThreadKey: "paseo:host.t1" }];
  assert.equal(canConsiderParallelTurn({ text: "yes" }, running).eligible, false);
  assert.equal(canConsiderParallelTurn({ text: "yes 12" }, running).eligible, false);
  assert.equal(canConsiderParallelTurn({ text: "Actually skip the BuildBetter ones in that list" }, running).eligible, false);
  assert.equal(canConsiderParallelTurn({ text: "Please look into this card", focusedCardId: "fq_1" }, running).eligible, false);
  assert.equal(canConsiderParallelTurn({ text: "Send update to this thread", focusedThreadKey: "paseo:host.t1" }, running).eligible, false);

  assert.equal(
    canConsiderParallelTurn({ text: "For the OpenAGI website, can we put a real screenshot of the Mac app on the home page?" }, running).eligible,
    true
  );
  assert.equal(
    canConsiderParallelTurn({ text: "Check screenshots", attachmentCount: 4 }, running).eligible,
    true
  );
});

test("classifyParallelTurnWithDecisions launches independent topics and serializes related topics", async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    calls.push(parsed);
    const input = JSON.parse(parsed.input);
    const isWebsite = input.queued_owner_message.text.includes("OpenAGI website");
    return new Response(JSON.stringify({
      model: "gpt-6-luna",
      answers: [
        { name: "independent_topic", probability: isWebsite ? 0.96 : 0.18 },
        { name: "depends_on_running", probability: isWebsite ? 0.04 : 0.88 }
      ],
      usage: { input_tokens: 180 }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const running = [{ text: "Please go through all 48 things that need me and tell me which actually need me." }];

  const independent = await classifyParallelTurnWithDecisions({
    candidate: { text: "For the OpenAGI website, add a screenshot of the actual Mac app on the homepage." },
    running,
    apiKey: "sk-test-12345678901234567890",
    fetchImpl
  });
  assert.equal(independent.ok, true);
  assert.equal(independent.parallel, true);

  const related = await classifyParallelTurnWithDecisions({
    candidate: { text: "When you review those 48 things that need me, group the BuildBetter PRs at the top." },
    running,
    apiKey: "sk-test-12345678901234567890",
    fetchImpl
  });
  assert.equal(related.ok, true);
  assert.equal(related.parallel, false);
  assert.equal(calls.length, 2);
});

test("ConversationQueue runs independent supervisor messages in parallel while serializing dependent ones", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-parallel-queue-"));
  const liveTurns = new LiveTurns();
  const gates = new Map();
  const started = [];

  const queue = new ConversationQueue({
    dir,
    liveTurns,
    maxParallel: 3,
    isParallelSession: (sid) => sid.includes(":supervisor:"),
    classifyParallel: async ({ candidate }) => {
      if (candidate.text.includes("OpenAGI website") || candidate.text.includes("PageIndex")) {
        return { parallel: true, reason: "Running in parallel (independent topic)" };
      }
      return { parallel: false, reason: "Waiting on active turn (related topic)" };
    },
    startTurn: async (item, hooks) => {
      started.push({ requestId: item.requestId, parallel: hooks.parallel === true });
      hooks.onProgress?.({ stage: "model" });
      const gate = deferred();
      gates.set(item.requestId, gate);
      await gate.promise;
      return { reply: `done:${item.requestId}` };
    }
  });

  try {
    const sid = "devices:supervisor:main";
    const submit = (requestId, text) => queue.submit({
      sessionId: sid,
      requestId,
      thread: "supervisor",
      conversationId: "main",
      text,
      body: { text, sessionId: sid },
      digest: submissionDigest({ text }),
      source: { device: "owner", key: "owner", name: "Mac" }
    });

    submit("req-primary-1", "Please go through all 48 things that need me.");
    submit("req-parallel-2", "For the OpenAGI website, replace the hero screenshot with the real app.");
    submit("req-related-3", "Also rank the top 3 items from those 48 things.");
    submit("req-manual-4", "Double check the Rob referral campaign draft.");

    // Wait for async classifier ticks.
    await new Promise((r) => setTimeout(r, 30));

    // Primary + independent website turn should both be running simultaneously;
    // related turn & manual turn stay queued.
    const snap1 = queue.snapshot(sid);
    const runningIds = snap1.items.filter((i) => i.state === "running").map((i) => i.requestId);
    assert.deepEqual(runningIds, ["req-primary-1", "req-parallel-2"]);
    assert.equal(snap1.items.find((i) => i.requestId === "req-parallel-2")?.lane, "parallel");
    assert.equal(snap1.items.find((i) => i.requestId === "req-related-3")?.state, "queued");
    assert.match(snap1.items.find((i) => i.requestId === "req-related-3")?.waitReason ?? "", /related topic/);
    assert.equal(started.find((s) => s.requestId === "req-primary-1")?.parallel, false);
    assert.equal(started.find((s) => s.requestId === "req-parallel-2")?.parallel, true);

    // Owner manually clicks "Run in parallel" on req-manual-4 without interrupting primary.
    const launched = queue.runInParallel(sid, "req-manual-4", { key: "owner", name: "Mac" });
    assert.equal(launched.state, "running");
    assert.equal(launched.lane, "parallel");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(started.find((s) => s.requestId === "req-manual-4")?.parallel, true);

    // Finish parallel turns first while primary is still running.
    gates.get("req-parallel-2").resolve();
    gates.get("req-manual-4").resolve();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(
      queue.snapshot(sid).items.filter((i) => i.state === "running").map((i) => i.requestId),
      ["req-primary-1"]
    );

    // Finish primary turn -> related turn starts next.
    gates.get("req-primary-1").resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      queue.snapshot(sid).items.filter((i) => i.state === "running").map((i) => i.requestId),
      ["req-related-3"]
    );
    gates.get("req-related-3").resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(queue.snapshot(sid).items.length, 0);
  } finally {
    queue.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP run-parallel route + AgentHost atomic merge-back keep paired history clean without interleaving", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-parallel-http-"));
  const primaryGate = deferred();
  const parallelGate = deferred();
  let modelCalls = 0;

  const modelProvider = {
    isConfigured: () => true,
    activeDescriptor: () => ({ provider: "synthetic", model: "synthetic-v1" }),
    generate: async ({ input }) => {
      modelCalls += 1;
      if (input.includes("48 things")) {
        await primaryGate.promise;
        return { id: "resp-1", provider: "synthetic", model: "synthetic-v1", text: "Primary audit complete.", toolCalls: [] };
      }
      await parallelGate.promise;
      return { id: "resp-2", provider: "synthetic", model: "synthetic-v1", text: "Website screenshot task dispatched.", toolCalls: [] };
    }
  };

  const runtime = createDurableRuntime({ dataDir });
  runtime.agentHost.modelProvider = modelProvider;
  const hosted = createHostedInterface(runtime, {
    dataDir,
    authToken: "test-secret-token",
    port: 0,
    host: "127.0.0.1",
    tickerMs: 60_000,
    classifyParallel: async () => ({ parallel: false, reason: "Waiting on active turn." })
  });

  const { url: base } = await hosted.listen();
  const headers = {
    Authorization: "Bearer test-secret-token",
    "Content-Type": "application/json"
  };

  try {
    // Enqueue primary turn (starts immediately).
    const r1 = await fetch(`${base}/conversations/supervisor/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "turn-primary-001", text: "Please audit all 48 things that need me." })
    });
    assert.equal(r1.status, 202);

    // Enqueue second turn (stays queued because classifier returned false).
    const r2 = await fetch(`${base}/conversations/supervisor/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "turn-parallel-002", text: "Update the OpenAGI website hero screenshot." })
    });
    assert.equal(r2.status, 202);
    const b2 = await r2.json();
    assert.equal(b2.queue.items.find((i) => i.requestId === "turn-parallel-002")?.state, "queued");

    // Explicitly launch turn-parallel-002 in parallel via POST .../run-parallel.
    const rp = await fetch(`${base}/conversations/supervisor/queue/turn-parallel-002/run-parallel`, {
      method: "POST",
      headers
    });
    assert.equal(rp.status, 200);
    const bp = await rp.json();
    assert.equal(bp.status, "running");
    assert.equal(bp.lane, "parallel");

    // Wait until both turns are inside modelProvider.generate simultaneously.
    for (let i = 0; i < 120 && modelCalls < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(modelCalls, 2, "both primary and parallel turns should execute concurrently");

    // Complete parallel turn FIRST while primary is still running!
    parallelGate.resolve();
    let messagesAfterParallel = [];
    for (let i = 0; i < 120; i += 1) {
      const histRes = await fetch(`${base}/conversations/supervisor/messages`, { headers });
      const hist = await histRes.json();
      messagesAfterParallel = hist.messages;
      if (messagesAfterParallel.some((m) => m.requestId === "turn-parallel-002" && m.role === "assistant")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Parallel user + assistant pair must be adjacent and tagged with parallelLane + replyToText!
    const pUserIdx = messagesAfterParallel.findIndex((m) => m.requestId === "turn-parallel-002" && m.role === "user");
    const pAsstIdx = messagesAfterParallel.findIndex((m) => m.requestId === "turn-parallel-002" && m.role === "assistant");
    assert.ok(pUserIdx >= 0 && pAsstIdx === pUserIdx + 1, "parallel (user, assistant) pair must be atomically adjacent");
    assert.equal(messagesAfterParallel[pAsstIdx].parallelLane, true);
    assert.match(messagesAfterParallel[pAsstIdx].replyToText, /OpenAGI website hero screenshot/);

    // Complete primary turn and verify it lands cleanly too.
    primaryGate.resolve();
    let finalMessages = [];
    for (let i = 0; i < 120; i += 1) {
      const histRes = await fetch(`${base}/conversations/supervisor/messages`, { headers });
      const hist = await histRes.json();
      finalMessages = hist.messages;
      if (finalMessages.some((m) => m.requestId === "turn-primary-001" && m.role === "assistant")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(finalMessages.some((m) => m.requestId === "turn-primary-001" && m.text === "Primary audit complete."));
  } finally {
    primaryGate.resolve();
    parallelGate.resolve();
    await hosted.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
