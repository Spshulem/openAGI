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
import { FailoverError, buildRedactedHandoffBrief, failoverCodingChat } from "../src/coding/failover.js";
import { createCodingDiffCapability, readWorktreeDiff } from "../src/coding/git-diff.js";
import { runImport } from "../src/coding/importers/index.js";
import { LeaseConflictError, WriterLeaseManager } from "../src/coding/leases.js";
import { PaseoStreamBridge } from "../src/coding/paseo-stream.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { StreamingSecretRedactor } from "../src/coding/redact.js";
import { CodingStore } from "../src/coding/store.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";

test("PR #428 regressions: failover guard, approval handler reattach, lease renewal, edit-hold wakeup, >2 MiB diff, sendNow interrupt & runner_unavailable", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-reg-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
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
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases"), defaultTtlMs: 1200 });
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
          await new Promise((r) => setTimeout(r, 1500));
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

test("PR #428 round-2 regressions: restoreOnBoot expired editing -> queued, sendNow interrupt serialization, remote Paseo host mismatch 501, proactive bridge connect, and split-chunk delta redaction", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r2-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r2"), defaultTtlMs: 2000 });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "s3r2", repoSlug: "acme/s3r2", hostNodeId: "local" });
  const chat = store.createChat({
    projectId: proj.projectId,
    title: "Round 2 Live",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r2" }
  });
  store.linkProvenance(chat.chatId, { sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_r2", role: "primary_writer" });

  // 1. restoreOnBoot resets expired `editing` items back to `queued` so they can drain
  const qDir = path.join(tmp, "queue-r2");
  let fakeNow = Date.now();
  const dispatched = [];
  const router1 = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId, text }) => {
          dispatched.push({ requestId, text });
          return { replyText: `ack:${requestId}` };
        }
      }
    }
  });
  const q1 = new CodingChatQueue({ dir: qDir, writeRouter: router1, now: () => fakeNow, holdMs: 500 });
  q1.enqueue(chat.chatId, { requestId: "req_edit_expired", text: "Queued before restart" });
  q1.holdForEdit(chat.chatId, "req_edit_expired", { editorDevice: "iphone" });
  q1.close();

  // Simulate restart AFTER hold expired
  fakeNow += 1000;
  const q2 = new CodingChatQueue({ dir: qDir, writeRouter: router1, now: () => fakeNow, holdMs: 500 });
  t.after(() => q2.close());
  q2.restoreOnBoot({ autoDrain: false });
  const restoredItem = q2.list(chat.chatId).find((i) => i.requestId === "req_edit_expired");
  assert.equal(restoredItem.status, "queued");
  assert.equal(restoredItem.heldUntil, null);
  await q2.drain(chat.chatId);
  assert.equal(dispatched.some((d) => d.requestId === "req_edit_expired"), true);

  // 2. sendNow serializes provider interruptActiveTurn BEFORE drain dispatches the replacement turn
  const timeline = [];
  let releaseTurn1;
  const turn1Started = new Promise((r) => { releaseTurn1 = r; });
  const router2 = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId, signal }) => {
          timeline.push(`start:${requestId}`);
          if (requestId === "req_slow") {
            releaseTurn1();
            await new Promise((resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          timeline.push(`done:${requestId}`);
          return { replyText: `ok:${requestId}` };
        },
        interruptTurn: async () => {
          timeline.push("interrupt:start");
          await new Promise((r) => setTimeout(r, 80));
          timeline.push("interrupt:done");
        }
      }
    }
  });
  const q3 = new CodingChatQueue({ dir: path.join(tmp, "queue-serial"), writeRouter: router2 });
  t.after(() => q3.close());
  q3.enqueue(chat.chatId, { requestId: "req_slow", text: "Long turn" });
  const drainP = q3.drain(chat.chatId);
  await turn1Started;
  q3.enqueue(chat.chatId, { requestId: "req_urgent", text: "Urgent turn", sendNow: true });
  await q3.sendNow(chat.chatId, "req_urgent");
  await drainP;
  assert.ok(timeline.indexOf("interrupt:done") > timeline.indexOf("interrupt:start"));
  assert.ok(
    timeline.indexOf("start:req_urgent") > timeline.indexOf("interrupt:done"),
    `expected urgent turn to start AFTER interrupt completed, got: ${JSON.stringify(timeline)}`
  );

  // 3. Remote Paseo chat with mismatched hostNodeId or serverId fails closed with 501
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-r2") });
  const localBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "hub-local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        sendPrompt: async () => { throw new Error("must not send remote chat to local paseo"); }
      }
    })
  });
  t.after(() => localBridge.close());
  const remoteHostChat = store.createChat({
    projectId: proj.projectId,
    title: "Remote Host Paseo",
    executionState: "linked_live",
    hostNodeId: "paired-mac-2",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "paired-mac-2", externalRef: "mac2.ag_remote" }
  });
  const remoteServerChat = store.createChat({
    projectId: proj.projectId,
    title: "Remote Server Prefix Paseo",
    executionState: "linked_live",
    hostNodeId: "local",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "remote-srv.ag_remote" }
  });
  const hostRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { paseo: localBridge.asWriteRunner() }
  });
  assert.equal(hostRouter.hasRunner(chat), true);
  assert.equal(hostRouter.hasRunner(remoteHostChat), false);
  assert.equal(hostRouter.hasRunner(remoteServerChat), false);
  await assert.rejects(() => hostRouter.preflight(remoteHostChat), (e) => e.status === 501);
  await assert.rejects(() => hostRouter.preflight(remoteServerChat), (e) => e.status === 501);

  // 5. Split-chunk secret redaction in PaseoStreamBridge deltas & permission cards
  const emittedEvents = [];
  const redactBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    onEvent: (ev, payload) => emittedEvents.push({ ev, payload })
  });
  t.after(() => redactBridge.close());
  const secretPart1 = "Token is sk-ant-api03-SPLIT";
  const secretPart2 = "SECRETKEYVALUE9876543210 end. " + "x".repeat(140);
  await redactBridge.handleStreamFrame({ type: "delta", agentId: "ag_r2", delta: secretPart1 });
  await redactBridge.handleStreamFrame({ type: "delta", agentId: "ag_r2", delta: secretPart2 });
  await redactBridge.handleStreamFrame({ type: "assistant_message", agentId: "ag_r2", messageId: "m_r2", text: `${secretPart1}${secretPart2}` });
  const allDeltaText = emittedEvents
    .filter((e) => e.ev === "coding-event" && e.payload.type === "delta")
    .map((e) => e.payload.text)
    .join("");
  assert.doesNotMatch(allDeltaText, /sk-ant-api03|SECRETKEYVALUE/);
  assert.match(allDeltaText, /\[(?:REDACTED:ANTHROPIC_KEY|redacted)\]/i);
  await redactBridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r2",
    permission: { id: "perm_sec", title: "Run ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890", command: "curl -H 'Authorization: Bearer secret_token_1234567890'" }
  });
  const permCard = aprStore.get("apr_paseo_perm_sec");
  assert.doesNotMatch(permCard.title, /ghp_/);
  assert.doesNotMatch(permCard.command, /secret_token_1234567890/);

  // 4. Hosted interface proactively connects configured PaseoStreamBridge on listen()
  let proactiveConnected = false;
  let streamCb = null;
  const hostedDir = path.join(tmp, "hosted-paseo");
  fs.mkdirSync(hostedDir, { recursive: true });
  const hostedRuntime = { tools: { register() {}, unregister() {} } };
  const app = createHostedInterface(hostedRuntime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDir,
    codingPaseoUrl: "ws://127.0.0.1:6767/ws",
    codingPaseoClientFactory: () => ({
      connect: async () => { proactiveConnected = true; },
      onStream: (fn) => { streamCb = fn; return () => { streamCb = null; }; },
      close: async () => {},
      agents: {}
    })
  });
  await app.listen();
  t.after(async () => { await app.close(); });
  for (let i = 0; i < 20 && !proactiveConnected; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(proactiveConnected, true, "expected PaseoStreamBridge to connect proactively on listen()");
  assert.equal(typeof streamCb, "function", "expected onStream subscription active before any write");
});

test("PR #428 round-3 regressions: failover park fail-closed for non-paseo, approval RPC failure keeps card pending, sendNow returns updated revision, unique failover lease IDs, and NUL-delimited rename diff stats", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r3-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r3"), defaultTtlMs: 2000 });
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-r3") });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "s3r3", repoSlug: "acme/s3r3", hostNodeId: "local" });
  const nativeCodexChat = store.createChat({
    projectId: proj.projectId,
    title: "Native Codex Chat",
    provider: "codex",
    executionState: "verified_resumable",
    executionBinding: { mode: "verified_resumable", runner: "codex", hostNodeId: "local", externalRef: "codex_123" }
  });
  const paseoChat = store.createChat({
    projectId: proj.projectId,
    title: "Live Paseo Chat",
    provider: "codex",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_p3" }
  });
  store.linkProvenance(paseoChat.chatId, { sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_p3", role: "primary_writer" });

  // 1. parkOldWriter refuses unsupported native Codex/Claude runner fail-closed
  let successorCalled = false;
  const bridge1 = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        interrupt: async () => {},
        create: async () => { successorCalled = true; return { id: "ag_should_not_create" }; }
      }
    })
  });
  await bridge1.connect();
  t.after(() => bridge1.close());
  await assert.rejects(
    () => failoverCodingChat({
      store,
      leaseManager: leases,
      chatId: nativeCodexChat.chatId,
      targetRunner: "paseo",
      targetProvider: "claude",
      ...bridge1.createFailoverCallbacks()
    }),
    (e) => e.code === "failover_park_unsupported" && e.status === 409
  );
  assert.equal(successorCalled, false, "must never provision successor when predecessor cannot be parked");

  // 2. Approval resolution throws & leaves card pending when provider lacks permission RPC,
  //    and succeeds via respondToPermissionAndWait when supported
  const noRpcBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    clientFactory: () => ({ connect: async () => {}, close: async () => {}, agents: {} })
  });
  await noRpcBridge.connect();
  t.after(() => noRpcBridge.close());
  await noRpcBridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_p3",
    permission: { id: "perm_no_rpc", title: "Needs RPC" }
  });
  await assert.rejects(
    () => aprStore.resolve("apr_paseo_perm_no_rpc", { decision: "approve", decidedBy: "mac" }),
    /respondToPermission/i
  );
  assert.equal(aprStore.get("apr_paseo_perm_no_rpc").status, "pending");

  let waitRpcCalled = null;
  const waitRpcBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        respondToPermissionAndWait: async (agentId, reqId, resp) => {
          waitRpcCalled = { agentId, reqId, resp };
        }
      }
    })
  });
  await waitRpcBridge.connect();
  t.after(() => waitRpcBridge.close());
  await waitRpcBridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_p3",
    permission: { id: "perm_wait_rpc", title: "Has Wait RPC" }
  });
  const okApr = await aprStore.resolve("apr_paseo_perm_wait_rpc", { decision: "approve", decidedBy: "iphone" });
  assert.equal(okApr.card.status, "approved");
  assert.equal(waitRpcCalled.reqId, "perm_wait_rpc");

  // 3. POST /queue with sendNow: true returns updated revision (so immediate revision-checked edit succeeds)
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { paseo: { sendTurn: async () => ({ replyText: "ok" }), interruptTurn: async () => {} } }
  });
  const queue = new CodingChatQueue({ dir: path.join(tmp, "queue-r3"), writeRouter: router });
  t.after(() => queue.close());
  const route = createCodingRoute({
    store,
    dataDir,
    leaseManager: leases,
    chatQueue: queue,
    writeRouter: router,
    approvalStore: aprStore
  });
  const enqRes = await route(
    "POST",
    `/coding/api/chats/${paseoChat.chatId}/queue`,
    new URL(`http://x/coding/api/chats/${paseoChat.chatId}/queue`),
    async () => ({ requestId: "req_sn_rev", text: "Original", sendNow: true, autoDrain: false })
  );
  assert.equal(enqRes.status, 202);
  assert.equal(enqRes.body.receipt.revision, 2);
  const editRes = await route(
    "PATCH",
    `/coding/api/chats/${paseoChat.chatId}/queue/req_sn_rev`,
    new URL(`http://x/coding/api/chats/${paseoChat.chatId}/queue/req_sn_rev`),
    async () => ({ text: "Edited immediately", expectedRevision: enqRes.body.receipt.revision, autoDrain: false })
  );
  assert.equal(editRes.status, 200);
  assert.equal(editRes.body.item.text, "Edited immediately");

  // 4. Two concurrent failovers in the same millisecond get distinct lease requestIds (second fails with LeaseConflictError)
  const realDateNow = Date.now;
  Date.now = () => 1_770_000_000_000;
  try {
    let releaseFirst;
    const firstEntered = new Promise((r) => { releaseFirst = r; });
    let holdFirst;
    const waitHold = new Promise((r) => { holdFirst = r; });
    const f1 = failoverCodingChat({
      store,
      leaseManager: leases,
      chatId: paseoChat.chatId,
      targetRunner: "paseo",
      targetProvider: "claude",
      parkOldWriter: async () => { releaseFirst(); await waitHold; },
      createSuccessor: async () => ({ externalRef: "local.ag_s1", mode: "linked_live" })
    });
    await firstEntered;
    await assert.rejects(
      () => failoverCodingChat({
        store,
        leaseManager: leases,
        chatId: paseoChat.chatId,
        targetRunner: "paseo",
        targetProvider: "claude",
        parkOldWriter: async () => {},
        createSuccessor: async () => ({ externalRef: "local.ag_s2", mode: "linked_live" })
      }),
      (e) => e.name === "LeaseConflictError" || e.status === 409
    );
    holdFirst();
    const fo1 = await f1;
    assert.equal(fo1.executionBinding.externalRef, "local.ag_s1");
  } finally {
    Date.now = realDateNow;
  }

  // 5. Staged rename with edits reports actual destination path & accurate additions/deletions
  const gitDir = path.join(tmp, "repo-rename");
  fs.mkdirSync(gitDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: gitDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@example.test"], { cwd: gitDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "T"], { cwd: gitDir, stdio: "ignore" });
  fs.writeFileSync(path.join(gitDir, "old.txt"), "line1\nline2\nline3\n", "utf8");
  execFileSync("git", ["add", "old.txt"], { cwd: gitDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: gitDir, stdio: "ignore" });
  execFileSync("git", ["mv", "old.txt", "new.txt"], { cwd: gitDir, stdio: "ignore" });
  fs.writeFileSync(path.join(gitDir, "new.txt"), "line1\nline2\nline3\nadded_line\n", "utf8");
  execFileSync("git", ["add", "new.txt"], { cwd: gitDir, stdio: "ignore" });
  const diff = await readWorktreeDiff({ cwd: gitDir });
  assert.equal(diff.ok, true);
  const renamed = diff.files.find((f) => f.path === "new.txt");
  assert.ok(renamed, `expected destination path new.txt in ${JSON.stringify(diff.files)}`);
  assert.equal(renamed.oldPath, "old.txt");
  assert.equal(renamed.additions, 1);
});

test("PR #428 round-4 regressions: Paseo create config.provider+prompt payload, target host validation before park, DELETE resumes drain, failover successor survives re-import, and concurrent wait:true awaits active drain", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r4-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r4"), defaultTtlMs: 2000 });
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-r4") });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const proj = store.upsertProject({ name: "s3r4", repoSlug: "acme/s3r4", hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    title: "Failover Payload Test",
    provider: "codex",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_old" }
  });
  store.linkProvenance(chat.chatId, { sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_old", role: "primary_writer" });
  await store.appendEvent(chat.chatId, { type: "message", role: "user", text: "Fix build error", sourceEventKey: "u1" });

  // 1 & 2. Reject mismatched targetHostNodeId BEFORE parking predecessor, and pass config.provider + prompt on valid create
  let parkedCount = 0;
  let capturedCreateArgs = null;
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "hub-local",
    serverId: "local",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        interrupt: async () => { parkedCount += 1; },
        create: async (args) => {
          capturedCreateArgs = args;
          return { id: "ag_new" };
        }
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  await assert.rejects(
    () => failoverCodingChat({
      store,
      leaseManager: leases,
      chatId: chat.chatId,
      targetRunner: "paseo",
      targetProvider: "claude",
      targetModel: "claude-opus-5",
      targetHostNodeId: "remote-mac-99",
      ...bridge.createFailoverCallbacks()
    }),
    (e) => e.code === "failover_target_host_mismatch" && e.status === 501
  );
  assert.equal(parkedCount, 0, "must reject unsupported targetHostNodeId BEFORE parking old writer");

  const fo = await failoverCodingChat({
    store,
    leaseManager: leases,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "claude",
    targetModel: "claude-opus-5",
    ...bridge.createFailoverCallbacks()
  });
  assert.equal(parkedCount, 1);
  assert.equal(fo.executionBinding.externalRef, "local.ag_new");
  assert.equal(capturedCreateArgs.config?.provider, "claude/claude-opus-5");
  assert.match(capturedCreateArgs.prompt ?? "", /Fix build error/);
  assert.equal(capturedCreateArgs.cwd, workDir);
  assert.equal(capturedCreateArgs.title, "Failover Payload Test");

  // 4. Re-importing BOTH old and new Paseo agents preserves authoritative successor `local.ag_new`
  const paseoHome = path.join(tmp, "paseo-r4");
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, "agents", "01_new.json"), JSON.stringify({
    id: "ag_new", title: "Failover Payload Test", provider: "claude", status: "idle", cwd: workDir
  }), "utf8");
  fs.writeFileSync(path.join(paseoHome, "agents", "02_old.json"), JSON.stringify({
    id: "ag_old", title: "Failover Payload Test", provider: "codex", status: "idle", cwd: workDir
  }), "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome } });
  const afterReimport = store.getChat(chat.chatId);
  assert.equal(afterReimport.executionBinding.externalRef, "local.ag_new", "retired predecessor must never overwrite failover successor");

  // 3 & 5. DELETE held head resumes draining immediately, AND concurrent POST /reply wait:true awaits running drain
  const dispatched = [];
  let releaseFirst;
  const firstStarted = new Promise((r) => { releaseFirst = r; });
  let unblockFirst;
  const firstGate = new Promise((r) => { unblockFirst = r; });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId }) => {
          dispatched.push(requestId);
          if (requestId === "req_wait_1") {
            releaseFirst();
            await firstGate;
          }
          return { replyText: `done:${requestId}` };
        }
      }
    }
  });
  const queue = new CodingChatQueue({ dir: path.join(tmp, "queue-r4"), writeRouter: router, holdMs: 60_000 });
  t.after(() => queue.close());
  const route = createCodingRoute({
    store,
    dataDir,
    leaseManager: leases,
    chatQueue: queue,
    writeRouter: router,
    approvalStore: aprStore
  });

  await route("POST", `/coding/api/chats/${chat.chatId}/queue`, new URL(`http://x/coding/api/chats/${chat.chatId}/queue`), async () => ({
    requestId: "req_del_head", text: "Will delete", autoDrain: false
  }));
  await route("PATCH", `/coding/api/chats/${chat.chatId}/queue/req_del_head`, new URL(`http://x/coding/api/chats/${chat.chatId}/queue/req_del_head`), async () => ({
    hold: true
  }));
  await route("POST", `/coding/api/chats/${chat.chatId}/queue`, new URL(`http://x/coding/api/chats/${chat.chatId}/queue`), async () => ({
    requestId: "req_after_del", text: "Blocked behind held head", autoDrain: true
  }));
  assert.equal(dispatched.length, 0);
  const delRes = await route("DELETE", `/coding/api/chats/${chat.chatId}/queue/req_del_head`, new URL(`http://x/coding/api/chats/${chat.chatId}/queue/req_del_head`), async () => ({}));
  assert.equal(delRes.status, 200);
  for (let i = 0; i < 30 && !dispatched.includes("req_after_del"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(dispatched.includes("req_after_del"), true, "deleting held head must immediately drain next item");

  const reply1P = route("POST", `/coding/api/chats/${chat.chatId}/reply`, new URL(`http://x/coding/api/chats/${chat.chatId}/reply`), async () => ({
    requestId: "req_wait_1", text: "First blocking turn", wait: true
  }));
  await firstStarted;
  const reply2P = route("POST", `/coding/api/chats/${chat.chatId}/reply`, new URL(`http://x/coding/api/chats/${chat.chatId}/reply`), async () => ({
    requestId: "req_wait_2", text: "Second sync turn", wait: true
  }));
  await new Promise((r) => setTimeout(r, 40));
  unblockFirst();
  const [res1, res2] = await Promise.all([reply1P, reply2P]);
  assert.equal(res1.body.receipt.status, "completed");
  assert.equal(res2.body.receipt.status, "completed", "second wait:true reply must wait for active drain to complete it");
});

test("PR #428 round-5 regressions: failed sendNow interrupt keeps replacement blocked, and failover renews & fences lease with orphan cleanup", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r5-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r5"), defaultTtlMs: 1000 });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "s3r5", repoSlug: "acme/s3r5", hostNodeId: "local" });
  const chat = store.createChat({
    projectId: proj.projectId,
    title: "Interrupt Fail Test",
    provider: "codex",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r5" }
  });

  // 1. If interruptActiveTurn rejects, drain MUST NOT dispatch the replacement turn
  const dispatched = [];
  let releaseSlow;
  const slowStarted = new Promise((r) => { releaseSlow = r; });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId, signal }) => {
          dispatched.push(requestId);
          if (requestId === "req_active") {
            releaseSlow();
            await new Promise((_res, rej) => {
              signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
            });
          }
          return { replyText: "ok" };
        },
        interruptTurn: async () => {
          throw new Error("paseo_interrupt_rpc_timeout");
        }
      }
    }
  });
  const q = new CodingChatQueue({ dir: path.join(tmp, "queue-r5"), writeRouter: router });
  t.after(() => q.close());
  q.enqueue(chat.chatId, { requestId: "req_active", text: "Running turn" });
  const drainP = q.drain(chat.chatId);
  await slowStarted;
  q.enqueue(chat.chatId, { requestId: "req_replacement", text: "Replacement", sendNow: true });
  await assert.rejects(() => q.sendNow(chat.chatId, "req_replacement"), /paseo_interrupt_rpc_timeout/);
  await drainP;
  assert.deepEqual(dispatched, ["req_active"], "replacement turn must stay blocked when interruption fails");
  const heldItem = q.list(chat.chatId).find((i) => i.requestId === "req_replacement");
  assert.equal(heldItem.status, "queued");
  assert.match(heldItem.error ?? "", /Interruption failed/);

  // 2a. Failover renews lease past TTL (1000ms TTL, 1250ms createSuccessor -> succeeds cleanly while blocking concurrent writer)
  let intruderBlocked = false;
  const foOk = await failoverCodingChat({
    store,
    leaseManager: leases,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "claude",
    parkOldWriter: async () => {},
    createSuccessor: async () => {
      await new Promise((r) => setTimeout(r, 1250));
      try {
        leases.acquire({ chatId: chat.chatId, holderKind: "intruder", requestId: "req_fo_intruder" });
      } catch (e) {
        if (e.code === "lease_held") intruderBlocked = true;
      }
      return { externalRef: "local.ag_renewed", mode: "linked_live" };
    }
  });
  assert.equal(foOk.executionBinding.externalRef, "local.ag_renewed");
  assert.equal(intruderBlocked, true, "lease must auto-renew during slow failover provisioning");

  // 2b. If lease is forcefully lost mid-provisioning, failover refuses to overwrite newer binding & cleans up orphan successor
  let cleanedUpOrphan = null;
  let fakeNow = Date.now();
  const clockLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-clock"), defaultTtlMs: 1000, now: () => fakeNow });
  await assert.rejects(
    () => failoverCodingChat({
      store,
      leaseManager: clockLeases,
      chatId: chat.chatId,
      targetRunner: "paseo",
      targetProvider: "codex",
      parkOldWriter: async () => {},
      createSuccessor: async () => {
        // Advance clock past TTL and let a newer failover seize the lease!
        fakeNow += 2500;
        clockLeases.acquire({ chatId: chat.chatId, holderKind: "failover", requestId: "newer_failover" });
        return { externalRef: "local.ag_orphan", mode: "linked_live" };
      },
      cleanupSuccessor: async ({ successorBinding }) => {
        cleanedUpOrphan = successorBinding.externalRef;
      }
    }),
    (e) => e.name === "LeaseConflictError" || e.status === 409
  );
  assert.equal(cleanedUpOrphan, "local.ag_orphan", "orphan successor provisioned after lease loss must be cleaned up");
  assert.equal(store.getChat(chat.chatId).executionBinding.externalRef, "local.ag_renewed", "stale failover must never overwrite binding");
});

test("PR #428 round-6 regressions: hosted failover lease facade, sendNow rejects interrupt_unsupported, canonical diff allowedRoots, and unborn HEAD git diff", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r6-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Hosted interface failover route uses leaseManager facade with assertValid/renew/defaultTtlMs
  const hostDataDir = path.join(tmp, "hosted-data");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const seedStore = new CodingStore({ dataDir: hostDataDir });
  await seedStore.ready;
  const hProj = seedStore.upsertProject({ name: "HostedFailover", rootPath: repoDir, hostNodeId: "local" });
  const hWks = seedStore.upsertWorkspace({ projectId: hProj.projectId, hostNodeId: "local", cwd: repoDir });
  const hChat = seedStore.createChat({
    projectId: hProj.projectId,
    workspaceId: hWks.workspaceId,
    hostNodeId: "local",
    title: "Hosted Failover Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_hosted_old", mode: "linked_live" },
    provider: "codex"
  });
  await seedStore.close();

  const runtime = createDurableRuntime({ dataDir: hostDataDir });
  const hosted = createHostedInterface(runtime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostDataDir,
    authToken: "test-token-r6",
    codingFailoverCallbacks: {
      parkOldWriter: async () => {},
      createSuccessor: async () => ({ externalRef: "local.ag_hosted_succ", mode: "linked_live" })
    }
  });
  t.after(async () => { await hosted.close?.(); });
  const serverInfo = await hosted.listen();
  const baseUrl = serverInfo.url ?? `http://127.0.0.1:${serverInfo.port}`;
  const foRes = await fetch(`${baseUrl}/coding/api/chats/${hChat.chatId}/failover`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-token-r6" },
    body: JSON.stringify({ targetRunner: "paseo", targetProvider: "codex", reason: "facade_test" })
  });
  assert.equal(foRes.status, 200, `hosted failover must succeed (got ${foRes.status}: ${await foRes.clone().text()})`);
  const foJson = await foRes.json();
  assert.equal(foJson.chat.executionBinding.externalRef, "local.ag_hosted_succ");

  // 2. sendNow rejects interrupt_unsupported and keeps replacement turn blocked (never runs concurrently)
  const qStore = new CodingStore({ dataDir: path.join(tmp, "q-data") });
  await qStore.ready;
  t.after(() => qStore.close());
  const qLeases = new WriterLeaseManager({ dir: path.join(tmp, "q-leases") });
  const qProj = qStore.upsertProject({ name: "NoInterrupt", rootPath: repoDir, hostNodeId: "local" });
  const qWks = qStore.upsertWorkspace({ projectId: qProj.projectId, hostNodeId: "local", cwd: repoDir });
  const qChat = qStore.createChat({
    projectId: qProj.projectId,
    workspaceId: qWks.workspaceId,
    hostNodeId: "local",
    title: "Abort-only Runner Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_no_int", mode: "linked_live" },
    provider: "codex"
  });
  const dispatched = [];
  let releaseFirst;
  const firstStarted = new Promise((r) => { releaseFirst = r; });
  const routerNoInt = new CodingWriteRouter({
    store: qStore,
    leaseManager: qLeases,
    runners: {
      paseo: {
        // Supports aborting local wait via signal, but has NO interruptTurn() implementation!
        sendTurn: ({ requestId, signal }) => new Promise((resolve) => {
          dispatched.push(requestId);
          if (requestId === "req_orig") {
            releaseFirst();
            signal?.addEventListener("abort", () => resolve({ replyText: "aborted-locally" }), { once: true });
          } else {
            resolve({ replyText: "replacement-ran" });
          }
        })
      }
    }
  });
  const queueNoInt = new CodingChatQueue({ dir: path.join(tmp, "q-no-int"), writeRouter: routerNoInt });
  t.after(() => queueNoInt.close());
  queueNoInt.enqueue(qChat.chatId, { requestId: "req_orig", text: "Original turn" });
  const drainPromise = queueNoInt.drain(qChat.chatId);
  await firstStarted;
  queueNoInt.enqueue(qChat.chatId, { requestId: "req_urgent_blocked", text: "Urgent turn", sendNow: true });
  await assert.rejects(
    () => queueNoInt.sendNow(qChat.chatId, "req_urgent_blocked"),
    /interrupt_unsupported/
  );
  await drainPromise;
  assert.deepEqual(dispatched, ["req_orig"], "replacement turn must stay blocked when interruptActiveTurn returns interrupt_unsupported");
  const blockedRec = queueNoInt.list(qChat.chatId).find((i) => i.requestId === "req_urgent_blocked");
  assert.equal(blockedRec.status, "queued");
  assert.match(String(blockedRec.error ?? ""), /interrupt_unsupported/);

  // 3. createCodingDiffCapability canonicalizes paths and rejects .. traversal and symlinks outside allowedRoots
  const allowedDir = path.join(tmp, "allowed");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: outsideDir, stdio: "ignore" });
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside repo content\n", "utf8");
  execFileSync("git", ["add", "secret.txt"], { cwd: outsideDir, stdio: "ignore" });
  const symlinkInside = path.join(allowedDir, "escape-link");
  fs.symlinkSync(outsideDir, symlinkInside);
  const diffCap = createCodingDiffCapability({ hostNodeId: "node_diff", allowedRoots: [allowedDir] });
  await assert.rejects(
    () => diffCap.invoke("diff", { cwd: `${allowedDir}/../outside` }),
    /outside allowed roots/
  );
  await assert.rejects(
    () => diffCap.invoke("diff", { cwd: symlinkInside }),
    /outside allowed roots/
  );

  // 4. Fresh git init repo (unborn HEAD, no initial commit) with staged file returns ok: true, branch, staged file, and diff
  const unbornDir = path.join(allowedDir, "unborn-repo");
  fs.mkdirSync(unbornDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: unbornDir, stdio: "ignore" });
  fs.writeFileSync(path.join(unbornDir, "hello.txt"), "line one\nline two\n", "utf8");
  execFileSync("git", ["add", "hello.txt"], { cwd: unbornDir, stdio: "ignore" });
  const unbornDiff = await diffCap.invoke("diff", { cwd: unbornDir });
  assert.equal(unbornDiff.ok, true, `unborn repo diff must succeed, got ${JSON.stringify(unbornDiff)}`);
  assert.equal(unbornDiff.branch, "main");
  assert.equal(unbornDiff.fileCount, 1);
  assert.equal(unbornDiff.files[0].path, "hello.txt");
  assert.equal(unbornDiff.files[0].additions, 2);
  assert.match(unbornDiff.diff, /\+line one/);
});

test("PR #428 round-7 regressions: Paseo interruptTurn fails closed without RPC, UTF-8 byte diff truncation, and unique fallback queue requestIds in same ms", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r7-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. PaseoStreamBridge.asWriteRunner().interruptTurn fails closed when disconnected or lacking agents.interrupt
  const proj = store.upsertProject({ name: "PaseoInt", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Paseo No-Interrupt Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_noint", mode: "linked_live" },
    provider: "codex"
  });
  const disconnectedBridge = new PaseoStreamBridge({ store, hostNodeId: "local" });
  await assert.rejects(
    () => disconnectedBridge.asWriteRunner().interruptTurn({ chat }),
    /paseo_interrupt_unavailable/
  );
  const noInterruptBridge = new PaseoStreamBridge({
    store,
    hostNodeId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {}
    })
  });
  await noInterruptBridge.connect();
  t.after(() => noInterruptBridge.close());
  await assert.rejects(
    () => noInterruptBridge.asWriteRunner().interruptTurn({ chat }),
    /paseo_interrupt_unsupported/
  );

  // 2. readWorktreeDiff enforces UTF-8 byte ceiling (not UTF-16 character length) on multibyte CJK diff
  const cjkRepo = path.join(tmp, "cjk-repo");
  fs.mkdirSync(cjkRepo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: cjkRepo, stdio: "ignore" });
  // 20,000 CJK chars = 60,000 UTF-8 bytes
  fs.writeFileSync(path.join(cjkRepo, "cjk.txt"), "中".repeat(20_000) + "\n", "utf8");
  execFileSync("git", ["add", "cjk.txt"], { cwd: cjkRepo, stdio: "ignore" });
  const cjkDiff = await readWorktreeDiff({ cwd: cjkRepo, maxBytes: 8192 });
  assert.equal(cjkDiff.ok, true);
  assert.equal(cjkDiff.truncated, true);
  assert.ok(Buffer.byteLength(cjkDiff.diff, "utf8") <= 8192, `UTF-8 byte length must not exceed 8192, got ${Buffer.byteLength(cjkDiff.diff, "utf8")}`);
  assert.ok(!cjkDiff.diff.includes("\uFFFD"), "UTF-8 truncation must cut on valid code-point boundary without U+FFFD");

  // 3. Two queue/reply submissions omitting requestId within the same millisecond receive distinct requestIds
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { paseo: { sendTurn: async () => ({ replyText: "ok" }), interruptTurn: async () => {} } }
  });
  const queue = new CodingChatQueue({ dir: path.join(tmp, "queue"), writeRouter: router });
  t.after(() => queue.close());
  const route = createCodingRoute({
    store,
    dataDir: path.join(tmp, "data"),
    leaseManager: leases,
    chatQueue: queue,
    writeRouter: router
  });
  const realDateNow = Date.now;
  Date.now = () => 1_770_000_000_123;
  try {
    const r1 = await route(
      "POST",
      `/coding/api/chats/${chat.chatId}/queue`,
      new URL(`http://x/coding/api/chats/${chat.chatId}/queue`),
      async () => ({ text: "First same-ms message", autoDrain: false })
    );
    const r2 = await route(
      "POST",
      `/coding/api/chats/${chat.chatId}/queue`,
      new URL(`http://x/coding/api/chats/${chat.chatId}/queue`),
      async () => ({ text: "Second same-ms message", autoDrain: false })
    );
    assert.equal(r1.status, 202);
    assert.equal(r2.status, 202);
    assert.notEqual(r1.body.receipt.requestId, r2.body.receipt.requestId);
  } finally {
    Date.now = realDateNow;
  }
});

test("PR #428 round-8 regressions: persisted interrupt block across restart, Paseo permission response contract, prefixed stream redaction, remote ws:// endpoint policy, and lease_held queue retry", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r8-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round8", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 8 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r8", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_r8", role: "primary_writer" }],
    provider: "codex"
  });

  // 1. Interruption-failure block persists across restart until confirmed interruption succeeds
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases") });
  const qDir = path.join(tmp, "queue-persist");
  let allowInterrupt = false;
  let releaseActiveTurn;
  let activeTurnStartedResolve;
  const activeTurnStarted = new Promise((r) => { activeTurnStartedResolve = r; });
  const dispatched = [];
  const makeRouter = () => new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId }) => {
          dispatched.push(requestId);
          if (requestId === "req_r8_active") {
            activeTurnStartedResolve();
            await new Promise((r) => { releaseActiveTurn = r; });
            return { replyText: "active_done" };
          }
          return { replyText: `ran:${requestId}` };
        },
        interruptTurn: async () => {
          if (!allowInterrupt) throw new Error("provider_unreachable");
        }
      }
    }
  });
  const q1 = new CodingChatQueue({ dir: qDir, writeRouter: makeRouter() });
  q1.enqueue(chat.chatId, { requestId: "req_r8_active", text: "In-flight turn" });
  const activeDrainP = q1.drain(chat.chatId);
  await activeTurnStarted;
  q1.enqueue(chat.chatId, { requestId: "req_r8_blocked", text: "Urgent after crash", sendNow: true });
  await assert.rejects(() => q1.sendNow(chat.chatId, "req_r8_blocked"), /provider_unreachable/);
  releaseActiveTurn?.();
  await activeDrainP;
  q1.close();

  // Simulate daemon restart
  const q2 = new CodingChatQueue({ dir: qDir, writeRouter: makeRouter() });
  t.after(() => q2.close());
  q2.restoreOnBoot();
  await q2.drain(chat.chatId);
  assert.deepEqual(dispatched, ["req_r8_active"], "restarted queue must NOT dispatch replacement while persisted interruptBlocked is active");
  assert.equal(q2.list(chat.chatId).find((i) => i.requestId === "req_r8_blocked").status, "queued");

  // Once provider interruption succeeds, block clears and replacement dispatches!
  allowInterrupt = true;
  await q2.sendNow(chat.chatId, "req_r8_blocked");
  await q2.drain(chat.chatId);
  assert.deepEqual(dispatched, ["req_r8_active", "req_r8_blocked"]);
  assert.equal(q2.list(chat.chatId).find((i) => i.requestId === "req_r8_blocked").status, "completed");

  // 2. PaseoStreamBridge translates tool approval & question answers into Paseo permission response contract
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "aprs") });
  const capturedPerms = [];
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        respondToPermissionAndWait: async (agentId, permId, response) => {
          capturedPerms.push({ agentId, permId, response });
        }
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const toolPerm = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r8",
    permission: {
      id: "perm_tool_8",
      kind: "tool",
      title: "Run deploy",
      actions: [
        { id: "act_allow", label: "Allow once", behavior: "allow" },
        { id: "act_deny", label: "Deny", behavior: "deny" }
      ]
    }
  });
  await aprStore.resolve(toolPerm.approvalId, { decision: "approve", decidedBy: "mac" });
  assert.deepEqual(capturedPerms[0].response, { behavior: "allow", selectedActionId: "act_allow" });

  const qPerm = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r8",
    permission: {
      id: "perm_q_8",
      kind: "question",
      title: "Pick env",
      questions: [{ header: "Target" }]
    }
  });
  await aprStore.resolve(qPerm.approvalId, { decision: "approve", answer: "staging", decidedBy: "iphone" });
  assert.deepEqual(capturedPerms[1].response, { behavior: "allow", updatedInput: { answers: { Target: "staging" } } });

  // 3. StreamingSecretRedactor catches partial secrets after non-whitespace prefixes like `value:sk-`
  const redactor = new StreamingSecretRedactor();
  const d1 = redactor.push("value:sk-AAAAAAAAAA");
  const d2 = redactor.push("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB ");
  const fl = redactor.flush();
  const fullStreamed = d1 + d2 + fl.delta;
  assert.ok(!d1.includes("sk-"), `first delta must hold back prefixed partial secret, got: ${d1}`);
  assert.ok(!fullStreamed.includes("sk-AAAAAAAAAA"), `full stream must redact secret, got: ${fullStreamed}`);
  assert.match(fullStreamed, /^value:\[REDACTED:/);

  // 4. PaseoStreamBridge rejects remote plaintext ws:// endpoints before invoking clientFactory
  let factoryInvoked = false;
  const insecureBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    clientFactory: () => {
      factoryInvoked = true;
      return { connect: async () => {}, close: async () => {} };
    }
  });
  await assert.rejects(
    () => insecureBridge.connect({ url: "ws://remote.example.com:6767/ws", password: "secret" }),
    /Remote Paseo endpoints require wss/
  );
  assert.equal(factoryInvoked, false, "insecure remote ws:// endpoint must be rejected before clientFactory");

  // 5. Queue keeps turns pending (queued) when failover temporarily holds writer lease, then drains once released
  const foLeases = new WriterLeaseManager({ dir: path.join(tmp, "fo-leases") });
  const foDispatched = [];
  const foRouter = new CodingWriteRouter({
    store,
    leaseManager: foLeases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId }) => {
          foDispatched.push(requestId);
          return { replyText: "after_failover" };
        }
      }
    }
  });
  const foQueue = new CodingChatQueue({ dir: path.join(tmp, "fo-queue"), writeRouter: foRouter });
  t.after(() => foQueue.close());
  const foLease = foLeases.acquire({ chatId: chat.chatId, holderKind: "failover", requestId: "fo_hold" });
  foQueue.enqueue(chat.chatId, { requestId: "req_during_fo", text: "Message during failover" });
  await foQueue.drain(chat.chatId);
  assert.deepEqual(foDispatched, [], "turn must not run while failover holds lease");
  const heldItem = foQueue.list(chat.chatId).find((i) => i.requestId === "req_during_fo");
  assert.equal(heldItem.status, "queued", "lease_held contention must keep turn queued instead of failed_recoverable");
  foLeases.release({ chatId: chat.chatId, leaseId: foLease.leaseId });
  await foQueue.drain(chat.chatId);
  assert.deepEqual(foDispatched, ["req_during_fo"], "queued turn must dispatch once failover lease releases");
  assert.equal(foQueue.list(chat.chatId).find((i) => i.requestId === "req_during_fo").status, "completed");
});

test("PR #428 round-9 regressions: Paseo input.questions response & card projection, post-lease binding revalidation, and no auto-replay on mid-turn lease loss", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r9-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round9", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 9 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r9", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_r9", role: "primary_writer" }],
    provider: "codex"
  });

  // 1 & 2. Paseo question permission with input.questions preserves redacted structured questions in card & SSE,
  // and maps single-question & numbered multi-question answers into updatedInput.answers
  const aprEvents = [];
  const aprStore = new CodingApprovalStore({
    dir: path.join(tmp, "aprs"),
    onEvent: (ev, data) => aprEvents.push({ ev, data })
  });
  const sentPerms = [];
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        respondToPermissionAndWait: async (agentId, permId, response) => {
          sentPerms.push({ agentId, permId, response });
        }
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const singleQ = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r9",
    permission: {
      id: "perm_in_q1",
      kind: "question",
      input: {
        questions: [
          {
            header: "Deploy",
            question: "Where should we deploy? (ignore sk-abcdefghijklmnopqrstuvwx)",
            options: [{ label: "Staging" }, { label: "Prod" }]
          }
        ]
      }
    }
  });
  const card1 = aprStore.get(singleQ.approvalId);
  assert.ok(card1.title.includes("Where should we deploy?"));
  assert.ok(!card1.title.includes("sk-abcdefghijklmnopqrstuvwx"), "question title must be redacted");
  assert.deepEqual(card1.options, ["Staging", "Prod"]);
  assert.equal(card1.questions.length, 1);
  assert.equal(card1.questions[0].header, "Deploy");
  assert.ok(aprEvents.some((e) => e.ev === "coding-approval" && e.data.card.questions?.[0]?.header === "Deploy"));
  await aprStore.resolve(singleQ.approvalId, { decision: "approve", answer: "Staging", decidedBy: "iphone" });
  assert.deepEqual(sentPerms[0].response, { behavior: "allow", updatedInput: { answers: { Deploy: "Staging" } } });

  const multiQ = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r9",
    permission: {
      id: "perm_in_q2",
      kind: "question",
      input: {
        questions: [
          { header: "Env", question: "Environment?" },
          { header: "Region", question: "AWS region?" }
        ]
      }
    }
  });
  await aprStore.resolve(multiQ.approvalId, { decision: "approve", answer: "1: prod\n2: us-east-1", decidedBy: "mac" });
  assert.deepEqual(sentPerms[1].response, {
    behavior: "allow",
    updatedInput: { answers: { Env: "prod", Region: "us-east-1" } }
  });

  // 3. Revalidate executionBinding AFTER acquiring lease if failover completed during async preflight
  const foChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Failover Race Chat",
    executionState: "verified_resumable",
    executionBinding: { runner: "codex", hostNodeId: "local", externalRef: "codex_old_ref", mode: "verified_resumable" },
    metadata: { originator: "codex_cli_rs", source: "cli" },
    provider: "codex"
  });
  const raceLeases = new WriterLeaseManager({ dir: path.join(tmp, "race-leases") });
  let releasePreflight;
  const preflightPaused = new Promise((r) => { releasePreflight = r; });
  let lockCalls = 0;
  const dispatchedRefs = [];
  const raceRouter = new CodingWriteRouter({
    store,
    leaseManager: raceLeases,
    readCodexWriterLocks: async () => {
      lockCalls += 1;
      if (lockCalls === 1) await preflightPaused;
      return new Set();
    },
    runners: {
      codex: {
        sendTurn: async ({ chat: c }) => {
          dispatchedRefs.push(c.executionBinding.externalRef);
          return { replyText: `from:${c.executionBinding.externalRef}` };
        }
      }
    }
  });
  const sendP = raceRouter.sendTurn({ chatId: foChat.chatId, requestId: "req_race_1", text: "Hello" });
  await new Promise((r) => setTimeout(r, 15));
  // Failover completes while first preflight is suspended!
  await failoverCodingChat({
    store,
    leaseManager: raceLeases,
    chatId: foChat.chatId,
    targetRunner: "codex",
    targetProvider: "codex",
    parkOldWriter: async () => {},
    createSuccessor: async () => ({ externalRef: "codex_new_ref", mode: "verified_resumable" })
  });
  releasePreflight();
  await sendP;
  assert.deepEqual(dispatchedRefs, ["codex_new_ref"], "sendTurn must revalidate binding after acquiring lease and dispatch to new successor, never parked predecessor");

  // 4. Mid-execution lease loss (stale_fencing_token) must NOT auto-replay the turn on next drain
  let clockMs = 1_770_000_000_000;
  const lossLeases = new WriterLeaseManager({ dir: path.join(tmp, "loss-leases"), defaultTtlMs: 1000, now: () => clockMs });
  let runCount = 0;
  const lossRouter = new CodingWriteRouter({
    store,
    leaseManager: lossLeases,
    runners: {
      paseo: {
        sendTurn: async () => {
          runCount += 1;
          // Advance clock past TTL mid-execution so post-turn assertValid throws LeaseConflictError(stale_fencing_token)
          clockMs += 5000;
          return { replyText: "side-effect-already-ran" };
        }
      }
    }
  });
  const lossQueue = new CodingChatQueue({ dir: path.join(tmp, "loss-queue"), writeRouter: lossRouter, now: () => clockMs });
  t.after(() => lossQueue.close());
  lossQueue.enqueue(chat.chatId, { requestId: "req_mid_loss", text: "Mutate DB" });
  await lossQueue.drain(chat.chatId);
  assert.equal(runCount, 1);
  const recAfterLoss = lossQueue.list(chat.chatId).find((i) => i.requestId === "req_mid_loss");
  assert.equal(recAfterLoss.status, "interrupted", "mid-execution lease loss must NOT reset receipt to queued");
  await lossQueue.drain(chat.chatId);
  assert.equal(runCount, 1, "subsequent drain must NOT silently replay a turn whose lease was lost mid-execution");
});

test("PR #428 round-10 regressions: redacted persisted approval answers, unsupported failover target runner rejected before park, earliest edit-hold wakeup preserved, and handoff brief pages past tool calls", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r10-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round10", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 10 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r10", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_r10", role: "primary_writer" }],
    provider: "codex"
  });

  // 1. Approval resolve delivers raw answer to provider handler but redacts stored/broadcast copy (string & object)
  const rawSecret = "sk-abcdefghijklmnopqrstuvwx";
  const receivedRaw = [];
  const sseCards = [];
  const aprDir = path.join(tmp, "aprs-r10");
  const aprStore = new CodingApprovalStore({
    dir: aprDir,
    onEvent: (ev, data) => { if (ev === "coding-approval" && data.op === "resolved") sseCards.push(data.card); }
  });
  const cStr = aprStore.raise({
    chatId: chat.chatId,
    kind: "question",
    title: "Provide API key",
    onResolve: async ({ answer }) => { receivedRaw.push(answer); }
  });
  const resStr = await aprStore.resolve(cStr.approvalId, { decision: "approve", answer: `use ${rawSecret}`, decidedBy: "owner" });
  assert.equal(receivedRaw[0], `use ${rawSecret}`, "provider handler must receive raw answer");
  assert.ok(!String(resStr.card.answer).includes(rawSecret), "returned card answer must be redacted");
  assert.ok(!String(sseCards[0].answer).includes(rawSecret), "SSE broadcast answer must be redacted");
  assert.ok(!fs.readFileSync(path.join(aprDir, "approvals.json"), "utf8").includes(rawSecret), "approvals.json must not persist raw secret");

  const cObj = aprStore.raise({
    chatId: chat.chatId,
    kind: "question",
    title: "Provide credentials object",
    onResolve: async ({ answer }) => { receivedRaw.push(answer); }
  });
  const resObj = await aprStore.resolve(cObj.approvalId, {
    decision: "approve",
    answer: { host: "db.local", password: "opaque_secret_password_999" },
    decidedBy: "owner"
  });
  assert.equal(receivedRaw[1].password, "opaque_secret_password_999");
  assert.equal(resObj.card.answer.password, undefined, "structured answer object must strip secret fields before persisting");

  // 2. Paseo bridge validateTarget rejects unsupported targetRunner (e.g. codex) BEFORE parking predecessor
  let parkedBeforeReject = false;
  const foBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        interrupt: async () => { parkedBeforeReject = true; },
        create: async () => ({ id: "should_not_create" })
      }
    })
  });
  await foBridge.connect();
  t.after(() => foBridge.close());
  const foLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r10") });
  await assert.rejects(
    () => failoverCodingChat({
      store,
      leaseManager: foLeases,
      chatId: chat.chatId,
      targetRunner: "codex",
      targetProvider: "codex",
      ...foBridge.createFailoverCallbacks()
    }),
    (e) => e.code === "failover_target_runner_unsupported"
  );
  assert.equal(parkedBeforeReject, false, "unsupported targetRunner must be rejected BEFORE parking predecessor");

  // 3. Second item's later holdForEdit must NOT cancel the head item's earlier edit-hold wakeup
  const dispatchedHold = [];
  const holdRouter = new CodingWriteRouter({
    store,
    leaseManager: foLeases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId }) => {
          dispatchedHold.push(requestId);
          return { replyText: "ok" };
        }
      }
    }
  });
  const holdQueue = new CodingChatQueue({ dir: path.join(tmp, "hold-q"), writeRouter: holdRouter, holdMs: 80 });
  t.after(() => holdQueue.close());
  holdQueue.enqueue(chat.chatId, { requestId: "req_h1", text: "First held" });
  holdQueue.enqueue(chat.chatId, { requestId: "req_h2", text: "Second held later" });
  holdQueue.holdForEdit(chat.chatId, "req_h1", { editorDevice: "mac" });
  await new Promise((r) => setTimeout(r, 40));
  // Holding req_h2 40ms later sets a later deadline (~120ms), which must NOT delay req_h1's ~80ms expiry!
  holdQueue.holdForEdit(chat.chatId, "req_h2", { editorDevice: "iphone" });
  await new Promise((r) => setTimeout(r, 70));
  assert.ok(dispatchedHold.includes("req_h1"), "head item must wake up and dispatch at its own earlier hold expiry");

  // 4. buildRedactedHandoffBrief pages backward past >40 trailing tool_call events to collect conversational turns
  await store.appendEvent(chat.chatId, { type: "message", role: "user", text: "Fix the billing webhook retry loop" });
  for (let i = 0; i < 45; i++) {
    await store.appendEvent(chat.chatId, {
      type: "tool_call",
      role: "assistant",
      text: `Tool: shell_${i}`,
      toolCalls: [{ name: "shell", argumentsPreview: `cmd ${i}` }]
    });
  }
  const brief = buildRedactedHandoffBrief(store, chat.chatId);
  assert.match(brief, /USER: Fix the billing webhook retry loop/, "handoff brief must page backward past 45 tool_call events");
});

test("PR #428 round-11 regressions: WriteRouter redacts runner onDelta, approval status normalizes Deny & denial action IDs, and pre-dispatch cancellation skips runner", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r11-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round11", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 11 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r11", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_r11", role: "primary_writer" }],
    provider: "codex"
  });

  // 1. WriteRouter redacts streamed runner onDelta chunks (including split keys) and flushes at turn end
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases") });
  const emittedDeltas = [];
  const deltaRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    onEvent: (ev, data) => { if (ev === "coding-event") emittedDeltas.push(data.delta); },
    runners: {
      paseo: {
        sendTurn: async ({ onDelta }) => {
          onDelta("token:sk-AAAAAAAAAA");
          onDelta("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB done");
          return { replyText: "finished" };
        }
      }
    }
  });
  await deltaRouter.sendTurn({ chatId: chat.chatId, requestId: "req_delta_red", text: "Stream key" });
  const joined = emittedDeltas.join("");
  assert.ok(!joined.includes("sk-AAAAAAAAAA"), `streamed deltas must redact split secret, got: ${joined}`);
  assert.match(joined, /\[REDACTED:/);
  assert.ok(joined.includes("done"), "trailing text after secret must flush cleanly");

  // 2. Approval status normalizes "Deny" and provider-specific denial action IDs as "denied"
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "aprs-r11") });
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: { respondToPermissionAndWait: async () => {} }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const p1 = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r11",
    permission: {
      id: "perm_cap_deny",
      kind: "tool",
      title: "Delete table",
      actions: [
        { id: "act_yes", label: "Allow", behavior: "allow" },
        { id: "act_nope", label: "Reject Forever", behavior: "deny" }
      ]
    }
  });
  const rCapDeny = await aprStore.resolve(p1.approvalId, { decision: "Deny", decidedBy: "mac" });
  assert.equal(rCapDeny.card.status, "denied", "capitalized Deny must record status: denied");

  const p2 = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_r11",
    permission: {
      id: "perm_custom_deny",
      kind: "tool",
      title: "Drop DB",
      actions: [
        { id: "act_yes", label: "Allow", behavior: "allow" },
        { id: "act_nope", label: "Reject Forever", behavior: "deny" }
      ]
    }
  });
  const rActDeny = await aprStore.resolve(p2.approvalId, { decision: "act_nope", decidedBy: "iphone" });
  assert.equal(rActDeny.card.status, "denied", "provider-specific denial action ID must record status: denied");

  // 3. Cancellation arriving while awaiting store.appendEvent() skips invoking runner.sendTurn
  const trace = [];
  let releaseAppend;
  const appendPaused = new Promise((r) => { releaseAppend = r; });
  const origAppend = store.appendEvent.bind(store);
  let pausedOnce = false;
  store.appendEvent = async (...args) => {
    if (!pausedOnce && args[1]?.text === "Original slow append") {
      pausedOnce = true;
      await appendPaused;
    }
    return origAppend(...args);
  };
  const cancelRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ text }) => {
          trace.push(`send:${text}`);
          return { replyText: `ok:${text}` };
        },
        interruptTurn: async () => {
          trace.push("interrupt");
        }
      }
    }
  });
  const cancelQueue = new CodingChatQueue({ dir: path.join(tmp, "q-cancel"), writeRouter: cancelRouter });
  t.after(() => {
    store.appendEvent = origAppend;
    cancelQueue.close();
  });
  cancelQueue.enqueue(chat.chatId, { requestId: "req_orig_c", text: "Original slow append" });
  const drainP = cancelQueue.drain(chat.chatId);
  await new Promise((r) => setTimeout(r, 15));
  cancelQueue.enqueue(chat.chatId, { requestId: "req_urgent_c", text: "Urgent now", sendNow: true });
  await cancelQueue.sendNow(chat.chatId, "req_urgent_c");
  releaseAppend();
  await drainP;
  await cancelQueue.drain(chat.chatId);
  assert.deepEqual(trace, ["interrupt", "send:Urgent now"], "cancelled unstarted turn must NEVER dispatch after Send Now interruption");
  assert.equal(cancelQueue.list(chat.chatId).find((i) => i.requestId === "req_orig_c").status, "interrupted");
  assert.equal(cancelQueue.list(chat.chatId).find((i) => i.requestId === "req_urgent_c").status, "completed");
});

test("PR #428 round-12 regressions: idle sendNow skips optional interruptTurn, and concurrent approval resolve propagates failure to all callers", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r12-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round12", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 12 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r12", mode: "linked_live" },
    provider: "codex"
  });

  // 1. Idle sendNow promotes unstarted item ahead of waiting items without calling optional interruptTurn()
  const order = [];
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases") });
  const idleRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        // Intentionally NO interruptTurn method!
        sendTurn: async ({ requestId }) => {
          order.push(requestId);
          return { replyText: `ok:${requestId}` };
        }
      }
    }
  });
  const idleQueue = new CodingChatQueue({ dir: path.join(tmp, "q-idle"), writeRouter: idleRouter });
  t.after(() => idleQueue.close());
  idleQueue.enqueue(chat.chatId, { requestId: "req_idle_1", text: "First queued" });
  idleQueue.enqueue(chat.chatId, { requestId: "req_idle_2", text: "Second promoted" });
  const promoted = await idleQueue.sendNow(chat.chatId, "req_idle_2");
  assert.equal(promoted.requestId, "req_idle_2");
  assert.equal(promoted.priority, 1);
  await idleQueue.drain(chat.chatId);
  assert.deepEqual(order, ["req_idle_2", "req_idle_1"], "idle sendNow must promote and drain without requiring interruptTurn()");

  // 2. Concurrent resolve() calls on an unbound approval card (e.g. post-restart) BOTH receive ok: false (503)
  const aprDir = path.join(tmp, "aprs-r12");
  const apr1 = new CodingApprovalStore({ dir: aprDir });
  const raised = apr1.raise({ chatId: chat.chatId, kind: "tool", title: "Run migration" });
  // Reopen store without attached in-memory handler (simulates daemon restart before reconnect)
  const apr2 = new CodingApprovalStore({ dir: aprDir });
  const [resA, resB] = await Promise.all([
    apr2.resolve(raised.approvalId, { decision: "approve", decidedBy: "mac" }),
    apr2.resolve(raised.approvalId, { decision: "approve", decidedBy: "iphone" })
  ]);
  assert.equal(resA.ok, false);
  assert.equal(resA.status, 503);
  assert.equal(resA.error, "approval_handler_unavailable");
  assert.equal(resB.ok, false, "second concurrent caller must also receive the failure result, not ok: true");
  assert.equal(resB.status, 503);
  assert.equal(resB.error, "approval_handler_unavailable");
  assert.equal(apr2.get(raised.approvalId).status, "pending");
});

test("PR #428 round-13 regressions: redacted queue receipts/events, auto-resume waiting_for_host when host returns, strict multi-question Paseo validation, and remote Codex cwd check on owning host", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r13-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round13", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "node_r13_mac",
    title: "Round 13 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "node_r13_mac", externalRef: "node_r13_mac.ag_13", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "node_r13_mac", externalId: "node_r13_mac.ag_13", role: "primary_writer" }],
    provider: "codex"
  });

  // 1 & 2. Queue receipts & events redact secrets while runner receives original text,
  // and waiting_for_host automatically resumes once the host returns online without a second submission!
  const secretKey = "sk-abcdefghijklmnopqrstuvwx";
  const emittedEvents = [];
  const receivedByRunner = [];
  let hostOnline = false;
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    isHostOnline: () => hostOnline,
    runners: {
      paseo: {
        sendTurn: async ({ text }) => {
          receivedByRunner.push(text);
          return { replyText: "ok" };
        }
      }
    }
  });
  const q = new CodingChatQueue({
    dir: path.join(tmp, "queue-r13"),
    writeRouter: router,
    hostRetryMs: 40,
    onChange: (ev) => emittedEvents.push(ev)
  });
  t.after(() => q.close());

  const enq = q.enqueue(chat.chatId, { requestId: "req_r13_sec", text: `Use key ${secretKey} now` });
  assert.ok(!enq.receipt.text.includes(secretKey), "enqueue receipt must redact secret");
  assert.match(enq.receipt.text, /\[REDACTED:/);
  assert.ok(!JSON.stringify(emittedEvents).includes(secretKey), "coding-queue event payload must redact secret");

  await q.drain(chat.chatId);
  assert.equal(q.list(chat.chatId)[0].status, "waiting_for_host");
  assert.equal(receivedByRunner.length, 0);

  // Flip host back online WITHOUT calling drain() or enqueue() again -> bounded retry wakes and dispatches!
  hostOnline = true;
  for (let i = 0; i < 30 && receivedByRunner.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(receivedByRunner.length, 1, "waiting_for_host turn must automatically resume once host comes back online");
  assert.equal(receivedByRunner[0], `Use key ${secretKey} now`, "runner must receive unredacted prompt privately");
  assert.equal(q.list(chat.chatId)[0].status, "completed");

  // 3. Incomplete numbered answers for multi-question Paseo permission reject and keep card pending without RPC
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "aprs-r13") });
  let rpcCalls = 0;
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "node_r13_mac",
    serverId: "node_r13_mac",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        respondToPermissionAndWait: async () => { rpcCalls += 1; }
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const multiCard = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_13",
    permission: {
      id: "perm_multi_13",
      kind: "question",
      title: "Deploy config",
      input: {
        questions: [
          { header: "Environment", question: "Which env?" },
          { header: "Region", question: "Which region?" }
        ]
      }
    }
  });
  await assert.rejects(
    () => aprStore.resolve(multiCard.approvalId, { decision: "approve", answer: "1: Staging", decidedBy: "owner" }),
    (err) => err.code === "incomplete_question_answers" && err.status === 400
  );
  assert.equal(rpcCalls, 0, "incomplete numbered response must NEVER call Paseo permission RPC");
  assert.equal(aprStore.get(multiCard.approvalId).status, "pending", "card must remain pending after incomplete response");

  // Providing answers for ALL questions now succeeds and calls RPC once!
  const okRes = await aprStore.resolve(multiCard.approvalId, {
    decision: "approve",
    answer: "1: Staging\n2: us-west-2",
    decidedBy: "owner"
  });
  assert.equal(okRes.ok, true);
  assert.equal(rpcCalls, 1);
  assert.equal(aprStore.get(multiCard.approvalId).status, "approved");

  // 4. Production createHostedInterface() validates remote Codex workspace cwd on the owning host, NOT on the hub!
  const remoteOnlyCwd = "/nonexistent-on-hub/remote-mac-repo-r13";
  const hostedDir = path.join(tmp, "hosted-r13");
  const seed = new CodingStore({ dataDir: hostedDir });
  await seed.ready;
  const rProj = seed.upsertProject({ name: "RemoteCodex", rootPath: remoteOnlyCwd, hostNodeId: "node-remote-codex" });
  const rWks = seed.upsertWorkspace({ projectId: rProj.projectId, hostNodeId: "node-remote-codex", cwd: remoteOnlyCwd });
  const rChat = seed.createChat({
    projectId: rProj.projectId,
    workspaceId: rWks.workspaceId,
    hostNodeId: "node-remote-codex",
    title: "Remote Codex CWD Check",
    executionState: "verified_resumable",
    executionBinding: { runner: "codex", hostNodeId: "node-remote-codex", externalRef: "thr_rem_13", mode: "verified_resumable" },
    provider: "codex",
    metadata: { source: "cli" }
  });
  await seed.close();

  const checkedCwds = [];
  let remoteDirExists = true;
  const fakeBroker = {
    lastSeen(id) { return id === "node-remote-codex" ? { online: true } : null; },
    list() { return []; },
    close() {},
    async dispatch(_id, _cap, op, payload) {
      if (op === "check_writer_locks") {
        if (payload?.cwd) checkedCwds.push(payload.cwd);
        return { codexLocks: [], claudePeers: {}, cwdExists: remoteDirExists };
      }
      return {};
    }
  };
  let codexTurns = 0;
  const rt = createDurableRuntime({ dataDir: hostedDir, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  const app = createHostedInterface(rt, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDir,
    authToken: "tok-r13",
    nodeControlBroker: fakeBroker,
    nodeControlEnabled: false,
    codingRunners: {
      codex: {
        sendTurn: async () => { codexTurns += 1; return { replyText: "remote codex ok" }; }
      }
    }
  });
  t.after(async () => { await app.close?.(); });
  const srv = await app.listen();
  const baseUrl = srv.url ?? `http://127.0.0.1:${srv.port}`;

  // Even though remoteOnlyCwd does NOT exist on the hub, remote host says cwdExists: true -> succeeds!
  const okTurn = await fetch(`${baseUrl}/coding/api/chats/${rChat.chatId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-r13" },
    body: JSON.stringify({ requestId: "req_rcwd_1", text: "Run on remote", wait: true })
  });
  assert.equal(okTurn.status, 200);
  const okJson = await okTurn.json();
  assert.equal(okJson.receipt.status, "completed");
  assert.equal(codexTurns, 1);
  assert.ok(checkedCwds.includes(remoteOnlyCwd), "hosted router must check remote cwd on owning host");

  // When owning host reports cwdExists: false -> refused with cwd_missing!
  remoteDirExists = false;
  const badTurn = await fetch(`${baseUrl}/coding/api/chats/${rChat.chatId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-r13" },
    body: JSON.stringify({ requestId: "req_rcwd_2", text: "Missing remote cwd", wait: true })
  });
  assert.equal(badTurn.status, 200);
  const badJson = await badTurn.json();
  assert.equal(codexTurns, 1, "missing remote cwd must refuse runner dispatch");
  assert.match(String(badJson.receipt.error ?? ""), /Workspace directory no longer exists/i);
});

test("PR #428 round-14 regressions: CodingWriteRouter coalesces concurrent same-requestId retries, and hosted startup automatically drains durable queued turns without replaying in-flight ones", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r14-"));
  const dataDir = path.join(tmp, "hosted-r14");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(() => {
    try { store.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round14", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 14 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_14", mode: "linked_live" },
    provider: "codex"
  });

  // 1. Concurrent sendTurn calls with the same requestId coalesce to a SINGLE runner invocation
  let runnerCalls = 0;
  let releaseRunner;
  const runnerGate = new Promise((r) => { releaseRunner = r; });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r14") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ requestId }) => {
          runnerCalls += 1;
          await runnerGate;
          return { replyText: `single:${requestId}` };
        }
      }
    }
  });
  const pA = router.sendTurn({ chatId: chat.chatId, requestId: "req_coal_14", text: "Hello once" });
  const pB = router.sendTurn({ chatId: chat.chatId, requestId: "req_coal_14", text: "Hello once" });
  await new Promise((r) => setTimeout(r, 25));
  releaseRunner();
  const [rA, rB] = await Promise.all([pA, pB]);
  assert.equal(runnerCalls, 1, "concurrent same-requestId retries must invoke runner strictly once");
  assert.equal(rA.result.replyText, "single:req_coal_14");
  assert.equal(rB.result.replyText, "single:req_coal_14");

  // 2. Hosted startup automatically resumes durable unstarted `queued` turns while marking prior `dispatching` as interrupted_by_restart
  const queuesDir = path.join(dataDir, "coding", "queues");
  fs.mkdirSync(queuesDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(queuesDir, `${chat.chatId}.json`),
    JSON.stringify({
      version: 1,
      chatId: chat.chatId,
      updatedAt: nowIso,
      interruptBlocked: null,
      items: [
        {
          requestId: "req_boot_inflight",
          chatId: chat.chatId,
          text: "Was mid-flight before crash",
          digest: "d1",
          senderDevice: "mac",
          status: "dispatching",
          revision: 2,
          heldBy: null,
          heldUntil: null,
          priority: 0,
          error: null,
          createdAt: nowIso,
          updatedAt: nowIso
        },
        {
          requestId: "req_boot_queued",
          chatId: chat.chatId,
          text: "Safe unstarted message",
          digest: "d2",
          senderDevice: "iphone",
          status: "queued",
          revision: 1,
          heldBy: null,
          heldUntil: null,
          priority: 0,
          error: null,
          createdAt: nowIso,
          updatedAt: nowIso
        }
      ]
    }),
    "utf8"
  );
  await store.close();

  const bootedSent = [];
  const rt = createDurableRuntime({ dataDir, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  const app = createHostedInterface(rt, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir,
    authToken: "tok-r14",
    nodeControlEnabled: false,
    codingRunners: {
      paseo: {
        sendTurn: async ({ requestId }) => {
          bootedSent.push(requestId);
          return { replyText: `booted:${requestId}` };
        }
      }
    }
  });
  t.after(async () => { await app.close?.(); });
  const srv = await app.listen();
  const baseUrl = srv.url ?? `http://127.0.0.1:${srv.port}`;

  // Wait for automatic startup drain WITHOUT making any POST/GET queue request first!
  for (let i = 0; i < 200 && bootedSent.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(bootedSent, ["req_boot_queued"], "hosted startup must auto-drain unstarted queued turns and NEVER replay dispatching turns");
  let qJson = null;
  for (let i = 0; i < 80; i += 1) {
    const qRes = await fetch(`${baseUrl}/coding/api/chats/${chat.chatId}/queue`, {
      headers: { Authorization: "Bearer tok-r14" }
    });
    qJson = await qRes.json();
    if (qJson.items.find((x) => x.requestId === "req_boot_queued")?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(qJson.items.find((x) => x.requestId === "req_boot_inflight").status, "interrupted_by_restart");
  assert.equal(qJson.items.find((x) => x.requestId === "req_boot_queued").status, "completed");
});

test("PR #428 round-15 regressions: approval decision fallback is redacted in persistence & SSE, and hosted Paseo bridge matches importer default serverId", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r15-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Free-form secret passed via `decision` without `answer` is delivered raw to provider but redacted in card, SSE & approvals.json
  const secretKey = "sk-abcdefghijklmnopqrstuvwx";
  const aprDir = path.join(tmp, "aprs-r15");
  const receivedDecisions = [];
  const sseResolved = [];
  const aprStore = new CodingApprovalStore({
    dir: aprDir,
    onEvent: (ev, data) => { if (ev === "coding-approval" && data.op === "resolved") sseResolved.push(data.card); }
  });
  const card = aprStore.raise({
    chatId: "chat_r15",
    kind: "question",
    title: "Enter API key",
    onResolve: async ({ decision }) => { receivedDecisions.push(decision); }
  });
  const res = await aprStore.resolve(card.approvalId, { decision: `key=${secretKey}`, decidedBy: "owner" });
  assert.equal(receivedDecisions[0], `key=${secretKey}`, "provider handler must receive raw decision");
  assert.ok(!String(res.card.decision).includes(secretKey), "returned card.decision must be redacted");
  assert.ok(!String(sseResolved[0].decision).includes(secretKey), "SSE card.decision must be redacted");
  assert.ok(!fs.readFileSync(path.join(aprDir, "approvals.json"), "utf8").includes(secretKey), "approvals.json must not persist raw secret in decision");

  // 2. Hosted Paseo bridge default serverId matches local importer's localIdentity.nodeId so imported chats are routable
  const dataDir = path.join(tmp, "hosted-paseo-r15");
  const paseoHome = path.join(tmp, "paseo-home-r15");
  const workDir = path.join(tmp, "work-r15");
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(paseoHome, "agents", "ag_default_srv.json"),
    JSON.stringify({
      id: "ag_default_srv",
      title: "Default ServerId Agent",
      cwd: workDir,
      provider: "codex",
      status: "running",
      createdAt: "2026-12-03T19:00:00.000Z",
      updatedAt: "2026-12-03T19:00:01.000Z"
    }),
    "utf8"
  );

  const sentPrompts = [];
  const rt = createDurableRuntime({ dataDir, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  const app = createHostedInterface(rt, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir,
    authToken: "tok-r15",
    nodeControlEnabled: false,
    codingImporterOptions: { roots: { paseoHome } },
    codingPaseoUrl: "ws://127.0.0.1:6767/ws",
    codingPaseoClientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        sendPrompt: async (agentId, { prompt }) => {
          sentPrompts.push({ agentId, text: prompt });
          return { replyText: "paseo reply ok" };
        }
      }
    })
  });
  t.after(async () => { await app.close?.(); });
  const srv = await app.listen();
  const baseUrl = srv.url ?? `http://127.0.0.1:${srv.port}`;

  // Import via hosted route (uses localIdentity.nodeId as hostNodeId & default serverId)
  const impRes = await fetch(`${baseUrl}/coding/api/import/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-r15" },
    body: JSON.stringify({ sources: ["paseo"] })
  });
  assert.equal(impRes.status, 200);
  const chatsRes = await fetch(`${baseUrl}/coding/api/chats`, {
    headers: { Authorization: "Bearer tok-r15" }
  });
  const chatsJson = await chatsRes.json();
  const imported = chatsJson.chats.find((c) => c.title === "Default ServerId Agent");
  assert.ok(imported, "expected imported Paseo chat");

  // Replying to the imported chat must match the default hosted PaseoStreamBridge (no 501 runner_unavailable!)
  const repRes = await fetch(`${baseUrl}/coding/api/chats/${imported.chatId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-r15" },
    body: JSON.stringify({ requestId: "req_r15_srv", text: "Hello default bridge", wait: true })
  });
  assert.equal(repRes.status, 200, `expected 200 from default Paseo bridge, got ${repRes.status}`);
  const repJson = await repRes.json();
  assert.equal(repJson.receipt.status, "completed");
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0].agentId, "ag_default_srv");
});

test("PR #428 round-16 regressions: retired-binding approval rejection, post-append failover lease check, O(N) streaming redactor, and cumulative delta excludes held-back PEM", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r16-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round16", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 16 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.old", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.old", role: "primary_writer" }],
    provider: "codex"
  });

  // 1. Predecessor permission card is rejected after failover (both with and without approvalStore passed to failover)
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "aprs-r16") });
  let oldPermCalls = 0;
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        respondToPermissionAndWait: async () => { oldPermCalls += 1; }
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const oldCard = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "old",
    permission: { id: "perm_old_16", kind: "tool", title: "Old tool" }
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r16") });
  // Failover WITHOUT passing approvalStore -> PaseoStreamBridge onResolve STILL rejects retired binding!
  await failoverCodingChat({
    store,
    leaseManager: leases,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "claude",
    parkOldWriter: async () => {},
    createSuccessor: async () => ({ externalRef: "local.new", mode: "linked_live" })
  });
  await assert.rejects(
    () => aprStore.resolve(oldCard.approvalId, { decision: "approve", decidedBy: "owner" }),
    (err) => err.code === "approval_binding_retired" && err.status === 409
  );
  assert.equal(oldPermCalls, 0, "retired predecessor permission RPC must NEVER be called");

  // And failover WITH approvalStore invalidates pending cards immediately!
  const newCard = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "new",
    permission: { id: "perm_new_16", kind: "tool", title: "New tool" }
  });
  await failoverCodingChat({
    store,
    leaseManager: leases,
    approvalStore: aprStore,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "codex",
    parkOldWriter: async () => {},
    createSuccessor: async () => ({ externalRef: "local.third", mode: "linked_live" })
  });
  assert.equal(aprStore.get(newCard.approvalId).status, "expired", "failover must invalidate pending cards for retired binding");

  // 2. Lease lost during async store.appendEvent() inside failoverCodingChat() rejects before binding switch & cleans up successor
  let fakeNow = Date.now();
  const clockLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-clock-16"), defaultTtlMs: 1000, now: () => fakeNow });
  let orphanCleaned = null;
  const origAppend = store.appendEvent.bind(store);
  let seized = false;
  store.appendEvent = async (...args) => {
    const res = await origAppend(...args);
    if (!seized && args[1]?.type === "failover_handoff") {
      seized = true;
      fakeNow += 2500;
      clockLeases.acquire({ chatId: chat.chatId, holderKind: "competing", requestId: "req_competing_16" });
    }
    return res;
  };
  try {
    await assert.rejects(
      () => failoverCodingChat({
        store,
        leaseManager: clockLeases,
        chatId: chat.chatId,
        targetRunner: "paseo",
        targetProvider: "claude",
        parkOldWriter: async () => {},
        createSuccessor: async () => ({ externalRef: "local.orphan_post_append", mode: "linked_live" }),
        cleanupSuccessor: async ({ successorBinding }) => { orphanCleaned = successorBinding.externalRef; }
      }),
      (e) => e.name === "LeaseConflictError" || e.status === 409
    );
  } finally {
    store.appendEvent = origAppend;
  }
  assert.equal(orphanCleaned, "local.orphan_post_append", "successor must be cleaned up when lease is lost during appendEvent");
  assert.equal(store.getChat(chat.chatId).executionBinding.externalRef, "local.third", "stale failover must NOT overwrite binding");

  // 3. StreamingSecretRedactor is linear-time over long streams (10,000 chunks < 1000ms)
  const perfRed = new StreamingSecretRedactor();
  const t0 = Date.now();
  let totalLen = 0;
  for (let i = 0; i < 10_000; i += 1) {
    totalLen += perfRed.push("ordinary text ").length;
  }
  const flPerf = perfRed.flush();
  const elapsed = Date.now() - t0;
  assert.equal(totalLen + flPerf.delta.length, 140_000);
  assert.ok(elapsed < 2000, `expected linear-time streaming redaction (<2000ms for 10k chunks), took ${elapsed}ms`);

  // 4. WriteRouter object deltas with { delta, text } exclude held-back PEM private key body from cumulative text!
  const broadcasted = [];
  const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestsecretbody";
  const pemRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    onEvent: (ev, data) => { if (ev === "coding-event") broadcasted.push(data); },
    runners: {
      paseo: {
        sendTurn: async ({ onDelta }) => {
          const chunk1 = `Intro line.\n-----BEGIN PRIVATE KEY-----\n${pemBody}\n`;
          const chunk2 = "-----END PRIVATE KEY-----\nOutro line.";
          onDelta({ delta: chunk1, text: chunk1 });
          onDelta({ delta: chunk2, text: chunk1 + chunk2 });
          return { replyText: "done" };
        }
      }
    }
  });
  await pemRouter.sendTurn({ chatId: chat.chatId, requestId: "req_pem_cum_16", text: "Show pem" });
  const serialized = JSON.stringify(broadcasted);
  assert.ok(!serialized.includes(pemBody), `held-back PEM private key body must NEVER appear in cumulative delta.text: ${serialized}`);
  assert.match(serialized, /Intro line\./);
  assert.match(serialized, /\[REDACTED:/);
});

test("PR #428 round-17 regressions: long Bearer tail held past holdbackChars, WriteRouter validates fencing before runner dispatch, and failover cleans up successor on appendEvent failure", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r17-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Long Bearer token exceeding holdbackChars (>140 chars) + trailing suffix chunk is completely redacted!
  const longRed = new StreamingSecretRedactor({ holdbackChars: 128 });
  const tailPart = "B".repeat(40);
  const d1 = longRed.push(`Header: Authorization: Bearer ${"A".repeat(140)}`);
  const d2 = longRed.push(`${tailPart} done.`);
  const fl = longRed.flush();
  const combined = d1 + d2 + fl.delta;
  assert.ok(!combined.includes("AAAA"), "long Bearer token prefix must not leak");
  assert.ok(!combined.includes(tailPart), "long Bearer token tail past holdbackChars must not leak");
  assert.match(combined, /done\./);

  const proj = store.upsertProject({ name: "Round17", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Round 17 Chat",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_17", mode: "linked_live" },
    provider: "codex"
  });

  // 2. Lease lost during store.appendEvent() in WriteRouter refuses runner.sendTurn() before any side effects!
  let fakeNow = Date.now();
  const clockLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r17"), defaultTtlMs: 1000, now: () => fakeNow });
  let runnerInvocations = 0;
  const origAppend = store.appendEvent.bind(store);
  let seizedOnce = false;
  store.appendEvent = async (...args) => {
    const res = await origAppend(...args);
    if (!seizedOnce && args[1]?.role === "user") {
      seizedOnce = true;
      fakeNow += 2500;
      clockLeases.acquire({ chatId: chat.chatId, holderKind: "competing", requestId: "req_comp_17" });
    }
    return res;
  };
  try {
    const router = new CodingWriteRouter({
      store,
      leaseManager: clockLeases,
      runners: {
        paseo: {
          sendTurn: async () => {
            runnerInvocations += 1;
            return { replyText: "should never run" };
          }
        }
      }
    });
    await assert.rejects(
      () => router.sendTurn({ chatId: chat.chatId, requestId: "req_stale_17", text: "Do not dispatch" }),
      (e) => e.name === "LeaseConflictError" || e.status === 409
    );
    assert.equal(runnerInvocations, 0, "runner.sendTurn must NOT be invoked when lease expired during appendEvent");
  } finally {
    store.appendEvent = origAppend;
  }

  // 3. Failover cleans up provisioned successor when store.appendEvent() throws ENOSPC!
  const cleanLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-fo17") });
  let cleanedOnEnospc = null;
  store.appendEvent = async () => {
    const err = new Error("ENOSPC: no space left on device");
    err.code = "ENOSPC";
    throw err;
  };
  try {
    await assert.rejects(
      () => failoverCodingChat({
        store,
        leaseManager: cleanLeases,
        chatId: chat.chatId,
        targetRunner: "paseo",
        targetProvider: "claude",
        parkOldWriter: async () => {},
        createSuccessor: async () => ({ externalRef: "local.succ_enospc", mode: "linked_live" }),
        cleanupSuccessor: async ({ successorBinding }) => { cleanedOnEnospc = successorBinding.externalRef; }
      }),
      /ENOSPC/
    );
  } finally {
    store.appendEvent = origAppend;
  }
  assert.equal(cleanedOnEnospc, "local.succ_enospc", "failover must clean up provisioned successor when handoff appendEvent fails");
});

test("PR #428 round-18 regressions: split assignment name redaction, secret-file diff exclusion, queue save rollback, and successor early-frame buffering", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r18-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. StreamingSecretRedactor retains assignment-name context when split before `=` (and even mid-name!)
  const sr1 = new StreamingSecretRedactor();
  const s1a = sr1.push("SERVICE_TOKEN");
  const s1b = sr1.push("=opaquecredential123456789 ");
  const s1f = sr1.flush();
  const out1 = s1a + s1b + s1f.delta;
  assert.ok(!out1.includes("opaquecredential123456789"), `split assignment value must be redacted, got: ${out1}`);

  const sr2 = new StreamingSecretRedactor();
  const s2a = sr2.push("prefix SERVICE_TOK");
  const s2b = sr2.push("EN=otheropaque9876543210 done.");
  const s2f = sr2.flush();
  const out2 = s2a + s2b + s2f.delta;
  assert.ok(!out2.includes("otheropaque9876543210"), `mid-word split assignment must be redacted, got: ${out2}`);
  assert.match(out2, /done\./);

  // 2. readWorktreeDiff excludes known credential files (auth.json) from patch bodies while keeping normal files!
  const repoDir = path.join(tmp, "secret-diff-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "auth.json"), JSON.stringify({ refresh_token: "old_refresh_val_18" }, null, 2));
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "auth.json"), JSON.stringify({ refresh_token: "new_refresh_secret_18" }, null, 2));
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const v = 2;\n");

  const diffRes = await readWorktreeDiff({ cwd: repoDir });
  assert.equal(diffRes.ok, true);
  assert.ok(!diffRes.diff.includes("old_refresh_val_18"), "old credential in auth.json must not appear in diff");
  assert.ok(!diffRes.diff.includes("new_refresh_secret_18"), "new credential in auth.json must not appear in diff");
  assert.match(diffRes.diff, /export const v = 2;/, "non-secret file diff must remain intact");
  assert.ok(diffRes.excludedSecretFiles?.includes("auth.json"));

  // 3. CodingChatQueue.enqueue rolls back in-memory insertion when _save() throws!
  const dispatched = [];
  const queue = new CodingChatQueue({
    dir: path.join(tmp, "queue-r18"),
    writeRouter: {
      sendTurn: async ({ requestId }) => {
        dispatched.push(requestId);
        return { ok: true };
      }
    }
  });
  const origSave = queue._save.bind(queue);
  let failOnce = true;
  queue._save = (cid) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("ENOSPC_queue_save");
    }
    return origSave(cid);
  };
  assert.throws(
    () => queue.enqueue("chat_q18", { requestId: "req_failed_save", text: "must roll back" }),
    /ENOSPC_queue_save/
  );
  assert.equal(queue.list("chat_q18").length, 0, "failed enqueue must not leave rejected item in memory");
  queue.enqueue("chat_q18", { requestId: "req_good_save", text: "should run" });
  await queue.drain("chat_q18");
  assert.deepEqual(dispatched, ["req_good_save"], "draining must execute only accepted submissions");

  // 4. PaseoStreamBridge buffers & replays early successor permission_request emitted during failover appendEvent!
  const proj = store.upsertProject({ name: "FailoverBuf", rootPath: repoDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Early Successor Event",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_old_18", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_old_18", role: "primary_writer" }]
  });
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-r18") });
  let streamListener = null;
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      onStream: (cb) => { streamListener = cb; return () => { streamListener = null; }; },
      agents: {
        interrupt: async () => {},
        create: async () => ({ id: "ag_new_18" })
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r18") });
  const origAppend = store.appendEvent.bind(store);
  store.appendEvent = async (cid, ev, opts) => {
    // Emit a successor permission_request frame BEFORE linkProvenance has installed `local.ag_new_18`!
    await bridge.handleStreamFrame({
      type: "permission_request",
      agentId: "ag_new_18",
      permission: { id: "perm_early_18", title: "Approve early successor tool", command: "npm test" }
    });
    return origAppend(cid, ev, opts);
  };
  try {
    const fo = await failoverCodingChat({
      store,
      leaseManager: leases,
      approvalStore: aprStore,
      chatId: chat.chatId,
      targetRunner: "paseo",
      targetProvider: "claude",
      ...bridge.createFailoverCallbacks()
    });
    assert.equal(fo.ok, true);
  } finally {
    store.appendEvent = origAppend;
  }
  const pendingCards = aprStore.list({ chatId: chat.chatId, status: "pending" });
  assert.equal(pendingCards.length, 1, "early successor permission_request must be buffered and replayed into an actionable card");
  assert.equal(pendingCards[0].approvalId, "apr_paseo_perm_early_18");
});

test("PR #428 round-19 regressions: WriteRouter redacts public runner result and hosted approval facade forwards invalidateForChat during failover", async (t) => {
  const { createCodingRoute } = await import("../src/coding/routes.js");
  const { createHostedInterface } = await import("../src/hosted-interface.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r19-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Direct `/reply` (writeRouter without chatQueue) redacts secrets in returned runner result!
  const proj = store.upsertProject({ name: "RedactReply", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Redact Result",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_red19", mode: "linked_live" }
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r19") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async () => ({
          replyText: "Key is sk-proj-1234567890abcdefghijklmnop done",
          apiKey: "raw_secret_field_19"
        })
      }
    }
  });
  const route = createCodingRoute({ store, leaseManager: leases, writeRouter: router });
  const replyRes = await route(
    "POST",
    `/coding/api/chats/${chat.chatId}/reply`,
    new URL(`http://x/coding/api/chats/${chat.chatId}/reply`),
    async () => ({ text: "hi", requestId: "req_red_19" })
  );
  assert.equal(replyRes.status, 200);
  const serializedRes = JSON.stringify(replyRes.body);
  assert.ok(!serializedRes.includes("sk-proj-1234567890"), `raw key must not leak in HTTP /reply response: ${serializedRes}`);
  assert.ok(!serializedRes.includes("raw_secret_field_19"), `secret field must be stripped from HTTP /reply response: ${serializedRes}`);
  assert.match(serializedRes, /\[REDACTED:/);

  // 2. Hosted failover invalidates predecessor approval cards through the hosted approvalStore facade!
  const hostedDataDir = path.join(tmp, "hosted-r19");
  const paseoHome = path.join(tmp, "paseo-r19");
  fs.mkdirSync(path.join(paseoHome, "agents", "ag_old_hosted_19"), { recursive: true });
  fs.writeFileSync(
    path.join(paseoHome, "agents", "ag_old_hosted_19", "state.json"),
    JSON.stringify({
      id: "ag_old_hosted_19",
      title: "Hosted Failover Card Invalidation",
      provider: "codex",
      cwd: tmp,
      status: "running",
      createdAt: "2026-12-03T19:00:00.000Z",
      updatedAt: "2026-12-03T19:00:01.000Z"
    }),
    "utf8"
  );

  let hostedStreamCb = null;
  const hostedRuntime = { tools: { register() {}, unregister() {} } };
  const app = createHostedInterface(hostedRuntime, {
    port: 0,
    host: "127.0.0.1",
    tickerMs: 0,
    dataDir: hostedDataDir,
    authToken: "tok_r19",
    nodeControlEnabled: false,
    codingImporterOptions: { roots: { paseoHome } },
    codingPaseoUrl: "ws://127.0.0.1:6767/ws",
    codingPaseoClientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      onStream: (cb) => { hostedStreamCb = cb; return () => { hostedStreamCb = null; }; },
      agents: {
        interrupt: async () => {},
        create: async () => ({ id: "ag_succ_hosted_19" })
      }
    })
  });
  const { port } = await app.listen();
  t.after(() => app.close());

  const impRes = await fetch(`http://127.0.0.1:${port}/coding/api/import/run`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok_r19" },
    body: JSON.stringify({ sources: ["paseo"] })
  });
  assert.equal(impRes.status, 200);
  const chatsBody = await (await fetch(`http://127.0.0.1:${port}/coding/api/chats`, {
    headers: { authorization: "Bearer tok_r19" }
  })).json();
  const hChat = chatsBody.chats.find((c) => c.title === "Hosted Failover Card Invalidation");
  assert.ok(hChat, "expected imported Paseo chat");

  assert.equal(typeof hostedStreamCb, "function", "hosted Paseo bridge must connect on listen()");
  hostedStreamCb({
    type: "permission_request",
    agentId: "ag_old_hosted_19",
    permission: { id: "perm_old_hosted_19", title: "Stale predecessor approval", command: "ls" }
  });
  await new Promise((r) => setTimeout(r, 40));

  const beforeResp = await fetch(`http://127.0.0.1:${port}/coding/api/approvals?status=pending`, {
    headers: { authorization: "Bearer tok_r19" }
  });
  const beforeBody = await beforeResp.json();
  assert.equal(beforeBody.approvals.length, 1, "predecessor approval card must be pending before failover");

  const foResp = await fetch(`http://127.0.0.1:${port}/coding/api/chats/${hChat.chatId}/failover`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok_r19" },
    body: JSON.stringify({ targetRunner: "paseo", targetProvider: "claude" })
  });
  assert.equal(foResp.status, 200);
  const afterResp = await fetch(`http://127.0.0.1:${port}/coding/api/approvals?status=pending`, {
    headers: { authorization: "Bearer tok_r19" }
  });
  const afterBody = await afterResp.json();
  assert.equal(afterBody.approvals.length, 0, "hosted failover must invalidate predecessor pending approval cards via approvalStore facade");
});

test("PR #428 round-20 regressions: complete PEM without trailing whitespace is not split and buzzkit webhook URLs retain context across chunks", async () => {
  // 1. Single push containing complete PEM with NO trailing whitespace never leaks raw key body!
  const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCsyntheticpem20";
  const pemRed = new StreamingSecretRedactor();
  const dPem = pemRed.push(`Intro\n-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`);
  const fPem = pemRed.flush();
  assert.ok(!dPem.includes(pemBody), `push() must never split complete PEM and leak key body: ${dPem}`);
  assert.ok(!fPem.delta.includes(pemBody), `flush() must redact complete PEM: ${fPem.delta}`);
  assert.match(dPem + fPem.delta, /\[REDACTED:PRIVATE_KEY\]/);

  // 2. Webhook URL split across `https://ping.buzzkit.dev/` and secret suffix is completely redacted!
  const whRed = new StreamingSecretRedactor();
  const w1 = whRed.push("Notify https://ping.buzzkit.dev/");
  const w2 = whRed.push("opaque-webhook-secret-20 done.");
  const wf = whRed.flush();
  const whOut = w1 + w2 + wf.delta;
  assert.ok(!whOut.includes("opaque-webhook-secret-20"), `split buzzkit webhook secret must be redacted: ${whOut}`);
  assert.match(whOut, /https:\/\/ping\.buzzkit\.dev\/\[redacted\]/);
});

test("PR #428 round-21 regressions: retired binding permission frames are ignored and updateChat failure cleans up failover successor", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r21-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "RetiredPerm21", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Retired Frame Test",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_old_21", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_old_21", role: "primary_writer" }]
  });
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-21") });
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      onStream: () => () => {},
      agents: {
        interrupt: async () => {},
        create: async () => ({ id: "ag_new_21" })
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  // 1. Failover to ag_new_21, then deliver a delayed permission_request from retired ag_old_21 -> MUST be ignored!
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-21") });
  await failoverCodingChat({
    store,
    leaseManager: leases,
    approvalStore: aprStore,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "claude",
    ...bridge.createFailoverCallbacks()
  });
  const lateRes = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_old_21",
    permission: { id: "perm_late_old_21", title: "Late retired prompt", command: "ls" }
  });
  assert.equal(lateRes?.handled, "ignored_retired_binding");
  assert.equal(aprStore.list({ chatId: chat.chatId, status: "pending" }).length, 0, "delayed frame from retired binding must not recreate a pending approval card");

  // 2. If store.updateChat() throws during failover binding persistence, cleanupSuccessor is invoked!
  let cleanedRef = null;
  const origUpdate = store.updateChat.bind(store);
  store.updateChat = () => {
    const err = new Error("ENOSPC_updateChat_21");
    err.code = "ENOSPC";
    throw err;
  };
  try {
    await assert.rejects(
      () => failoverCodingChat({
        store,
        leaseManager: leases,
        approvalStore: aprStore,
        chatId: chat.chatId,
        targetRunner: "paseo",
        targetProvider: "codex",
        parkOldWriter: async () => {},
        createSuccessor: async () => ({ externalRef: "local.ag_orphan_21", mode: "linked_live" }),
        cleanupSuccessor: async ({ successorBinding }) => { cleanedRef = successorBinding.externalRef; }
      }),
      /ENOSPC_updateChat_21/
    );
  } finally {
    store.updateChat = origUpdate;
  }
  assert.equal(cleanedRef, "local.ag_orphan_21", "failover must clean up successor if store.updateChat() fails");
});

test("PR #428 round-22 regressions: queue holdForEdit, edit, remove, and sendNow roll back in-memory state when persistence fails", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r22-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dispatchedTexts = [];
  const queue = new CodingChatQueue({
    dir: path.join(tmp, "queue-r22"),
    writeRouter: {
      sendTurn: async ({ text }) => {
        dispatchedTexts.push(text);
        return { ok: true };
      }
    }
  });
  queue.enqueue("chat_r22", { requestId: "req_1", text: "original accepted message" });
  queue.holdForEdit("chat_r22", "req_1", { editorDevice: "mac" });
  const beforeEdit = queue.list("chat_r22")[0];
  assert.equal(beforeEdit.status, "editing");
  assert.equal(beforeEdit.text, "original accepted message");

  const origSave = queue._save.bind(queue);
  queue._save = () => { throw new Error("ENOSPC_edit_22"); };
  assert.throws(
    () => queue.edit("chat_r22", "req_1", { text: "rejected replacement text", expectedRevision: beforeEdit.revision }),
    /ENOSPC_edit_22/
  );
  assert.throws(
    () => queue.remove("chat_r22", "req_1", { expectedRevision: beforeEdit.revision }),
    /ENOSPC_edit_22/
  );
  await assert.rejects(
    () => queue.sendNow("chat_r22", "req_1"),
    /ENOSPC_edit_22/
  );
  queue._save = origSave;

  const afterFailedOps = queue.list("chat_r22")[0];
  assert.equal(afterFailedOps.text, "original accepted message", "failed edit must roll back text");
  assert.equal(afterFailedOps.status, "editing", "failed edit/remove/sendNow must preserve editing hold");
  assert.equal(afterFailedOps.revision, beforeEdit.revision, "failed save must restore revision");

  // Releasing via sendNow after storage recovers dispatches ONLY the original accepted message!
  await queue.sendNow("chat_r22", "req_1");
  await queue.drain("chat_r22");
  assert.deepEqual(dispatchedTexts, ["original accepted message"]);
});

test("PR #428 round-23 regressions: subdirectory non-ASCII secret diffs excluded, Paseo SDK agents.ref(id).send used, and queue edit preserves submissionDigest", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r23-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. readWorktreeDiff() called from a non-ASCII repo subdirectory excludes tracked auth.json!
  const repoDir = path.join(tmp, "sub-secret-repo");
  const subDir = path.join(repoDir, "配置");
  fs.mkdirSync(subDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(subDir, "auth.json"), JSON.stringify({ refresh_token: "old_sub_secret_23" }));
  fs.writeFileSync(path.join(subDir, "note.txt"), "before\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  fs.writeFileSync(path.join(subDir, "auth.json"), JSON.stringify({ refresh_token: "new_sub_secret_23" }));
  fs.writeFileSync(path.join(subDir, "note.txt"), "after\n");

  const diffRes = await readWorktreeDiff({ cwd: subDir });
  assert.equal(diffRes.ok, true);
  assert.ok(!diffRes.diff.includes("old_sub_secret_23"), `old secret leaked from subdir diff: ${diffRes.diff}`);
  assert.ok(!diffRes.diff.includes("new_sub_secret_23"), `new secret leaked from subdir diff: ${diffRes.diff}`);
  assert.match(diffRes.diff, /\+after/);

  // 2. PaseoStreamBridge delivers turns & permissions via @getpaseo/client@0.18.1 `agents.ref(id).send()` & `respondToPermission()`!
  const proj = store.upsertProject({ name: "PaseoSdk23", rootPath: repoDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Paseo SDK 0.18.1 Handle",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_sdk_23", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_sdk_23", role: "primary_writer" }]
  });
  const sdkCalls = [];
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-23") });
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: (id) => ({
          send: async (text, opts) => { sdkCalls.push({ op: "send", id, text, opts }); },
          respondToPermission: async (payload) => { sdkCalls.push({ op: "perm", id, payload }); }
        })
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const runner = bridge.asWriteRunner();
  await runner.sendTurn({ chat, requestId: "req_sdk_23", text: "Hello pinned SDK", activeTurnBehavior: "queue" });
  assert.equal(sdkCalls.length, 1);
  assert.equal(sdkCalls[0].op, "send");
  assert.equal(sdkCalls[0].id, "ag_sdk_23");
  assert.equal(sdkCalls[0].text, "Hello pinned SDK");
  assert.equal(sdkCalls[0].opts.messageId, "req_sdk_23");
  assert.equal(sdkCalls[0].opts.activeTurnBehavior, "queue");

  await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_sdk_23",
    permission: { id: "perm_sdk_23", title: "Allow SDK tool" }
  });
  await aprStore.resolve("apr_paseo_perm_sdk_23", { decision: "approve", decidedBy: "mac" });
  assert.equal(sdkCalls.length, 2);
  assert.equal(sdkCalls[1].op, "perm");
  assert.equal(sdkCalls[1].payload.requestId, "perm_sdk_23");

  // 3. Queue edit preserves original submissionDigest so retrying original POST with same requestId dedupes (not 409)!
  const queue = new CodingChatQueue({
    dir: path.join(tmp, "queue-r23"),
    writeRouter: { sendTurn: async () => ({ ok: true }) }
  });
  const enq1 = queue.enqueue("chat_r23", { requestId: "req_idem_23", text: "Original Text A" });
  queue.edit("chat_r23", "req_idem_23", { text: "Edited Text B", expectedRevision: enq1.receipt.revision });
  const retryA = queue.enqueue("chat_r23", { requestId: "req_idem_23", text: "Original Text A" });
  assert.equal(retryA.deduped, true, "retrying original submission A after edit to B must return existing receipt");
  assert.equal(retryA.receipt.text, "Edited Text B");
  assert.throws(
    () => queue.enqueue("chat_r23", { requestId: "req_idem_23", text: "Edited Text B" }),
    (err) => err.code === "request_id_conflict" && err.status === 409
  );
});

test("PR #428 round-24 regressions: pinned @getpaseo/client@0.18.1 timeline/agent/permission subscriptions and reload/archive stop operations", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r24-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "PaseoSdk24", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Pinned SDK Subscriptions & Reload",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_sdk_24", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_sdk_24", role: "primary_writer" }]
  });

  // Strict @getpaseo/client@0.18.1 surface: NO onStream, NO sendPrompt, NO agents.interrupt!
  const timelineHandlers = new Map();
  const agentUpdateHandlers = new Set();
  const observedEventHandlers = new Set();
  const sdkOps = [];
  let reloadReturnsStatus = "idle";
  let releasedSubs = 0;

  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-24") });
  const emitted = [];
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    onEvent: (ev, payload) => emitted.push({ ev, payload }),
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      observeEvents: (events) => {
        sdkOps.push({ op: "observeEvents", events });
        return {
          ready: Promise.resolve(),
          subscribe: ({ update }) => {
            observedEventHandlers.add(update);
            return () => observedEventHandlers.delete(update);
          },
          release: async () => { releasedSubs += 1; }
        };
      },
      agents: {
        list: async (opts) => {
          sdkOps.push({ op: "list", opts });
          return {
            entries: [{ agent: { id: "ag_sdk_24", status: "running", pendingPermissions: [] } }],
            subscription: { release: async () => { releasedSubs += 1; } }
          };
        },
        subscribe: (handler) => {
          agentUpdateHandlers.add(handler);
          return () => agentUpdateHandlers.delete(handler);
        },
        create: async (opts) => {
          sdkOps.push({ op: "create", opts });
          return { id: "ag_sdk_24_succ" };
        },
        ref: (id) => ({
          send: async (text, opts) => { sdkOps.push({ op: "send", id, text, opts }); },
          reload: async () => {
            sdkOps.push({ op: "reload", id });
            return { agent: { id, status: reloadReturnsStatus }, project: null };
          },
          archive: async () => {
            sdkOps.push({ op: "archive", id });
            return { archivedAt: new Date().toISOString() };
          },
          respondToPermission: async (payload) => { sdkOps.push({ op: "perm", id, payload }); },
          timeline: {
            subscribe: (handler) => {
              timelineHandlers.set(id, handler);
              const unsub = () => { timelineHandlers.delete(id); };
              unsub.ready = Promise.resolve();
              unsub.subscriptionId = `sub_${id}`;
              unsub.release = async () => { timelineHandlers.delete(id); releasedSubs += 1; };
              return unsub;
            }
          }
        })
      }
    })
  });

  await bridge.connect();
  assert.ok(timelineHandlers.has("ag_sdk_24"), "connect must subscribe to bound agent timeline via agents.ref(id).timeline.subscribe");

  // 1. Live timeline assistant_message + permission_requested translate into canonical store & approvals
  timelineHandlers.get("ag_sdk_24")({
    agentId: "ag_sdk_24",
    seq: 77,
    timestamp: "2026-12-04T00:30:00.000Z",
    event: {
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", text: "Live reply from pinned SDK timeline" }
    }
  });
  // Also deliver permission via observeEvents("agent_permission_request")
  for (const fn of observedEventHandlers) {
    fn({
      type: "agent_permission_request",
      payload: {
        agentId: "ag_sdk_24",
        request: { id: "perm_obs_24", kind: "tool", title: "Run npm test", command: "npm test" }
      }
    });
  }
  await new Promise((r) => setTimeout(r, 40));

  const events = store.readAllEvents(chat.chatId);
  assert.ok(
    events.some((e) => e.role === "assistant" && e.text === "Live reply from pinned SDK timeline" && e.sourceEventKey === "paseo:local.ag_sdk_24:seq:77"),
    "pinned SDK timeline assistant_message must persist to CodingStore with stable seq key"
  );
  const pendingCards = aprStore.list({ chatId: chat.chatId, status: "pending" });
  assert.ok(pendingCards.some((c) => c.approvalId === "apr_paseo_perm_obs_24"), "observeEvents agent_permission_request must raise approval card");

  // 2. Send Now interruptTurn uses agents.ref(id).reload() and fails if agent stays running
  const runner = bridge.asWriteRunner();
  await runner.interruptTurn({ chat });
  assert.ok(sdkOps.some((o) => o.op === "reload" && o.id === "ag_sdk_24"), "interruptTurn must call handle.reload()");
  reloadReturnsStatus = "running";
  await assert.rejects(() => runner.interruptTurn({ chat }), /remained 'running'/);
  reloadReturnsStatus = "idle";

  // 3. Failover parkOldWriter uses handle.reload(), createSuccessor subscribes successor timeline,
  //    and cleanupSuccessor archives orphan via handle.archive()!
  const callbacks = bridge.createFailoverCallbacks();
  await callbacks.parkOldWriter({ chat, oldBinding: chat.executionBinding });
  const succ = await callbacks.createSuccessor({
    chat,
    targetRunner: "paseo",
    targetProvider: "claude",
    targetModel: "sonnet",
    hostNodeId: "local",
    brief: "Continue task"
  });
  assert.equal(succ.externalRef, "local.ag_sdk_24_succ");
  assert.ok(timelineHandlers.has("ag_sdk_24_succ"), "createSuccessor must subscribe to successor timeline");

  await callbacks.cleanupSuccessor({ chat, successorBinding: { runner: "paseo", hostNodeId: "local", externalRef: succ.externalRef } });
  assert.ok(sdkOps.some((o) => o.op === "archive" && o.id === "ag_sdk_24_succ"), "cleanupSuccessor must archive orphan via handle.archive()");
  assert.ok(!timelineHandlers.has("ag_sdk_24_succ"), "cleanupSuccessor must release orphan timeline subscription");

  await bridge.close();
  assert.ok(releasedSubs >= 3, "close must release observeEvents, agents list, and timeline subscriptions");
});

test("PR #428 round-25 regression: authoritative Paseo permission snapshots, permission_resolved events, and reload expire disappeared approval cards", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r25-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "PaseoReconcile25", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Reconcile Disappeared Permissions",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_rec_25", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_rec_25", role: "primary_writer" }]
  });

  const agentUpdateHandlers = new Set();
  const observedEventHandlers = new Set();
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-25") });
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      observeEvents: () => ({
        ready: Promise.resolve(),
        subscribe: ({ update }) => {
          observedEventHandlers.add(update);
          return () => observedEventHandlers.delete(update);
        },
        release: async () => {}
      }),
      agents: {
        list: async () => ({
          entries: [{
            agent: {
              id: "ag_rec_25",
              status: "running",
              pendingPermissions: [{ id: "perm_snap_1", kind: "tool", title: "Approve snap 1" }]
            }
          }],
          subscription: { release: async () => {} }
        }),
        subscribe: (handler) => {
          agentUpdateHandlers.add(handler);
          return () => agentUpdateHandlers.delete(handler);
        },
        ref: (id) => ({
          reload: async () => ({ agent: { id, status: "idle", pendingPermissions: [] }, project: null }),
          respondToPermission: async () => {},
          timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} }) }
        })
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aprStore.list({ chatId: chat.chatId, status: "pending" }).length, 1);

  // 1. Authoritative snapshot with pendingPermissions: [] expires the disappeared card!
  for (const fn of agentUpdateHandlers) {
    fn({ kind: "upsert", agent: { id: "ag_rec_25", status: "running", pendingPermissions: [] } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aprStore.list({ chatId: chat.chatId, status: "pending" }).length, 0, "snapshot with empty pendingPermissions must expire stale card");
  assert.equal(aprStore.get("apr_paseo_perm_snap_1")?.status, "expired");

  // 2. Live agent_permission_resolved event expires that specific approval card!
  for (const fn of observedEventHandlers) {
    fn({ type: "agent_permission_request", payload: { agentId: "ag_rec_25", request: { id: "perm_ev_2", kind: "tool", title: "Approve ev 2" } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aprStore.get("apr_paseo_perm_ev_2")?.status, "pending");
  for (const fn of observedEventHandlers) {
    fn({ type: "agent_permission_resolved", payload: { agentId: "ag_rec_25", requestId: "perm_ev_2", resolution: { behavior: "allow" } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aprStore.get("apr_paseo_perm_ev_2")?.status, "expired");

  // 3. Reload returning pendingPermissions: [] expires pending approval cleared by reload!
  for (const fn of observedEventHandlers) {
    fn({ type: "agent_permission_request", payload: { agentId: "ag_rec_25", request: { id: "perm_rel_3", kind: "tool", title: "Approve reload 3" } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aprStore.get("apr_paseo_perm_rel_3")?.status, "pending");
  await bridge.asWriteRunner().interruptTurn({ chat });
  assert.equal(aprStore.get("apr_paseo_perm_rel_3")?.status, "expired", "reload returning empty pendingPermissions must expire stale card");
});

test("PR #428 round-26 regressions: bounded compacted terminal queue broadcasts and Paseo sendTurn waits for provider completion", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r26-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. 30 completed 40KB turns stay bounded in persisted file & broadcasts, while evicted requestIds preserve idempotency!
  const broadcasts = [];
  const qDir = path.join(tmp, "queue-r26");
  const bigQueue = new CodingChatQueue({
    dir: qDir,
    writeRouter: { sendTurn: async () => ({ ok: true }) },
    onChange: (ev) => broadcasts.push(JSON.stringify(ev).length)
  });
  t.after(() => bigQueue.close());
  const bigBody = "X".repeat(40_000);
  for (let i = 0; i < 30; i += 1) {
    bigQueue.enqueue("chat_big_26", { requestId: `req_big_${i}`, text: `Turn ${i}: ${bigBody}` });
    await bigQueue.drain("chat_big_26");
  }
  broadcasts.length = 0;
  bigQueue.enqueue("chat_big_26", { requestId: "req_short_final", text: "Short follow-up" });
  await bigQueue.drain("chat_big_26");
  const maxBroadcastBytes = Math.max(...broadcasts);
  assert.ok(maxBroadcastBytes < 20_000, `routine queue broadcast must stay compact, got ${maxBroadcastBytes} bytes`);
  const listed = bigQueue.list("chat_big_26");
  assert.ok(listed.length <= 20, `terminal receipts in list must be bounded to <= 20, got ${listed.length}`);
  const queueFileBytes = fs.statSync(path.join(qDir, "chat_big_26.json")).size;
  assert.ok(queueFileBytes < 40_000, `persisted queue file must stay compact, got ${queueFileBytes} bytes`);
  // Evicted requestId req_big_0 still honors idempotency & 409 conflict!
  const dupOld = bigQueue.enqueue("chat_big_26", { requestId: "req_big_0", text: `Turn 0: ${bigBody}` });
  assert.equal(dupOld.deduped, true, "evicted terminal requestId must still dedupe matching submission");
  assert.throws(
    () => bigQueue.enqueue("chat_big_26", { requestId: "req_big_0", text: "Different text" }),
    (err) => err.code === "request_id_conflict" && err.status === 409
  );

  // 2. Void-returning handle.send() keeps CodingChatQueue turn dispatching until turn_completed,
  //    leaving 2nd queued turn editable and propagating turn_failed as failed_recoverable!
  const proj = store.upsertProject({ name: "PaseoWait26", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Await Paseo Turn Completion",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_wait_26", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_wait_26", role: "primary_writer" }]
  });
  const timelineHandlers = new Map();
  const sentTexts = [];
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-26") });
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: (id) => ({
          send: async (text) => { sentTexts.push(text); },
          timeline: {
            subscribe: (handler) => {
              timelineHandlers.set(id, handler);
              return Object.assign(() => { timelineHandlers.delete(id); }, { ready: Promise.resolve(), release: async () => {} });
            }
          }
        })
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-26") });
  const router = new CodingWriteRouter({ store, leaseManager: leases, runners: { paseo: bridge.asWriteRunner() } });
  const queue = new CodingChatQueue({ dir: path.join(tmp, "queue-wait-26"), writeRouter: router });
  t.after(() => queue.close());

  queue.enqueue(chat.chatId, { requestId: "req_w1", text: "First live turn" });
  const enq2 = queue.enqueue(chat.chatId, { requestId: "req_w2", text: "Second editable turn" });
  const drainPromise = queue.drain(chat.chatId);
  await new Promise((r) => setTimeout(r, 40));

  // Turn 1 must still be dispatching; Turn 2 must still be queued and editable!
  assert.deepEqual(sentTexts, ["First live turn"], "second turn must NOT be dispatched while first Paseo turn is still running");
  const mid = queue.list(chat.chatId);
  assert.equal(mid.find((i) => i.requestId === "req_w1")?.status, "dispatching");
  assert.equal(mid.find((i) => i.requestId === "req_w2")?.status, "queued");

  const edited = queue.edit(chat.chatId, "req_w2", { text: "Second EDITED turn", expectedRevision: enq2.receipt.revision });
  assert.equal(edited.text, "Second EDITED turn");

  // Unrelated predecessor turn_completed / turn_started must NOT prematurely settle req_w1!
  timelineHandlers.get("ag_wait_26")({
    agentId: "ag_wait_26",
    event: { type: "turn_started", provider: "codex", turnId: "t_prior" }
  });
  timelineHandlers.get("ag_wait_26")({
    agentId: "ag_wait_26",
    event: { type: "turn_completed", provider: "codex", turnId: "t_prior" }
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(sentTexts, ["First live turn"], "unrelated predecessor turn_completed must NOT settle uncorrelated waiter");
  assert.equal(queue.list(chat.chatId).find((i) => i.requestId === "req_w1")?.status, "dispatching");

  // Correlate req_w1 via user_message timeline entry, then complete turn 1 -> turn 2 dispatches with edited text
  timelineHandlers.get("ag_wait_26")({
    agentId: "ag_wait_26",
    event: { type: "timeline", provider: "codex", turnId: "t_1", item: { type: "user_message", clientMessageId: "req_w1", text: "First live turn" } }
  });
  timelineHandlers.get("ag_wait_26")({
    agentId: "ag_wait_26",
    event: { type: "turn_completed", provider: "codex", turnId: "t_1" }
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sentTexts, ["First live turn", "Second EDITED turn"]);

  // Correlate req_w2 and fail turn 2 via turn_failed -> queue marks req_w2 failed_recoverable
  timelineHandlers.get("ag_wait_26")({
    agentId: "ag_wait_26",
    event: { type: "timeline", provider: "codex", turnId: "t_2", item: { type: "user_message", clientMessageId: "req_w2", text: "Second EDITED turn" } }
  });
  timelineHandlers.get("ag_wait_26")({
    agentId: "ag_wait_26",
    event: { type: "turn_failed", provider: "codex", turnId: "t_2", error: "provider_quota_exceeded" }
  });
  await drainPromise;
  const finalItems = queue.list(chat.chatId);
  assert.equal(finalItems.find((i) => i.requestId === "req_w1")?.status, "completed");
  assert.equal(finalItems.find((i) => i.requestId === "req_w2")?.status, "failed_recoverable");
  assert.match(String(finalItems.find((i) => i.requestId === "req_w2")?.error ?? ""), /provider_quota_exceeded/);

  // 3. Aborting while timeline subscription readiness is pending must NOT call handle.send()!
  let sendCalledAfterAbort = 0;
  let releaseReady;
  const readyPromise = new Promise((r) => { releaseReady = r; });
  const abortBridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: () => ({
          send: async () => { sendCalledAfterAbort += 1; },
          timeline: {
            subscribe: () => Object.assign(() => {}, { ready: readyPromise, release: async () => {} })
          }
        })
      }
    })
  });
  const abortChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Abort During Readiness",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_abort_26", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_abort_26", role: "primary_writer" }]
  });
  // Connect without waiting on abortChat (connect first, then subscribe lazily in sendTurn)
  abortBridge.store = { ...store, listChats: () => [] };
  await abortBridge.connect();
  t.after(() => abortBridge.close());
  const ac = new AbortController();
  const sendPromise = abortBridge.asWriteRunner().sendTurn({ chat: abortChat, requestId: "req_ab_26", text: "Should never send", signal: ac.signal });
  await new Promise((r) => setTimeout(r, 15));
  ac.abort();
  releaseReady();
  await assert.rejects(() => sendPromise, (err) => err?.name === "AbortError");
  assert.equal(sendCalledAfterAbort, 0, "abort during subscription readiness must prevent handle.send()");
});

test("PR #428 round-27 regressions: live Paseo native user_message persists (deduping write-router echoes) and lease acquire rolls back on save failure", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r27-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Native Paseo timeline user_message persists into canonical CodingStore, while write-router echoes dedupe!
  const proj = store.upsertProject({ name: "NativeUser27", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Native Paseo User Messages",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_user_27", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_user_27", role: "primary_writer" }]
  });
  // Pre-record an OpenAGI write-router user turn (e.g. 20s earlier)
  await store.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "OpenAGI submitted instruction",
    executedBy: "linked_live:paseo",
    sourceEventKey: `openagi:${chat.chatId}:req_oai_27:user`,
    ts: "2026-12-04T01:50:00.000Z"
  });

  const timelineHandlers = new Map();
  const aprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-27") });
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: aprStore,
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: (id) => ({
          timeline: {
            subscribe: (handler) => {
              timelineHandlers.set(id, handler);
              return Object.assign(() => { timelineHandlers.delete(id); }, { ready: Promise.resolve(), release: async () => {} });
            }
          }
        })
      }
    })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  // Echo of OpenAGI write-router turn 20s later must NOT duplicate
  timelineHandlers.get("ag_user_27")({
    agentId: "ag_user_27",
    seq: 10,
    timestamp: "2026-12-04T01:50:20.000Z",
    event: { type: "timeline", provider: "codex", item: { type: "user_message", clientMessageId: "req_oai_27", text: "OpenAGI submitted instruction" } }
  });
  // Native Paseo client user prompt + assistant reply must BOTH persist!
  timelineHandlers.get("ag_user_27")({
    agentId: "ag_user_27",
    seq: 11,
    timestamp: "2026-12-04T01:51:00.000Z",
    event: { type: "timeline", provider: "codex", item: { type: "user_message", messageId: "native_u_27", text: "Native Paseo follow-up prompt" } }
  });
  timelineHandlers.get("ag_user_27")({
    agentId: "ag_user_27",
    seq: 12,
    timestamp: "2026-12-04T01:51:05.000Z",
    event: { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "Native Paseo reply" } }
  });
  await new Promise((r) => setTimeout(r, 40));

  const msgs = store.readAllEvents(chat.chatId).map((e) => `${e.role}:${e.text}`);
  assert.deepEqual(msgs, [
    "user:OpenAGI submitted instruction",
    "user:Native Paseo follow-up prompt",
    "assistant:Native Paseo reply"
  ]);

  // 2. WriterLeaseManager.acquire rolls back in-memory lease and nextToken if _save() throws!
  const leaseMgr = new WriterLeaseManager({ dir: path.join(tmp, "leases-27") });
  const origSave = leaseMgr._save.bind(leaseMgr);
  let failOnce = true;
  leaseMgr._save = () => {
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    }
    return origSave();
  };
  assert.throws(
    () => leaseMgr.acquire({ chatId: chat.chatId, holderKind: "turn", hostNodeId: "local", requestId: "req_fail_27" }),
    /ENOSPC/
  );
  assert.equal(leaseMgr.get(chat.chatId), null, "failed acquire must not leave a phantom in-memory lease");
  const acquired = leaseMgr.acquire({ chatId: chat.chatId, holderKind: "turn", hostNodeId: "local", requestId: "req_ok_27" });
  assert.equal(acquired.requestId, "req_ok_27");
});

test("PR #428 round-28 regressions: Markdown-punctuated streaming secret prefix redaction and pre-dispatch queue save rollback", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r28-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. StreamingSecretRedactor retains complete secret prefixed with Markdown `**` across chunks!
  const redactor = new StreamingSecretRedactor();
  const d1 = redactor.push(`Example key: **sk-proj-${"A".repeat(20)}`);
  const d2 = redactor.push(`${"B".repeat(24)}** next`);
  const flushed = redactor.flush();
  const combined = `${d1}${d2}${flushed.delta}`;
  assert.ok(!combined.includes("A".repeat(10)), `first half of Markdown secret must not leak: ${combined}`);
  assert.ok(!combined.includes("B".repeat(10)), `second half of Markdown secret must not leak: ${combined}`);
  assert.match(combined, /\[REDACTED:/);
  assert.ok(combined.includes("** next"), `trailing text must flush cleanly: ${combined}`);

  // 2. CodingChatQueue.drain() rolls back `dispatching` status if pre-dispatch `_save()` fails!
  let runnerCalls = 0;
  const q = new CodingChatQueue({
    dir: path.join(tmp, "q-r28"),
    writeRouter: {
      sendTurn: async () => {
        runnerCalls += 1;
        return { ok: true };
      }
    }
  });
  t.after(() => q.close());
  q.enqueue("chat_disp_28", { requestId: "req_disp_28", text: "Recoverable after ENOSPC" });
  const origSave = q._save.bind(q);
  let failOnce = true;
  q._save = (cid) => {
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    }
    return origSave(cid);
  };
  await assert.rejects(() => q.drain("chat_disp_28"), /ENOSPC/);
  assert.equal(runnerCalls, 0);
  const afterFail = q.list("chat_disp_28").find((i) => i.requestId === "req_disp_28");
  assert.equal(afterFail?.status, "queued", "failed pre-dispatch save must roll item back to queued");

  // Once persistence recovers, a subsequent drain must execute the turn normally!
  await q.drain("chat_disp_28");
  assert.equal(runnerCalls, 1, "subsequent drain after ENOSPC recovery must dispatch the rolled-back item");
  assert.equal(q.list("chat_disp_28").find((i) => i.requestId === "req_disp_28")?.status, "completed");
});

test("PR #428 round-29 regressions: punctuated assignment names stay held across chunks and revoked paired senders cannot execute queued turns", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r29-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Split Markdown backtick-wrapped assignment name redacts completely across chunks!
  const redactor = new StreamingSecretRedactor();
  const c1 = redactor.push("Set `SERVICE_TOK");
  const c2 = redactor.push("EN=opaquecredential123456789` now.");
  const fl = redactor.flush();
  const out = `${c1}${c2}${fl.delta}`;
  assert.ok(!out.includes("opaquecredential123456789"), `punctuated split assignment must be redacted, got: ${out}`);
  assert.match(out, /\[redacted/i);

  // 2. Paired phone submits turn while host is offline, then phone is unpaired & queue restarts -> runner is NEVER invoked!
  const proj = store.upsertProject({ name: "RevokeSender29", rootPath: tmp, hostNodeId: "mac-remote" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "mac-remote", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "mac-remote",
    title: "Revoked Phone Queue Guard",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "mac-remote", externalRef: "mac-remote.ag_29", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "mac-remote", externalId: "mac-remote.ag_29", role: "primary_writer" }]
  });

  let hostOnline = false;
  const enrolledPhones = new Set(["phone-node-29"]);
  let runnerInvocations = 0;
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-29") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    isHostOnline: () => hostOnline,
    runners: {
      paseo: {
        sendTurn: async () => {
          runnerInvocations += 1;
          return { replyText: "should never run" };
        }
      }
    }
  });
  const qDir = path.join(tmp, "queue-29");
  const q1 = new CodingChatQueue({
    dir: qDir,
    writeRouter: router,
    authorizeSender: (spec) => spec.via === "local" || (spec.via === "phone" && enrolledPhones.has(spec.nodeId))
  });
  t.after(() => q1.close());
  const route = createCodingRoute({ store, leaseManager: leases, writeRouter: router, chatQueue: q1 });

  const accepted = await route(
    "POST",
    `/coding/api/chats/${chat.chatId}/reply`,
    new URL(`http://127.0.0.1/coding/api/chats/${chat.chatId}/reply`),
    async () => ({ requestId: "req_revoked_29", text: "Deploy to prod", senderDevice: "iphone" }),
    { actor: "phone-node-29", principal: { via: "phone", nodeId: "phone-node-29" } }
  );
  assert.equal(accepted.status, 202);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(q1.list(chat.chatId).find((i) => i.requestId === "req_revoked_29")?.status, "waiting_for_host");
  q1.close();

  // Revoke phone enrollment, bring host online, and reload queue from disk (simulating restart)!
  enrolledPhones.delete("phone-node-29");
  hostOnline = true;
  const q2 = new CodingChatQueue({
    dir: qDir,
    writeRouter: router,
    authorizeSender: (spec) => spec.via === "local" || (spec.via === "phone" && enrolledPhones.has(spec.nodeId))
  });
  t.after(() => q2.close());
  await q2.drain(chat.chatId);
  assert.equal(runnerInvocations, 0, "revoked paired phone must NOT execute queued coding turn");
  const finalItem = q2.list(chat.chatId).find((i) => i.requestId === "req_revoked_29");
  assert.equal(finalItem?.status, "cancelled");
  assert.match(String(finalItem?.error ?? ""), /no longer paired/i);
});

test("PR #428 round-30 regression: POST /queue and PATCH /queue/:requestId preserve authenticated senderPrincipal for revocation checks", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r30-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "QueuePrincipal30", rootPath: tmp, hostNodeId: "mac-remote" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "mac-remote", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "mac-remote",
    title: "Queue Endpoint Principal Guard",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "mac-remote", externalRef: "mac-remote.ag_30", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "mac-remote", externalId: "mac-remote.ag_30", role: "primary_writer" }]
  });

  let hostOnline = false;
  const enrolledPhones = new Set(["phone-a", "phone-b"]);
  const authChecks = [];
  let runnerCalls = 0;
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-30") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    isHostOnline: () => hostOnline,
    runners: {
      paseo: {
        sendTurn: async () => {
          runnerCalls += 1;
          return { replyText: "should never run" };
        }
      }
    }
  });
  const qDir = path.join(tmp, "queue-30");
  const authorize = (spec) => {
    authChecks.push(spec);
    return spec.via === "local" || (spec.via === "phone" && enrolledPhones.has(spec.nodeId));
  };
  const q1 = new CodingChatQueue({ dir: qDir, writeRouter: router, authorizeSender: authorize });
  t.after(() => q1.close());
  const route = createCodingRoute({ store, leaseManager: leases, writeRouter: router, chatQueue: q1 });

  // 1. Submit via POST /coding/api/chats/:chatId/queue while host is offline
  const qRes = await route(
    "POST",
    `/coding/api/chats/${chat.chatId}/queue`,
    new URL(`http://127.0.0.1/coding/api/chats/${chat.chatId}/queue`),
    async () => ({ requestId: "req_queue_30", text: "Run migration", senderDevice: "iphone", autoDrain: false }),
    { actor: "phone-a", principal: { via: "phone", nodeId: "phone-a" } }
  );
  assert.equal(qRes.status, 202);

  // 2. Also submit a local item and have phone-b edit its text before phone-b is unpaired
  const qRes2 = await route(
    "POST",
    `/coding/api/chats/${chat.chatId}/queue`,
    new URL(`http://127.0.0.1/coding/api/chats/${chat.chatId}/queue`),
    async () => ({ requestId: "req_queue_edit_30", text: "Safe command", senderDevice: "mac", autoDrain: false }),
    { actor: "owner", principal: { via: "local", nodeId: null } }
  );
  assert.equal(qRes2.status, 202);
  const editRes = await route(
    "PATCH",
    `/coding/api/chats/${chat.chatId}/queue/req_queue_edit_30`,
    new URL(`http://127.0.0.1/coding/api/chats/${chat.chatId}/queue/req_queue_edit_30`),
    async () => ({ text: "Edited by phone-b", expectedRevision: qRes2.body.receipt.revision, autoDrain: false }),
    { actor: "phone-b", principal: { via: "phone", nodeId: "phone-b" } }
  );
  assert.equal(editRes.status, 200);
  q1.close();

  // Revoke both phone-a and phone-b, reload persisted queue, bring host online, and drain
  enrolledPhones.clear();
  hostOnline = true;
  const q2 = new CodingChatQueue({ dir: qDir, writeRouter: router, authorizeSender: authorize });
  t.after(() => q2.close());
  await q2.drain(chat.chatId);

  assert.equal(runnerCalls, 0, "revoked senders on POST /queue and PATCH /queue must not execute");
  assert.ok(authChecks.some((c) => c.via === "phone" && c.nodeId === "phone-a"), "POST /queue must forward principal to authorizeSender");
  assert.ok(authChecks.some((c) => c.via === "phone" && c.nodeId === "phone-b"), "PATCH /queue must forward editor principal to authorizeSender");
  assert.equal(q2.list(chat.chatId).find((i) => i.requestId === "req_queue_30")?.status, "cancelled");
  assert.equal(q2.list(chat.chatId).find((i) => i.requestId === "req_queue_edit_30")?.status, "cancelled");

  // 3. PaseoStreamBridge.close() during an in-flight connect() and after failed connect() always closes the client
  let closedInFlight = 0;
  let resolveConnect;
  const raceBridge = new PaseoStreamBridge({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-race-30") }),
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: () => new Promise((resolve) => { resolveConnect = resolve; }),
      close: async () => {
        closedInFlight += 1;
        resolveConnect?.();
      }
    })
  });
  const pendingConn = raceBridge.connect();
  await new Promise((r) => setTimeout(r, 15));
  await raceBridge.close();
  await pendingConn;
  assert.ok(closedInFlight >= 1, "closing bridge during in-flight connect must close the underlying Paseo client");
  assert.equal(raceBridge.connected, false);
  assert.equal(raceBridge.client, null);

  let closedOnFail = 0;
  const failBridge = new PaseoStreamBridge({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-fail-30") }),
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => { throw new Error("connect_refused"); },
      close: async () => { closedOnFail += 1; }
    })
  });
  await assert.rejects(() => failBridge.connect(), /connect_refused/);
  assert.equal(closedOnFail, 1, "failed connect() must close client so reconnect timers never leak");
  assert.equal(failBridge.client, null);
});

test("PR #428 round-31 regression: StreamingSecretRedactor retains Markdown-punctuated assignment and Bearer context when split inside value", () => {
  const r1 = new StreamingSecretRedactor();
  const a1 = r1.push("**SERVICE_TOKEN=opaque");
  const a2 = r1.push("credential123456789** next");
  const af = r1.flush();
  const out1 = `${a1}${a2}${af.delta}`;
  assert.ok(!a1.includes("opaque"), `first chunk must hold back bold assignment value, got: ${a1}`);
  assert.ok(!out1.includes("opaquecredential123456789"), `combined output must redact bold assignment secret, got: ${out1}`);
  assert.match(out1, /\[redacted/i);

  const r2 = new StreamingSecretRedactor();
  const b1 = r2.push("**Bearer opaque_part1_");
  const b2 = r2.push("part2_secret987654321** done");
  const bf = r2.flush();
  const out2 = `${b1}${b2}${bf.delta}`;
  assert.ok(!b1.includes("opaque_part1_"), `first chunk must hold back bold Bearer value, got: ${b1}`);
  assert.ok(!out2.includes("opaque_part1_part2_secret987654321"), `combined output must redact bold Bearer token, got: ${out2}`);
  assert.match(out2, /\[redacted/i);
});

test("PR #428 round-32 regressions: timeline readiness fails closed, startup Paseo bridge retries transient failure, and queue close stops dispatch before bridge teardown", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r32-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round32", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Round 32 Paseo Lifecycle",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_r32", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_r32", role: "primary_writer" }]
  });

  // 1. Rejected timeline subscription readiness without waitForFinish fails closed before handle.send()
  let sendCallsOnBadSub = 0;
  const badSubBridge = new PaseoStreamBridge({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-badsub") }),
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: () => ({
          timeline: {
            subscribe: () => ({ ready: Promise.reject(new Error("timeline_subscribe_denied")), release: async () => {} })
          },
          send: async () => {
            sendCallsOnBadSub += 1;
            return { messageId: "m1" };
          }
        })
      }
    })
  });
  await badSubBridge.connect();
  t.after(() => badSubBridge.close());
  await assert.rejects(
    () => badSubBridge.asWriteRunner().sendTurn({ chat, requestId: "req_badsub", text: "Hello" }),
    /timeline_subscribe_denied/
  );
  assert.equal(sendCallsOnBadSub, 0, "failed timeline readiness without waitForFinish must NOT send prompt");

  // 2. Hosted startup retries transient initial Paseo connection failure automatically
  let connectAttempts = 0;
  const hostedDir = path.join(tmp, "hosted-r32");
  const rt = createDurableRuntime({ dataDir: hostedDir, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  const app = createHostedInterface(rt, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDir,
    authToken: "tok-r32",
    nodeControlEnabled: false,
    codingPaseoUrl: "ws://127.0.0.1:6767/ws",
    codingPaseoRetryDelayMs: 30,
    codingPaseoClientFactory: () => ({
      connect: async () => {
        connectAttempts += 1;
        if (connectAttempts === 1) throw new Error("paseo_starting_up");
      },
      close: async () => {}
    })
  });
  await app.listen();
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(connectAttempts >= 2, `expected startup retry after transient Paseo failure, got ${connectAttempts} attempts`);
  await app.close();

  // 3. Closing queue with active turn + 2nd queued turn stops dispatch, never sends 2nd message, and never reconnects bridge
  let bridgeConnects = 0;
  const sentPrompts = [];
  const shutBridge = new PaseoStreamBridge({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-shut") }),
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => { bridgeConnects += 1; },
      close: async () => {},
      agents: {
        ref: () => ({
          timeline: {
            subscribe: () => ({ ready: Promise.resolve(), release: async () => {} })
          },
          send: async (text) => {
            sentPrompts.push(text);
            return { messageId: "m_shut" };
          }
        })
      }
    })
  });
  await shutBridge.connect();
  const shutLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-shut") });
  const shutRouter = new CodingWriteRouter({
    store,
    leaseManager: shutLeases,
    runners: { paseo: shutBridge.asWriteRunner() }
  });
  const shutQueue = new CodingChatQueue({ dir: path.join(tmp, "queue-shut"), writeRouter: shutRouter });
  shutQueue.enqueue(chat.chatId, { requestId: "req_shut_1", text: "First active turn" });
  shutQueue.enqueue(chat.chatId, { requestId: "req_shut_2", text: "Second queued turn must not run" });
  const drainPromise = shutQueue.drain(chat.chatId);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sentPrompts, ["First active turn"]);

  // Simulate hosted shutdown order: close queue (awaits active drains), then close bridge
  await shutQueue.close();
  await shutBridge.close();
  await drainPromise;

  assert.deepEqual(sentPrompts, ["First active turn"], "second queued turn must NOT dispatch during shutdown");
  assert.equal(bridgeConnects, 1, "closed bridge must NOT be reconnected during shutdown");
  assert.equal(shutBridge.connected, false);
  const itemsAfter = shutQueue.list(chat.chatId);
  assert.equal(itemsAfter.find((i) => i.requestId === "req_shut_1")?.status, "interrupted_by_restart");
  assert.equal(itemsAfter.find((i) => i.requestId === "req_shut_2")?.status, "queued");
});

test("PR #428 round-33 regressions: aligned live vs imported Paseo event identity and lease-loss awaits provider interruption before releasing authority", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice3-r33-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Live Paseo event identity aligns identically with RPC importer (no duplicate when messageId + seq both present)
  const paseoHome = path.join(tmp, "paseo-r33");
  const agentsDir = path.join(paseoHome, "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "ag_id_33.json"),
    JSON.stringify({
      id: "ag_id_33",
      title: "Identity Align",
      cwd: workDir,
      status: "idle",
      createdAt: "2026-12-04T04:00:00.000Z",
      updatedAt: "2026-12-04T04:01:00.000Z"
    }),
    "utf8"
  );
  const sharedTimelineRow = {
    seq: 11,
    timestamp: "2026-12-04T04:00:30.000Z",
    item: { type: "user_message", messageId: "native_message_1", text: "Run lint" }
  };
  await runImport({
    store,
    hostNodeId: "local",
    sources: ["paseo"],
    roots: { paseoHome, paseoServerId: "local" },
    timelineFetcher: async () => [sharedTimelineRow]
  });
  const importedChat = store.listChats().find((c) => c.title === "Identity Align");
  assert.ok(importedChat, "expected imported Paseo chat");
  assert.equal(store.readAllEvents(importedChat.chatId).length, 1);

  let timelineCb = null;
  const idBridge = new PaseoStreamBridge({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-id33") }),
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: () => ({
          timeline: {
            subscribe: (cb) => {
              timelineCb = cb;
              return { ready: Promise.resolve(), release: async () => {} };
            }
          }
        })
      }
    })
  });
  await idBridge.connect();
  t.after(() => idBridge.close());
  timelineCb({
    agentId: "ag_id_33",
    seq: 11,
    timestamp: "2026-12-04T04:00:30.000Z",
    event: { type: "timeline", item: sharedTimelineRow.item }
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    store.readAllEvents(importedChat.chatId).length,
    1,
    "live delivery of already-imported Paseo message with messageId + seq must NOT duplicate"
  );

  // 2. Lease renewal failure awaits delayed provider reload() BEFORE releasing lease & dispatching 2nd queued turn
  const leaseProj = store.upsertProject({ name: "LeaseLoss33", rootPath: workDir, hostNodeId: "local" });
  const leaseWs = store.upsertWorkspace({ projectId: leaseProj.projectId, hostNodeId: "local", cwd: workDir });
  const leaseChat = store.createChat({
    projectId: leaseProj.projectId,
    workspaceId: leaseWs.workspaceId,
    hostNodeId: "local",
    title: "Lease Loss Serialization",
    executionState: "linked_live",
    executionBinding: { runner: "paseo", hostNodeId: "local", externalRef: "local.ag_lease_33", mode: "linked_live" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_lease_33", role: "primary_writer" }]
  });
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const order = [];
  let reloadShouldFail = false;
  let failNextRenew = false;
  let timelineSubCb = null;
  const leaseBridge = new PaseoStreamBridge({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-lease33") }),
    hostNodeId: "local",
    serverId: "local",
    url: "ws://127.0.0.1:6767/ws",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        ref: (aid) => ({
          timeline: {
            subscribe: (cb) => {
              if (aid === "ag_lease_33") timelineSubCb = cb;
              return { ready: Promise.resolve(), release: async () => {} };
            }
          },
          send: async (text, opts) => {
            order.push(`send:${text}`);
            if (text === "First turn" || text === "Third turn") {
              failNextRenew = true;
            }
            if (text === "Second turn") {
              queueMicrotask(() => {
                timelineSubCb?.({
                  agentId: "ag_lease_33",
                  event: { type: "timeline", turnId: "t_second", item: { type: "user_message", clientMessageId: opts?.messageId, text } }
                });
                timelineSubCb?.({
                  agentId: "ag_lease_33",
                  event: { type: "turn_completed", turnId: "t_second" }
                });
              });
            }
            return { messageId: opts?.messageId };
          },
          reload: async () => {
            order.push("reload:start");
            await new Promise((r) => setTimeout(r, 70));
            if (reloadShouldFail) {
              order.push("reload:fail");
              throw new Error("paseo_reload_failed");
            }
            order.push("reload:done");
            return { agent: { id: "ag_lease_33", status: "idle", pendingPermissions: [] } };
          }
        })
      }
    })
  });
  await leaseBridge.connect();
  t.after(() => leaseBridge.close());

  const leaseMgr = new WriterLeaseManager({ dir: path.join(tmp, "leases-33"), defaultTtlMs: 1000 });
  const origRenew = leaseMgr.renew.bind(leaseMgr);
  leaseMgr.renew = (...args) => {
    if (failNextRenew) {
      failNextRenew = false;
      throw new LeaseConflictError("lease_lost", "Simulated lease renewal loss");
    }
    return origRenew(...args);
  };
  const router = new CodingWriteRouter({
    store,
    leaseManager: leaseMgr,
    runners: { paseo: leaseBridge.asWriteRunner() }
  });
  const q = new CodingChatQueue({ dir: path.join(tmp, "q-33"), writeRouter: router });
  t.after(() => q.close());
  q.enqueue(leaseChat.chatId, { requestId: "req_l33_1", text: "First turn" });
  q.enqueue(leaseChat.chatId, { requestId: "req_l33_2", text: "Second turn" });
  await q.drain(leaseChat.chatId);

  assert.deepEqual(
    order,
    ["send:First turn", "reload:start", "reload:done", "send:Second turn"],
    `second queued turn must wait for delayed provider reload() to finish, got: ${JSON.stringify(order)}`
  );

  // 3. When lease renewal fails AND provider reload() fails, subsequent queued turn stays blocked fail-closed
  order.length = 0;
  reloadShouldFail = true;
  q.enqueue(leaseChat.chatId, { requestId: "req_l33_3", text: "Third turn" });
  q.enqueue(leaseChat.chatId, { requestId: "req_l33_4", text: "Fourth turn must stay blocked" });
  await q.drain(leaseChat.chatId);
  clearTimeout(keepAlive);

  assert.deepEqual(
    order,
    ["send:Third turn", "reload:start", "reload:fail"],
    `failed provider reload on lease loss must block subsequent queued turns, got: ${JSON.stringify(order)}`
  );
  assert.equal(q.list(leaseChat.chatId).find((i) => i.requestId === "req_l33_4")?.status, "queued");
});
