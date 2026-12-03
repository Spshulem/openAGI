// Regression tests covering all PR #428 Codex review findings:
// 1. Failover refuses without callbacks/valid successor & preserves original binding
// 2. Approval store reattaches onResolve after restart & fails closed without handler
// 3. WriteRouter renews writer lease throughout long turns exceeding TTL
// 4. Abandoned edit hold auto-drains when heldUntil expires
// 5. >2 MiB git diff returns bounded redacted partial diff with truncated: true (never "")
// 6. POST /reply & /queue with sendNow: true interrupts active turn immediately
// 7. Unregistered runner fails fast with 501 runner_unavailable before enqueueing
// 8. PaseoStreamBridge lazy-connects and exposes failoverCallbacks

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { FailoverError, failoverCodingChat } from "../src/coding/failover.js";
import { readWorktreeDiff } from "../src/coding/git-diff.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { PaseoStreamBridge } from "../src/coding/paseo-stream.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { CodingStore } from "../src/coding/store.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";

test("PR #428 regressions: failover guard, approval handler reattach, lease renewal, edit-hold wakeup, >2 MiB diff, sendNow interrupt & runner_unavailable", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-reg-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Slice3Reg" });
  const chat = store.createChat({
    projectId: proj.projectId,
    title: "Live chat",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_orig" },
    provider: "codex"
  });

  // 1. Failover fails closed without callbacks and preserves original binding
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases"), defaultTtlMs: 1000 });
  await assert.rejects(
    () => failoverCodingChat({ store, leaseManager: leases, chatId: chat.chatId, targetRunner: "paseo", targetProvider: "claude" }),
    (err) => err instanceof FailoverError && err.status === 503 && err.code === "failover_unavailable"
  );
  assert.equal(store.getChat(chat.chatId).executionBinding.externalRef, "local.ag_orig");

  // Also fails closed when createSuccessor returns null externalRef
  await assert.rejects(
    () => failoverCodingChat({
      store,
      leaseManager: leases,
      chatId: chat.chatId,
      targetRunner: "paseo",
      targetProvider: "claude",
      parkOldWriter: async () => {},
      createSuccessor: async () => ({ externalRef: null })
    }),
    (err) => err instanceof FailoverError && err.status === 503 && err.code === "failover_successor_failed"
  );
  assert.equal(store.getChat(chat.chatId).executionBinding.externalRef, "local.ag_orig");

  // 2. Approval handler reattachment across restart & fail-closed without handler
  const aprDir = path.join(store.dir, "approvals");
  const apr1 = new CodingApprovalStore({ dir: aprDir });
  const c1 = apr1.raise({
    approvalId: "apr_restart_1",
    chatId: chat.chatId,
    title: "Run deploy",
    onResolve: async () => {}
  });
  // Simulate hub restart (fresh store instance, empty handlers map)
  const apr2 = new CodingApprovalStore({ dir: aprDir });
  const missingHandlerRes = await apr2.resolve(c1.approvalId, { decision: "approve" });
  assert.equal(missingHandlerRes.ok, false);
  assert.equal(missingHandlerRes.status, 503);
  assert.equal(missingHandlerRes.error, "approval_handler_unavailable");
  assert.equal(apr2.get(c1.approvalId).status, "pending");

  // Provider reconnects and re-emits the same pending approval with a fresh handler
  let downstreamCalls = 0;
  apr2.raise({
    approvalId: "apr_restart_1",
    chatId: chat.chatId,
    title: "Run deploy",
    onResolve: async () => { downstreamCalls += 1; }
  });
  const okRes = await apr2.resolve(c1.approvalId, { decision: "approve" });
  assert.equal(okRes.ok, true);
  assert.equal(downstreamCalls, 1);

  // 3. Lease auto-renewal keeps lease alive past defaultTtlMs (1000ms -> run 1350ms)
  let secondAttemptRejected = false;
  const renewRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async () => {
          await new Promise((r) => setTimeout(r, 1300));
          // While still running past the original 1000ms TTL, a 2nd writer must still be blocked!
          try {
            leases.acquire({ chatId: chat.chatId, holderKind: "intruder", requestId: "req_intruder" });
          } catch (err) {
            if (err.code === "lease_held") secondAttemptRejected = true;
          }
          return { replyText: "long turn done" };
        }
      }
    }
  });
  const longRes = await renewRouter.sendTurn({ chatId: chat.chatId, requestId: "req_long_1", text: "Long task" });
  assert.equal(longRes.ok, true);
  assert.equal(secondAttemptRejected, true, "lease must auto-renew during long turn so concurrent writer stays blocked");

  // 4. Abandoned edit hold automatically wakes up & drains once heldUntil expires
  const holdDispatched = [];
  const holdRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ text }) => {
          holdDispatched.push(text);
          return { replyText: `ok:${text}` };
        }
      }
    }
  });
  const qHold = new CodingChatQueue({ dir: path.join(store.dir, "q-hold"), writeRouter: holdRouter, holdMs: 300 });
  t.after(() => qHold.close());
  qHold.enqueue(chat.chatId, { requestId: "req_hold_auto", text: "Auto release after hold" });
  qHold.holdForEdit(chat.chatId, "req_hold_auto", { editorDevice: "iphone" });
  await qHold.drain(chat.chatId);
  assert.equal(holdDispatched.length, 0);
  // Wait for automatic hold expiry without any manual drain() call!
  for (let i = 0; i < 40 && holdDispatched.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(holdDispatched, ["Auto release after hold"]);

  // 5. Oversized (>2 MiB) worktree diff returns bounded redacted partial diff with truncated: true
  const repoDir = path.join(tmp, "big-diff-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "t@example.test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "big.txt"), "base\n", "utf8");
  execFileSync("git", ["add", "big.txt"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "big.txt"), ("line-payload-0123456789abcdef\n").repeat(100_000), "utf8");
  const bigDiff = await readWorktreeDiff({ cwd: repoDir, maxBytes: 16_384 });
  assert.equal(bigDiff.ok, true);
  assert.equal(bigDiff.truncated, true);
  assert.ok(bigDiff.diff.length > 1000, "oversized diff must not collapse to empty string");

  // 6 & 7. POST /reply with sendNow: true interrupts active turn; unregistered runner fails fast 501
  let interruptedCount = 0;
  let releaseFirstTurn;
  const firstTurnStarted = new Promise((resolve) => { releaseFirstTurn = resolve; });
  let firstTurnSignal = null;
  const snRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ text, signal }) => {
          if (text === "Slow first") {
            firstTurnSignal = signal;
            releaseFirstTurn();
            await new Promise((resolve) => {
              if (signal?.aborted) resolve();
              else signal?.addEventListener("abort", resolve, { once: true });
            });
            return { replyText: null };
          }
          return { replyText: `urgent:${text}` };
        },
        interruptTurn: async () => { interruptedCount += 1; }
      }
    }
  });
  const qSn = new CodingChatQueue({ dir: path.join(store.dir, "q-sn"), writeRouter: snRouter });
  t.after(() => qSn.close());
  const route = createCodingRoute({ store, leaseManager: leases, writeRouter: snRouter, chatQueue: qSn, approvalStore: apr2 });

  const rSlow = await route(
    "POST",
    `/coding/api/chats/${chat.chatId}/reply`,
    new URL(`http://x/coding/api/chats/${chat.chatId}/reply`),
    async () => ({ requestId: "req_slow_1", text: "Slow first" })
  );
  assert.equal(rSlow.status, 202);
  await firstTurnStarted;

  const rUrgent = await route(
    "POST",
    `/coding/api/chats/${chat.chatId}/reply`,
    new URL(`http://x/coding/api/chats/${chat.chatId}/reply`),
    async () => ({ requestId: "req_urgent_2", text: "Stop and run now", sendNow: true })
  );
  assert.equal(rUrgent.status, 202);
  assert.equal(firstTurnSignal?.aborted, true, "sendNow: true must abort active turn controller immediately");
  assert.ok(interruptedCount >= 1, "sendNow: true must invoke runner interruptTurn");
  // Wait for the urgent turn to finish draining and release its writer lease.
  for (let i = 0; i < 40; i++) {
    const it = qSn.list(chat.chatId).find((x) => x.requestId === "req_urgent_2");
    if (it?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 15));
  }

  // Unregistered runner fails fast with 501
  const unboundChat = store.createChat({
    projectId: proj.projectId,
    title: "Unbound codex",
    executionState: "verified_resumable",
    executionBinding: { mode: "verified_resumable", runner: "codex", hostNodeId: "local", externalRef: "codex_1" },
    provider: "codex"
  });
  const rUnbound = await route(
    "POST",
    `/coding/api/chats/${unboundChat.chatId}/reply`,
    new URL(`http://x/coding/api/chats/${unboundChat.chatId}/reply`),
    async () => ({ requestId: "req_unbound", text: "Hello" })
  );
  assert.equal(rUnbound.status, 501);
  assert.equal(rUnbound.body.error, "runner_unavailable");

  // 8. PaseoStreamBridge lazy-connects and provides failoverCallbacks
  let lazyConnected = false;
  const lazyBridge = new PaseoStreamBridge({
    store,
    approvalStore: apr2,
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => { lazyConnected = true; },
      close: async () => {},
      agents: {
        sendPrompt: async () => ({ replyText: "from lazy paseo" }),
        interrupt: async () => {},
        create: async () => ({ id: "ag_successor_99" })
      }
    })
  });
  t.after(() => lazyBridge.close());
  const lazyRunner = lazyBridge.asWriteRunner();
  const lazyOut = await lazyRunner.sendTurn({ chat, requestId: "req_lazy", text: "Hi" });
  assert.equal(lazyConnected, true);
  assert.equal(lazyOut.replyText, "from lazy paseo");
  const fCbs = lazyBridge.createFailoverCallbacks();
  const fo = await failoverCodingChat({
    store,
    leaseManager: leases,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "claude",
    ...fCbs
  });
  assert.equal(fo.executionBinding.externalRef, "local.ag_successor_99");
});
