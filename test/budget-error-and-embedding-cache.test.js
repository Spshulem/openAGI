import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FailoverModelProvider } from "../src/model-provider.js";
import { classifyAgentFailure } from "../src/agent-failure.js";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { sharedThreadHistory } from "../src/shared-conversations.js";
import { FleetSessionIndex } from "../src/fleet/session-index.js";
import { readThreadConversation } from "../src/fleet/conversation.js";

test("FailoverModelProvider preserves BUDGET_EXCEEDED when zero-cost fallback also fails", async () => {
  const budgetErr = Object.assign(
    new Error("Daily budget reached: $40.5000 of $40.00. Add budget or raise your daily limit in Settings."),
    { code: "BUDGET_EXCEEDED" }
  );
  const fakeGuard = { check() { throw budgetErr; } };

  const primary = {
    name: "openai",
    model: "gpt-6.2-sol",
    budgetGuard: fakeGuard,
    isConfigured: () => true,
    async generate() { throw budgetErr; }
  };
  let meteredCalls = 0;
  const meteredFallback = {
    name: "anthropic",
    model: "claude-sonnet-5-5",
    budgetGuard: fakeGuard,
    isConfigured: () => true,
    async generate() {
      meteredCalls += 1;
      return { provider: "anthropic", text: "must not run" };
    }
  };
  let cliCalls = 0;
  const failingCliFallback = {
    name: "codex-cli",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    async generate() {
      cliCalls += 1;
      throw new Error("codex CLI exited with status 1: no tty");
    }
  };

  const failover = new FailoverModelProvider(primary, [meteredFallback, failingCliFallback]);
  let caught = null;
  try {
    await failover.generate({ input: "hello" });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught, "expected error when primary hits budget and fallback fails");
  assert.equal(meteredCalls, 0, "metered fallback must be skipped on budget failure");
  assert.equal(cliCalls, 1, "zero-cost fallback must be attempted");
  assert.equal(caught.code, "BUDGET_EXCEEDED");
  assert.match(caught.message, /\$40\.5000 of \$40\.00/);
  assert.match(caught.message, /fallback provider \(codex-cli\) also failed/);

  const classified = classifyAgentFailure(caught);
  assert.equal(classified.code, "budget");
  assert.equal(
    classified.message,
    "Daily budget exceeded ($40.50 / $40.00). Add budget for today or raise your daily limit to continue."
  );
});

test("FailoverModelProvider tries subsequent zero-cost fallbacks after a budget failover and preserves budget if all fail", async () => {
  const budgetErr = Object.assign(new Error("Daily budget reached ($15.00 / $15.00)"), { code: "BUDGET_EXCEEDED" });
  const primary = {
    name: "anthropic",
    budgetGuard: { check() { throw budgetErr; } },
    isConfigured: () => true,
    async generate() { throw budgetErr; }
  };
  const signedOutChatGpt = {
    name: "chatgpt",
    isConfigured: () => true,
    async generate() {
      throw Object.assign(new Error("ChatGPT signed out"), { code: "chatgpt-signed-out" });
    }
  };
  const brokenCli = {
    name: "claude-cli",
    isConfigured: () => true,
    async generate() { throw new Error("claude binary not found"); }
  };
  const workingLocal = {
    name: "local",
    isConfigured: () => true,
    async generate() { return { provider: "local", text: "local ok", toolCalls: [] }; }
  };

  // All zero-cost fallbacks failing preserves BUDGET_EXCEEDED.
  const allFail = new FailoverModelProvider(primary, [signedOutChatGpt, brokenCli]);
  await assert.rejects(
    allFail.generate({ input: "hi" }),
    (err) => err.code === "BUDGET_EXCEEDED" && classifyAgentFailure(err).code === "budget"
  );

  // If a later zero-cost fallback succeeds, failover recovers cleanly.
  const recovers = new FailoverModelProvider(primary, [signedOutChatGpt, brokenCli, workingLocal]);
  const res = await recovers.generate({ input: "hi" });
  assert.equal(res.provider, "local");
  assert.equal(res.text, "local ok");
});

test("classifyAgentFailure formats budget figures when present and preserves exact default text when absent", () => {
  const bare = Object.assign(new Error("Daily budget exceeded"), { code: "BUDGET_EXCEEDED" });
  assert.deepEqual(classifyAgentFailure(bare), {
    code: "budget",
    message: "Daily budget exceeded"
  });

  const guardErr = Object.assign(
    new Error("Daily budget reached: $40.5000 of $40.00. Add budget or raise your daily limit in Settings."),
    { code: "BUDGET_EXCEEDED" }
  );
  assert.deepEqual(classifyAgentFailure(guardErr), {
    code: "budget",
    message: "Daily budget exceeded ($40.50 / $40.00). Add budget for today or raise your daily limit to continue."
  });

  const slashErr = Object.assign(
    new Error("Daily budget reached ($12.34 / $10.00); fallback failed"),
    { code: "BUDGET_EXCEEDED" }
  );
  assert.deepEqual(classifyAgentFailure(slashErr), {
    code: "budget",
    message: "Daily budget exceeded ($12.34 / $10.00). Add budget for today or raise your daily limit to continue."
  });
});

test("sharedThreadHistory projects errorCode on failed assistant messages", () => {
  const store = new InMemoryAgentStore();
  const sessionId = "devices:agent:main";
  store.appendMessage(sessionId, {
    role: "user",
    content: "Check my PRs",
    metadata: { status: "failed", code: "budget", requestId: "req-u1" }
  });
  store.appendMessage(sessionId, {
    role: "assistant",
    content: "I couldn't complete that request: Daily budget exceeded ($40.50 / $40.00).",
    metadata: { status: "failed", code: "budget", requestId: "req-u1" }
  });
  store.appendMessage(sessionId, {
    role: "assistant",
    content: "I couldn't complete that request: The agent couldn't complete that request.",
    metadata: { status: "failed", requestId: "req-u2" }
  });

  const page = sharedThreadHistory(store, "agent");
  assert.equal(page.messages.length, 3);
  // User messages never expose failed status or errorCode.
  assert.equal(page.messages[0].status, undefined);
  assert.equal(page.messages[0].errorCode, undefined);
  // Failed assistant message with metadata.code projects errorCode deterministically.
  assert.equal(page.messages[1].status, "failed");
  assert.equal(page.messages[1].errorCode, "budget");
  // Failed assistant message without metadata.code omits errorCode.
  assert.equal(page.messages[2].status, "failed");
  assert.equal(page.messages[2].errorCode, undefined);
});

test("FleetSessionIndex searchHybrid caches query embeddings with bounded LRU and TTL", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-embed-cache-"));
  let embedCalls = 0;
  const mockEmbedder = {
    name: "openai",
    model: "text-embedding-3-small",
    dim: 4,
    async embed(text) {
      embedCalls += 1;
      const lower = String(text ?? "").toLowerCase();
      return [
        lower.includes("auth") ? 1 : 0.1,
        lower.includes("timeout") ? 1 : 0.1,
        lower.includes("budget") ? 1 : 0.1,
        0.5
      ];
    },
    async embedMany(texts) {
      return Promise.all(texts.map((text) => this.embed(text)));
    }
  };

  const index = new FleetSessionIndex({
    dir,
    embedder: mockEmbedder,
    queryEmbedCacheMaxEntries: 2,
    queryEmbedCacheTtlMs: 60_000
  });
  t.after(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await index.indexThreads([
    {
      key: "codex:auth-fix",
      kind: "codex",
      title: "Fix auth timeout in login flow",
      repo: "acme/app",
      branch: "fix/auth-timeout",
      status: "needs_human",
      lastActivityAt: new Date().toISOString()
    }
  ]);

  // Reset embed counter after indexing so we only measure searchHybrid query calls.
  embedCalls = 0;

  const r1 = await index.searchHybrid("Fix auth timeout");
  assert.equal(r1.results.length, 1);
  assert.equal(embedCalls, 1);
  assert.equal(index.queryEmbedCacheStats.misses, 1);
  assert.equal(index.queryEmbedCacheStats.hits, 0);

  // Repeated identical query and case-variant hit the cache without calling embedder.embed().
  const r2 = await index.searchHybrid("Fix auth timeout");
  const r3 = await index.searchHybrid("fix AUTH timeout");
  assert.equal(r2.results.length, 1);
  assert.equal(r3.results.length, 1);
  assert.equal(embedCalls, 1, "embedder.embed() should only be called once for repeated queries");
  assert.equal(index.queryEmbedCacheStats.misses, 1);
  assert.equal(index.queryEmbedCacheStats.hits, 2);

  // Bounded LRU eviction (maxEntries = 2): inserting two more distinct queries evicts the first.
  await index.searchHybrid("budget guard check");
  await index.searchHybrid("queue host offline");
  assert.equal(embedCalls, 3);
  await index.searchHybrid("fix auth timeout");
  assert.equal(embedCalls, 4, "evicted LRU entry should trigger a fresh embed call");

  // TTL expiry: backdating entry timestamp forces a cache miss and re-embed.
  for (const entry of index._queryEmbedCache.values()) {
    entry.at = Date.now() - 120_000;
  }
  await index.searchHybrid("fix auth timeout");
  assert.equal(embedCalls, 5, "expired TTL entry should trigger a fresh embed call");
});

test("readThreadConversation surfaces pending hub queue turns for coding chats", async (t) => {
  const codingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-queue-conv-"));
  t.after(() => fs.rmSync(codingRoot, { recursive: true, force: true }));

  const chatId = "chat_01960000-0000-7000-8000-000000000001";
  const queuesDir = path.join(codingRoot, "queues");
  fs.mkdirSync(queuesDir, { recursive: true });
  const now = "2026-12-10T20:00:00.000Z";
  fs.writeFileSync(
    path.join(queuesDir, `${chatId}.json`),
    JSON.stringify({
      version: 1,
      chatId,
      updatedAt: now,
      items: [
        {
          requestId: "req-done",
          chatId,
          text: "Old completed turn",
          status: "completed",
          error: null,
          createdAt: now,
          updatedAt: now
        },
        {
          requestId: "req-1",
          chatId,
          text: "Run tests on branch",
          status: "waiting_for_host",
          error: "Host srv_mac_studio is currently offline; turn held safely in hub queue.",
          createdAt: now,
          updatedAt: now
        },
        {
          requestId: "req-2",
          chatId,
          text: "Check lint too",
          status: "queued",
          error: null,
          createdAt: now,
          updatedAt: now
        }
      ]
    })
  );

  // Case 1: 0 transcript events yet -> surfaces actionable unavailableReason + queuedTurns.
  const emptyStore = {
    dir: codingRoot,
    readEvents: () => ({ events: [], hasMore: false }),
    getChat: () => ({ chatId, eventCount: 0 })
  };
  const emptyConv = await readThreadConversation(
    { kind: "coding", id: chatId, key: `coding:${chatId}`, meta: { chatId } },
    {},
    { codingStore: emptyStore }
  );
  assert.deepEqual(emptyConv.messages, []);
  assert.equal(
    emptyConv.unavailableReason,
    "2 turn(s) queued — Host srv_mac_studio is currently offline; turn held safely in hub queue."
  );
  assert.equal(emptyConv.queuedTurns.length, 2);
  assert.equal(emptyConv.queuedTurns[0].status, "waiting_for_host");
  assert.equal(emptyConv.queuedTurns[0].requestId, "req-1");
  assert.equal(emptyConv.queuedTurns[1].status, "queued");

  // Case 2: Transcript already has events -> unavailableReason is null, queuedTurns still surfaced.
  const populatedStore = {
    dir: codingRoot,
    readEvents: () => ({
      events: [
        { seq: 1, type: "message", role: "user", text: "Start work", ts: now },
        { seq: 2, type: "message", role: "assistant", text: "Started.", ts: now }
      ],
      hasMore: false
    }),
    getChat: () => ({ chatId, eventCount: 2 })
  };
  const populatedConv = await readThreadConversation(
    { kind: "coding", id: chatId, key: `coding:${chatId}`, meta: { chatId } },
    {},
    { codingStore: populatedStore }
  );
  assert.equal(populatedConv.messages.length, 2);
  assert.equal(populatedConv.unavailableReason, null);
  assert.equal(populatedConv.queuedTurns.length, 2);

  // Case 3: No queue file -> unavailableReason is null and queuedTurns is omitted.
  const noQueueChatId = "chat_01960000-0000-7000-8000-000000000002";
  const cleanConv = await readThreadConversation(
    { kind: "coding", id: noQueueChatId, key: `coding:${noQueueChatId}`, meta: { chatId: noQueueChatId } },
    {},
    { codingStore: emptyStore }
  );
  assert.equal(cleanConv.unavailableReason, null);
  assert.equal(cleanConv.queuedTurns, undefined);
});
