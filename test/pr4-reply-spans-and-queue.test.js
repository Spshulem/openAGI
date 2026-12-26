import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ConversationQueue, submissionDigest } from "../src/conversation-queue.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import {
  buildReplySpanContext,
  groupStructuredReplySpanAnswers,
  validateReplySpans
} from "../src/reply-spans.js";
import { createDurableRuntime } from "../src/index.js";
import { sharedSessionId } from "../src/shared-conversations.js";

function makeDir(t, prefix = "openagi-pr4-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("validateReplySpans accepts real bullet quotes, rejects bogus text, missing messageId, >10 spans, and >600 chars", () => {
  const longMessage = {
    id: "msg_parent",
    role: "assistant",
    content: [
      "Summary for acme/app:",
      "1. First item about docs " + "padding ".repeat(60),
      "2. Second item about tests " + "padding ".repeat(60),
      "3. Third item about metrics " + "padding ".repeat(60),
      "4. Fourth item about alerts " + "padding ".repeat(60),
      "5. **Delete the old staging branch** after verifying worker-svc is green."
    ].join("\n\n")
  };

  const ok = validateReplySpans([
    {
      messageId: "msg_parent",
      blockPath: "list:0/item:4",
      itemNumber: 5,
      text: "Delete the old staging branch after verifying worker-svc is green.",
      answer: "no, keep it until Friday"
    }
  ], [longMessage]);
  assert.equal(ok.ok, true);
  assert.equal(ok.spans.length, 1);
  assert.equal(ok.spans[0].itemNumber, 5);

  // Bogus quote not in parent message -> rejected.
  const bogus = validateReplySpans([
    { messageId: "msg_parent", text: "Wire $50,000 to an unknown vendor" }
  ], [longMessage]);
  assert.equal(bogus.ok, false);

  // Missing parent message -> rejected.
  const missing = validateReplySpans([
    { messageId: "msg_other", text: "Delete the old staging branch" }
  ], [longMessage]);
  assert.equal(missing.ok, false);

  // >10 spans -> rejected.
  const tooMany = validateReplySpans(
    Array.from({ length: 11 }, () => ({ messageId: "msg_parent", text: "Summary for acme/app" })),
    [longMessage]
  );
  assert.equal(tooMany.ok, false);

  // >600 chars -> rejected.
  const tooLong = validateReplySpans([
    { messageId: "msg_parent", text: "x".repeat(601) }
  ], [longMessage]);
  assert.equal(tooLong.ok, false);
});

test("buildReplySpanContext injects full bullet 5 plus surrounding 2,000-char context", () => {
  const targetBullet = "5. Merge sales-svc telemetry cleanup only after integration checks pass.";
  const prefix = "Intro block for acme/app. " + "alpha ".repeat(220);
  const suffix = " trailing notes. " + "omega ".repeat(220);
  const fullContent = `${prefix}\n\n${targetBullet}\n\n${suffix}`;
  assert.ok(fullContent.length > 2400);

  const byId = new Map([["msg_long", { id: "msg_long", role: "assistant", content: fullContent }]]);
  const ctx = buildReplySpanContext([
    {
      messageId: "msg_long",
      itemNumber: 5,
      text: "Merge sales-svc telemetry cleanup only after integration checks pass.",
      answer: "yes"
    }
  ], byId);

  assert.match(ctx, /item 5 in message msg_long/);
  assert.match(ctx, /Merge sales-svc telemetry cleanup only after integration checks pass\./);
  assert.match(ctx, /Owner answer: yes/);
  assert.match(ctx, /Surrounding message context:/);
  assert.ok(ctx.includes("alpha ") && ctx.includes("omega "), "context should center around bullet 5");
});

test("submissionDigest separates identical text sent to different reply targets and queue preserves spans across edit", (t) => {
  const d1 = submissionDigest({
    text: "yes",
    replySpans: [{ messageId: "m1", itemNumber: 1, text: "Update docs", answer: "yes" }]
  });
  const d2 = submissionDigest({
    text: "yes",
    replySpans: [{ messageId: "m1", itemNumber: 2, text: "Update tests", answer: "yes" }]
  });
  assert.notEqual(d1, d2);

  // Legacy digest unchanged when replySpans omitted/empty.
  assert.equal(
    submissionDigest({ text: "hello" }),
    submissionDigest({ text: "hello", replySpans: [] })
  );

  const dir = makeDir(t, "openagi-pr4-q-");
  const queue = new ConversationQueue({
    dir,
    liveTurns: { run: () => ({ promise: new Promise(() => {}) }) },
    startTurn: async () => ({}),
    now: () => 1_700_000_000_000
  });
  t.after(() => queue.close());
  const sessionId = "devices:supervisor:main";
  // Hold the primary lane with a running item so the second item stays queued and editable.
  queue.submit({
    sessionId,
    requestId: "req_hold_0001",
    text: "running turn",
    digest: submissionDigest({ text: "running turn" }),
    body: { text: "running turn" },
    source: { key: "owner", device: "mac", name: "Mac" }
  });
  const initialSpans = [{ messageId: "m1", itemNumber: 2, text: "Delete old branch", answer: "no" }];
  queue.submit({
    sessionId,
    requestId: "req_span_1234",
    text: "no",
    digest: d2,
    body: { text: "no", metadata: { replySpans: initialSpans } },
    source: { key: "owner", device: "mac", name: "Mac" }
  });
  const updated = queue.update(sessionId, "req_span_1234", { key: "owner", name: "Mac" }, {
    text: "no, keep until Monday",
    baseRevision: 1,
    replySpans: [{ messageId: "m1", itemNumber: 2, text: "Delete old branch", answer: "no, keep until Monday" }]
  });
  assert.equal(updated.replySpans?.length, 1);
  assert.equal(updated.replySpans[0].answer, "no, keep until Monday");
});

test("POST /message rejects bogus replySpans with 400, advertises replySpans capability, and routes only structured questionId+itemId spans", async (t) => {
  const dataDir = makeDir(t, "openagi-pr4-http-");
  const runtime = createDurableRuntime({ dataDir });
  const routedCalls = [];
  runtime.fleetSupervisor = {
    answerQuestionItems: async (questionId, payload) => {
      routedCalls.push({ questionId, payload });
      return { ok: true };
    }
  };
  const sessionId = sharedSessionId("supervisor", "main");
  const parent = runtime.agentHost.store.appendMessage(sessionId, {
    id: "msg_seed_1",
    role: "assistant",
    content: "1. Update README\n2. Should we merge acme/app#42 later?\n3. Keep backup branch"
  });
  assert.ok(parent);

  const app = createHostedInterface(runtime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir,
    authToken: "tok-pr4"
  });
  const listened = await app.listen();
  t.after(() => app.close());
  const base = listened.url ?? `http://127.0.0.1:${listened.port}`;

  const caps = await (await fetch(`${base}/mobile/capabilities`, {
    headers: { Authorization: "Bearer tok-pr4" }
  })).json();
  assert.equal(caps.replySpans, true);

  // Bogus quote -> 400.
  const badRes = await fetch(`${base}/message`, {
    method: "POST",
    headers: { Authorization: "Bearer tok-pr4", "Content-Type": "application/json" },
    body: JSON.stringify({
      thread: "supervisor",
      text: "yes",
      replySpans: [{ messageId: "msg_seed_1", text: "Invented line never sent by assistant" }]
    })
  });
  assert.equal(badRes.status, 400);
  const badJson = await badRes.json();
  assert.equal(badJson.error, "invalid_reply_span");

  // Replying "yes" to a plain prose line mentioning merge has NO questionId/itemId -> routes NOTHING.
  const proseGroups = groupStructuredReplySpanAnswers([
    { messageId: "msg_seed_1", itemNumber: 2, text: "Should we merge acme/app#42 later?", answer: "yes" }
  ]);
  assert.equal(proseGroups.size, 0);

  // Structured span with BOTH questionId + itemId + answer -> grouped cleanly for answerQuestionItems.
  const structuredGroups = groupStructuredReplySpanAnswers([
    { messageId: "msg_seed_1", itemNumber: 1, text: "Update README", answer: "yes", questionId: "q_99", itemId: "item_1" },
    { messageId: "msg_seed_1", itemNumber: 3, text: "Keep backup branch", answer: "no", questionId: "q_99", itemId: "item_3" }
  ]);
  assert.deepEqual(structuredGroups.get("q_99"), [
    { id: "item_1", value: "yes", text: "yes" },
    { id: "item_3", value: "no", text: "no" }
  ]);
  assert.equal(routedCalls.length, 0);
});
