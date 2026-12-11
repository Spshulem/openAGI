import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry } from "../src/node-registry.js";
import { FileBackedAgentStore, InMemoryAgentStore } from "../src/agent-store.js";
import { appendSharedThreadMessages, sharedThreadHistory } from "../src/shared-conversations.js";

const OWNER = "threading-owner-token";
const PHONE = { id: `mobile:${randomUUID()}`, token: "p".repeat(43), name: "iPhone" };

async function boot(t, { generate, budgetGuard, registerUpdateBudget = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-reply-threading-"));
  const requests = [];
  const modelProvider = {
    isConfigured: () => true,
    ...(budgetGuard ? { budgetGuard } : {}),
    async generate(request) {
      requests.push(request);
      const text = generate ? await generate(request) : `reply: ${request.input}`;
      return { text, provider: "test", model: "test-model", toolCalls: [] };
    }
  };
  const runtime = createDurableRuntime({
    dataDir,
    modelProvider,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  if (registerUpdateBudget) {
    runtime.tools.register({
      name: "update_budget",
      description: "Test budget update tool",
      inputSchema: { type: "object", properties: {} },
      sideEffects: false,
      async handler(args) {
        return {
          dailyUsdLimit: args.dailyUsdLimit ?? 10,
          effectiveLimitUsd: 10 + (args.addUsdToday ?? 0),
          spentUsd: 10,
          remainingUsd: args.addUsdToday ?? 0
        };
      }
    });
  }
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile", name: PHONE.name });
  const app = createHostedInterface(runtime, {
    dataDir,
    host: "127.0.0.1",
    port: 0,
    authToken: OWNER,
    tickerMs: 0,
    nodeControlEnabled: false,
    nodeRegistry
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const asPhone = (route, { method = "GET", body } = {}) => fetch(url + route, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${PHONE.token}`, "x-openagi-node-id": PHONE.id },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const asOwner = (route, { method = "GET", body } = {}) => fetch(url + route, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${OWNER}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { url, dataDir, runtime, requests, asPhone, asOwner, store: runtime.agentHost.store };
}

test("POST /message validates replyToMessageId and threadRootId on node routes", async (t) => {
  const ctx = await boot(t);
  for (const bad of ["../escape", "has space", "", 123, null, "a".repeat(201)]) {
    const res1 = await ctx.asPhone("/message", { method: "POST", body: { thread: "supervisor", text: "hi", replyToMessageId: bad } });
    assert.equal(res1.status, 400, `expected 400 for replyToMessageId=${JSON.stringify(bad)}`);
    const res2 = await ctx.asPhone("/message", { method: "POST", body: { thread: "supervisor", text: "hi", threadRootId: bad } });
    assert.equal(res2.status, 400, `expected 400 for threadRootId=${JSON.stringify(bad)}`);
  }
  assert.equal(ctx.requests.length, 0);
});

test("canonical supervisor reply threading resolves threadRootId, replyToText, hidden turn context, and toolContext", async (t) => {
  const ctx = await boot(t);

  // Turn 0: root message (non-reply)
  const rootRes = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "Start investigating\n   the login flake in auth-service" }
  });
  assert.equal(rootRes.status, 200, await rootRes.clone().text());

  const page0 = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  assert.equal(page0.messages.length, 2);
  const [user0, asst0] = page0.messages;
  assert.equal(user0.replyToMessageId, undefined);
  assert.equal(user0.threadRootId, undefined);
  assert.equal(user0.replyToText, undefined);
  assert.equal(asst0.replyToMessageId, undefined);
  assert.equal(asst0.threadRootId, undefined);
  assert.equal(asst0.replyToText, undefined);
  // Root turn still exposes originMessageId and threadRootId = persisted user message id in toolContext
  assert.equal(ctx.requests[0].context.originMessageId, user0.id);
  assert.equal(ctx.requests[0].context.threadRootId, user0.id);
  assert.equal(ctx.requests[0].turnContext.includes("[Owner is replying to earlier message"), false);

  // Turn 1: phone replies to assistant message asst0
  const reply1Res = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "Can you prioritize CI first?", replyToMessageId: asst0.id }
  });
  assert.equal(reply1Res.status, 200, await reply1Res.clone().text());

  const expectedSnippet1 = asst0.text.trim().replace(/\s+/g, " ").slice(0, 160);
  const page1 = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  assert.equal(page1.messages.length, 4);
  const [, , user1, asst1] = page1.messages;

  // Stored user bubble text is never mutated
  assert.equal(user1.text, "Can you prioritize CI first?");
  assert.equal(user1.replyToMessageId, asst0.id);
  assert.equal(user1.threadRootId, asst0.id);
  assert.equal(user1.replyToText, expectedSnippet1);

  // Assistant reply links to user1 and preserves threadRootId
  assert.equal(asst1.replyToMessageId, user1.id);
  assert.equal(asst1.threadRootId, asst0.id);
  assert.equal(asst1.replyToText, expectedSnippet1);

  // Hidden turn-context reference delivered to model without altering request.input
  assert.equal(ctx.requests[1].input, "Can you prioritize CI first?");
  assert.ok(
    ctx.requests[1].turnContext.includes(`[Owner is replying to earlier message ${asst0.id}: "${expectedSnippet1}"]`),
    `expected hidden reply reference in turnContext, got: ${ctx.requests[1].turnContext}`
  );
  // toolContext carries originMessageId and canonical threadRootId
  assert.equal(ctx.requests[1].context.originMessageId, user1.id);
  assert.equal(ctx.requests[1].context.threadRootId, asst0.id);

  // Turn 2: nested reply (via owner route) replying to asst1 without passing threadRootId
  const reply2Res = await ctx.asOwner("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "Also check macOS runner logs.", replyToMessageId: asst1.id }
  });
  assert.equal(reply2Res.status, 200, await reply2Res.clone().text());

  const expectedSnippet2 = asst1.text.trim().replace(/\s+/g, " ").slice(0, 160);
  const page2 = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  assert.equal(page2.messages.length, 6);
  const user2 = page2.messages[4];
  const asst2 = page2.messages[5];

  // Inherits canonical threadRootId = asst0.id from asst1.metadata.threadRootId
  assert.equal(user2.replyToMessageId, asst1.id);
  assert.equal(user2.threadRootId, asst0.id);
  assert.equal(user2.replyToText, expectedSnippet2);
  assert.equal(asst2.replyToMessageId, user2.id);
  assert.equal(asst2.threadRootId, asst0.id);
  assert.equal(asst2.replyToText, expectedSnippet2);
  assert.equal(ctx.requests[2].context.originMessageId, user2.id);
  assert.equal(ctx.requests[2].context.threadRootId, asst0.id);
  assert.ok(ctx.requests[2].turnContext.includes(`[Owner is replying to earlier message ${asst1.id}: "${expectedSnippet2}"]`));
});

test("failure and budget-guard replies stay linked to canonical threadRootId", async (t) => {
  let shouldFail = false;
  let budgetBlocked = false;
  const ctx = await boot(t, {
    registerUpdateBudget: true,
    budgetGuard: {
      check() {
        if (budgetBlocked) {
          const err = new Error("Daily budget limit reached.");
          err.code = "BUDGET_EXCEEDED";
          throw err;
        }
      }
    },
    async generate(request) {
      if (shouldFail) {
        const err = new Error("upstream down");
        err.code = "PROVIDER_UNAVAILABLE";
        throw err;
      }
      return `ok: ${request.input}`;
    }
  });

  // Seed root message
  const seed = await ctx.asPhone("/message", { method: "POST", body: { thread: "supervisor", text: "Original thread starter" } });
  assert.equal(seed.status, 200);
  const seedPage = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  const rootMsg = seedPage.messages[0];

  // 1. Provider failure reply in thread
  shouldFail = true;
  const failRes = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "Follow up that fails", replyToMessageId: rootMsg.id }
  });
  assert.notEqual(failRes.status, 200);
  const afterFail = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  const failedUser = afterFail.messages[2];
  const failedAsst = afterFail.messages[3];
  assert.equal(failedUser.replyToMessageId, rootMsg.id);
  assert.equal(failedUser.threadRootId, rootMsg.id);
  assert.equal(failedUser.replyToText, "Original thread starter");
  assert.equal(failedAsst.status, "failed");
  assert.equal(failedAsst.replyToMessageId, failedUser.id);
  assert.equal(failedAsst.threadRootId, rootMsg.id);
  assert.equal(failedAsst.replyToText, "Original thread starter");

  // 2. Budget-guard direct budget command reply in thread
  shouldFail = false;
  budgetBlocked = true;
  const budgetRes = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "add $5 to today's budget", replyToMessageId: failedAsst.id }
  });
  assert.equal(budgetRes.status, 200, await budgetRes.clone().text());
  const afterBudget = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  const budgetUser = afterBudget.messages[4];
  const budgetAsst = afterBudget.messages[5];
  assert.equal(budgetUser.replyToMessageId, failedAsst.id);
  assert.equal(budgetUser.threadRootId, rootMsg.id);
  assert.equal(budgetAsst.replyToMessageId, budgetUser.id);
  assert.equal(budgetAsst.threadRootId, rootMsg.id);
  assert.equal(budgetAsst.replyToText, failedAsst.text.trim().replace(/\s+/g, " ").slice(0, 160));
});

test("archived parent messages are resolved for reply threading", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-archived-reply-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FileBackedAgentStore({ dir, maxActiveMessages: 4, retainedMessages: 2 });
  const sessionId = "devices:supervisor:main";
  const first = store.appendMessage(sessionId, {
    id: "msg_archived_root",
    role: "assistant",
    content: "Archived   root   message\nwith details",
    metadata: { thread: "supervisor" }
  });
  assert.equal(first.messages[0].id, "msg_archived_root");
  for (let i = 0; i < 5; i += 1) {
    store.appendMessage(sessionId, { role: "user", content: `filler ${i}`, metadata: { thread: "supervisor" } });
  }
  // Confirm msg_archived_root rotated into archive
  assert.equal(store.getSession(sessionId).messages.some((m) => m.id === "msg_archived_root"), false);
  assert.equal(store.archivedMessages(sessionId).some((m) => m.id === "msg_archived_root"), true);

  const requests = [];
  const runtime = createDurableRuntime({
    dataDir: dir,
    modelProvider: {
      isConfigured: () => true,
      async generate(req) {
        requests.push(req);
        return { text: "handled archived reply", provider: "test", model: "test-model", toolCalls: [] };
      }
    },
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  t.after(() => {
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
  });
  runtime.agentHost.store = store;

  await runtime.agentHost.handleMessage({
    sessionId,
    channel: "node",
    from: "node:phone:sup",
    text: "Following up on that archived item",
    metadata: { thread: "supervisor", replyToMessageId: "msg_archived_root" }
  });

  const history = sharedThreadHistory(store, "supervisor");
  const userMsg = history.messages.at(-2);
  const asstMsg = history.messages.at(-1);
  assert.equal(userMsg.replyToMessageId, "msg_archived_root");
  assert.equal(userMsg.threadRootId, "msg_archived_root");
  assert.equal(userMsg.replyToText, "Archived root message with details");
  assert.equal(asstMsg.replyToMessageId, userMsg.id);
  assert.equal(asstMsg.threadRootId, "msg_archived_root");
  assert.equal(asstMsg.replyToText, "Archived root message with details");
  assert.ok(requests[0].turnContext.includes('[Owner is replying to earlier message msg_archived_root: "Archived root message with details"]'));
  assert.equal(requests[0].context.originMessageId, userMsg.id);
  assert.equal(requests[0].context.threadRootId, "msg_archived_root");
});

test("appendSharedThreadMessages and projectMessage handle reply threading for user and assistant and preserve parallelLane", async (t) => {
  const store = new InMemoryAgentStore();
  const longSnippet = `  quoted\n\ttext   ${"x".repeat(200)}  `;
  const res = appendSharedThreadMessages(store, "supervisor", {
    messages: [
      {
        id: "msg_u1",
        role: "user",
        text: "Threaded user append",
        replyToMessageId: "msg_parent_1",
        threadRootId: "msg_root_1",
        replyToText: longSnippet
      },
      {
        id: "msg_a1",
        role: "assistant",
        text: "Threaded assistant append",
        replyToMessageId: "msg_u1",
        threadRootId: "msg_root_1",
        replyToText: "Threaded user append"
      },
      {
        id: "msg_bad_meta",
        role: "assistant",
        text: "Invalid threading ids ignored safely",
        replyToMessageId: "../invalid",
        threadRootId: "also invalid!"
      }
    ]
  });

  assert.equal(res.appended.length, 3);
  assert.equal(res.appended[0].replyToMessageId, "msg_parent_1");
  assert.equal(res.appended[0].threadRootId, "msg_root_1");
  assert.equal(res.appended[0].replyToText.length, 160);
  assert.ok(res.appended[0].replyToText.startsWith("quoted text "));

  assert.equal(res.appended[1].replyToMessageId, "msg_u1");
  assert.equal(res.appended[1].threadRootId, "msg_root_1");
  assert.equal(res.appended[1].replyToText, "Threaded user append");

  assert.equal(res.appended[2].replyToMessageId, undefined);
  assert.equal(res.appended[2].threadRootId, undefined);

  // Preserve parallelLane projection alongside replyToText
  store.appendMessage("devices:supervisor:main", {
    id: "msg_par_asst",
    role: "assistant",
    content: "Parallel lane reply",
    metadata: { thread: "supervisor", parallelLane: true, replyToText: "Parallel question" }
  });

  const history = sharedThreadHistory(store, "supervisor");
  const projectedUser = history.messages.find((m) => m.id === "msg_u1");
  const projectedAsst = history.messages.find((m) => m.id === "msg_a1");
  const projectedParallel = history.messages.find((m) => m.id === "msg_par_asst");
  assert.equal(projectedUser.replyToMessageId, "msg_parent_1");
  assert.equal(projectedUser.threadRootId, "msg_root_1");
  assert.equal(projectedUser.replyToText.length, 160);
  assert.equal(projectedAsst.replyToMessageId, "msg_u1");
  assert.equal(projectedAsst.threadRootId, "msg_root_1");
  assert.equal(projectedAsst.replyToText, "Threaded user append");
  assert.equal(projectedParallel.parallelLane, true);
  assert.equal(projectedParallel.replyToText, "Parallel question");
  assert.equal(projectedParallel.replyToMessageId, undefined);
  assert.equal(projectedParallel.threadRootId, undefined);

  // Also verify via HTTP POST /conversations/supervisor/append
  const ctx = await boot(t);
  const httpAppend = await ctx.asOwner("/conversations/supervisor/append", {
    method: "POST",
    body: {
      messages: [
        {
          id: "msg_handoff_done",
          role: "assistant",
          text: "Coding agent finished PR #42",
          replyToMessageId: "msg_origin_9",
          threadRootId: "msg_root_9",
          replyToText: "Please fix PR #42"
        }
      ]
    }
  });
  assert.equal(httpAppend.status, 200, await httpAppend.clone().text());
  const httpPage = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  assert.equal(httpPage.messages.length, 1);
  assert.equal(httpPage.messages[0].replyToMessageId, "msg_origin_9");
  assert.equal(httpPage.messages[0].threadRootId, "msg_root_9");
  assert.equal(httpPage.messages[0].replyToText, "Please fix PR #42");
});

test("unknown replyToMessageId falls back cleanly and parallel-lane threaded replies preserve both fields", async (t) => {
  const ctx = await boot(t);

  // Unknown parent id with explicit threadRootId falls back cleanly without bogus turn-context note
  const missingRes = await ctx.asPhone("/message", {
    method: "POST",
    body: {
      thread: "supervisor",
      text: "Check stale thread",
      replyToMessageId: "msg_missing_parent",
      threadRootId: "msg_explicit_root"
    }
  });
  assert.equal(missingRes.status, 200, await missingRes.clone().text());
  const page0 = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  const [u0, a0] = page0.messages;
  assert.equal(u0.replyToMessageId, "msg_missing_parent");
  assert.equal(u0.threadRootId, "msg_explicit_root");
  assert.equal(u0.replyToText, undefined);
  assert.equal(a0.replyToMessageId, u0.id);
  assert.equal(a0.threadRootId, "msg_explicit_root");
  assert.equal(a0.replyToText, undefined);
  assert.equal(ctx.requests[0].turnContext.includes("[Owner is replying to earlier message"), false);
  assert.equal(ctx.requests[0].context.originMessageId, u0.id);
  assert.equal(ctx.requests[0].context.threadRootId, "msg_explicit_root");

  // Parallel-lane threaded reply keeps parallelLane: true and links to the persisted user message + root
  await ctx.runtime.agentHost.handleMessage(
    {
      sessionId: "devices:supervisor:main",
      channel: "node",
      from: `node:${PHONE.id}:sup`,
      text: "Parallel follow up",
      metadata: { thread: "supervisor", replyToMessageId: a0.id }
    },
    { parallel: true }
  );
  const page1 = await (await ctx.asPhone("/conversations/supervisor/messages")).json();
  const u1 = page1.messages[2];
  const a1 = page1.messages[3];
  assert.equal(u1.parallelLane, true);
  assert.equal(u1.replyToMessageId, a0.id);
  assert.equal(u1.threadRootId, "msg_explicit_root");
  assert.equal(a1.parallelLane, true);
  assert.equal(a1.replyToMessageId, u1.id);
  assert.equal(a1.threadRootId, "msg_explicit_root");
  assert.equal(a1.replyToText, a0.text.trim().replace(/\s+/g, " ").slice(0, 160));
  assert.equal(ctx.requests[1].context.originMessageId, u1.id);
  assert.equal(ctx.requests[1].context.threadRootId, "msg_explicit_root");
});
