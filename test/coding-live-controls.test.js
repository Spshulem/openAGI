// AT-06 (Cross-Device Queue Receipts & Conflict Guard),
// AT-07 (Unified Approval Idempotency),
// AT-09 (Offline & Hub Restart Recovery),
// AT-10 (Provider Failover Preserving chatId),
// plus Read-Only Worktree Diff & PaseoStreamBridge verification.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCodingRoute } from "../src/coding/routes.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue, CodingQueueError } from "../src/coding/queue.js";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { readWorktreeDiff } from "../src/coding/git-diff.js";
import { failoverCodingChat } from "../src/coding/failover.js";
import { PaseoStreamBridge } from "../src/coding/paseo-stream.js";

test("a saved native PATCH takes effect while a different message owns the writer", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-control-edit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new CodingStore({ dataDir: path.join(root, "data") });
  t.after(() => store.close());
  const project = store.upsertProject({ name: "Queue" });
  const { chatId } = store.createChat({ projectId: project.projectId, title: "Pending" });
  let done, start;
  const running = new Promise(resolve => { start = resolve; });
  const busy = new Promise(resolve => { done = resolve; });
  const captured = [], sent = [];
  const queue = new CodingChatQueue({
    dir: path.join(store.dir, "queues"),
    writeRouter: { sendTurn: async item => { sent.push(item.requestId); start(); await busy; return { ok: true }; } },
    captureControl: async item => { captured.push(item.text); return { controlOnly: true }; }
  });
  queue.enqueue(chatId, { text: "First item", requestId: "first" });
  const drain = queue.drain(chatId);
  await running;
  try {
    queue.enqueue(chatId, { text: "Pending", requestId: "second" });
    const route = createCodingRoute({ store, chatQueue: queue });
    const url = new URL("http://localhost/coding/api/chats/" + chatId + "/queue/second");
    const text = "Do not act on coding:other.";
    const result = await route("PATCH", url.pathname, url, async () => ({ text, expectedRevision: 1 }),
      { actor: "owner", principal: ownerPrincipal("owner") });
    assert.equal(result.status, 200);
    assert.deepEqual(captured, [text]);
    assert.equal(result.body.item.status, "cancelled");
  } finally { done(); await drain; }
  assert.deepEqual(sent, ["first"]);
});

test("AT-06: cross-device queue receipts, 90s edit lease, 409 revision_conflict & requestId idempotency", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at06-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const store = new CodingStore({ dataDir: path.join(root, "data") });
  t.after(() => store.close());
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "QueueDemo" });
  const chat = store.createChat({
    projectId: proj.projectId,
    title: "Queue Test",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_q" }
  });

  const sent = [];
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: {
      paseo: {
        sendTurn: async ({ text }) => {
          sent.push(text);
          return { replyText: `ack:${text}` };
        }
      }
    }
  });

  const queue = new CodingChatQueue({ dir: path.join(store.dir, "queues"), writeRouter: router });

  // iPhone queues A (req_1), Mac queues B (req_2)
  const enqA = queue.enqueue(chat.chatId, { requestId: "req_1", text: "Message A", senderDevice: "iphone" });
  const enqB = queue.enqueue(chat.chatId, { requestId: "req_2", text: "Message B", senderDevice: "mac" });
  assert.equal(enqA.receipt.queuePosition, 1);
  assert.equal(enqB.receipt.queuePosition, 2);

  // Idempotent retry with same requestId + same text -> deduped ACK
  const retryA = queue.enqueue(chat.chatId, { requestId: "req_1", text: "Message A", senderDevice: "iphone" });
  assert.equal(retryA.deduped, true);
  assert.equal(queue.list(chat.chatId).length, 2);

  // Same requestId with different text -> 409 conflict
  assert.throws(
    () => queue.enqueue(chat.chatId, { requestId: "req_1", text: "Mutated A", senderDevice: "iphone" }),
    (err) => err instanceof CodingQueueError && err.code === "request_id_conflict" && err.status === 409
  );

  // iPhone holds A for edit (revision bumps 1 -> 2); drain MUST pause at A!
  const held = queue.holdForEdit(chat.chatId, "req_1", { editorDevice: "iphone" });
  assert.equal(held.status, "editing");
  assert.equal(held.revision, 2);
  await queue.drain(chat.chatId);
  assert.equal(sent.length, 0, "edit lease must hold queue head so stale text never dispatches");

  // Mac attempts stale-revision edit (expectedRevision: 1) -> 409 revision_conflict
  assert.throws(
    () => queue.edit(chat.chatId, "req_1", { text: "Mac stale edit", expectedRevision: 1 }),
    (err) => err instanceof CodingQueueError && err.code === "revision_conflict" && err.status === 409
  );

  // iPhone saves with current revision (2), then drain executes [edited A, B] in order!
  const edited = queue.edit(chat.chatId, "req_1", { text: "Message A (edited)", expectedRevision: 2 });
  assert.equal(edited.revision, 3);
  await queue.drain(chat.chatId);
  assert.deepEqual(sent, ["Message A (edited)", "Message B"]);
});

test("AT-07: concurrent Mac + iPhone approval taps invoke downstream RPC strictly once", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at07-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const approvals = new CodingApprovalStore({ dir: path.join(root, "approvals") });
  let rpcCount = 0;

  const card = approvals.raise({
    chatId: "chat_019ad500-1111-7000-8000-000000000001",
    sourceKind: "paseo",
    title: "Run npm test",
    command: "npm test",
    onResolve: async () => {
      await new Promise((r) => setTimeout(r, 30));
      rpcCount += 1;
    }
  });

  // Concurrent Mac & iPhone Approve race!
  const [r1, r2] = await Promise.all([
    approvals.resolve(card.approvalId, { decision: "approve", decidedBy: "iphone" }),
    approvals.resolve(card.approvalId, { decision: "approve", decidedBy: "mac" })
  ]);
  assert.equal(rpcCount, 1, "downstream RPC must fire strictly once");
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.alreadyResolved || r2.alreadyResolved, true);
  assert.equal(r1.alreadyResolved && r2.alreadyResolved, false);

  // Antigravity standalone approval fails closed with explicit guidance.
  const agyCard = approvals.raise({
    chatId: "chat_019ad500-2222-7000-8000-000000000002",
    sourceKind: "antigravity",
    title: "Antigravity external approval",
    readOnlyExternal: true
  });
  const agyRes = await approvals.resolve(agyCard.approvalId, { decision: "approve" });
  assert.equal(agyRes.ok, false);
  assert.equal(agyRes.status, 409);
  assert.ok(agyRes.guidance.includes("Antigravity"));
});

test("AT-09: offline host holds turns safely and hub restart marks in-flight turn interrupted_by_restart without duplicating", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at09-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const store = new CodingStore({ dataDir: path.join(root, "data") });
  t.after(() => store.close());
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "Recovery" });
  const chat = store.createChat({
    projectId: proj.projectId,
    hostNodeId: "node_remote_x",
    title: "Remote Recovery",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "node_remote_x", externalRef: "srv.ag_r" }
  });

  let hostOnline = false;
  const dispatched = [];
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    isHostOnline: () => hostOnline,
    runners: {
      paseo: {
        sendTurn: async ({ text }) => {
          dispatched.push(text);
          return { replyText: `ok:${text}` };
        }
      }
    }
  });

  const qDir = path.join(store.dir, "queues");
  const q1 = new CodingChatQueue({ dir: qDir, writeRouter: router });
  q1.enqueue(chat.chatId, { requestId: "req_offline_1", text: "Turn 1 while offline", senderDevice: "iphone" });
  q1.enqueue(chat.chatId, { requestId: "req_offline_2", text: "Turn 2 queued", senderDevice: "iphone" });

  // Drain while offline -> stays waiting_for_host, 0 sends!
  await q1.drain(chat.chatId);
  assert.equal(dispatched.length, 0);
  assert.equal(q1.list(chat.chatId)[0].status, "waiting_for_host");

  // Simulate turn 1 mid-dispatch when hub crashes & restarts.
  const rawPath = path.join(qDir, `${chat.chatId}.json`);
  const raw = JSON.parse(fs.readFileSync(rawPath, "utf8"));
  raw.items[0].status = "streaming";
  fs.writeFileSync(rawPath, JSON.stringify(raw, null, 2));

  // New hub instance boots up while host is now online.
  hostOnline = true;
  const q2 = new CodingChatQueue({ dir: qDir, writeRouter: router });
  const recovered = q2.restoreOnBoot({ autoDrain: false });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, "interrupted_by_restart");

  // Drain runs ONLY unstarted turn 2 — turn 1 is NEVER silently duplicated!
  await q2.drain(chat.chatId);
  assert.deepEqual(dispatched, ["Turn 2 queued"]);
  assert.equal(q2.list(chat.chatId)[0].status, "interrupted_by_restart");
  assert.equal(q2.list(chat.chatId)[1].status, "completed");
});

test("AT-10 + git-diff + PaseoStreamBridge: failover preserves chatId, git-diff is read-only, and stream bridges deltas/approvals", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at10-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoDir = path.join(root, "git-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.js"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const v = 2;\n// key=sk-ant-api03-SYNTHETIC1234567890abcdef\n");

  const diffRes = await readWorktreeDiff({ cwd: repoDir });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.fileCount, 1);
  assert.equal(diffRes.files[0].path, "app.js");
  assert.equal(diffRes.diff.includes("SYNTHETIC1234567890"), false, "diff must redact secrets");
  assert.ok(diffRes.diff.includes("[REDACTED:ANTHROPIC_KEY]"));

  const store = new CodingStore({ dataDir: path.join(root, "data") });
  t.after(() => store.close());
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const approvals = new CodingApprovalStore({ dir: path.join(store.dir, "approvals") });

  const proj = store.upsertProject({ name: "FailoverApp" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    title: "Usage limit chat",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_old" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_old", role: "primary_writer" }],
    provider: "codex"
  });
  await store.appendEvent(chat.chatId, { type: "message", role: "user", text: "Refactor payment handler" });

  // PaseoStreamBridge routes live delta & permission card into canonical chatId.
  const sseEvents = [];
  let responded = null;
  const bridge = new PaseoStreamBridge({
    store,
    approvalStore: approvals,
    hostNodeId: "local",
    serverId: "local",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: { respondPermission: async (a, p, r) => { responded = { a, p, r }; } }
    }),
    onEvent: (ev, data) => sseEvents.push({ ev, data })
  });
  await bridge.connect();
  t.after(() => bridge.close());

  await bridge.handleStreamFrame({ type: "delta", agentId: "ag_old", text: "Working on it…" });
  const permHandled = await bridge.handleStreamFrame({
    type: "permission_request",
    agentId: "ag_old",
    permission: { id: "perm_9", kind: "tool", title: "Run tests", command: "npm test" }
  });
  assert.equal(sseEvents.length, 1);
  assert.ok(permHandled.approvalId);
  await approvals.resolve(permHandled.approvalId, { decision: "approve", decidedBy: "iphone" });
  assert.equal(responded.p, "perm_9");

  // AT-10: Provider failover preserves EXACT chatId + writes failover_handoff divider!
  let parkedOld = false;
  const fo = await failoverCodingChat({
    store,
    leaseManager: leases,
    chatId: chat.chatId,
    targetRunner: "paseo",
    targetProvider: "claude",
    targetModel: "claude-opus-5",
    reason: "codex_usage_limit",
    parkOldWriter: async () => { parkedOld = true; },
    createSuccessor: async () => ({ externalRef: "local.ag_new", mode: "linked_live" })
  });
  assert.equal(parkedOld, true);
  assert.equal(fo.chatId, chat.chatId);
  assert.equal(fo.chat.provider, "claude");
  assert.equal(fo.chat.executionBinding.externalRef, "local.ag_new");
  assert.equal(fo.chat.provenance.length, 2);

  const { events } = store.readEvents(chat.chatId);
  assert.ok(events.some((e) => e.type === "failover_handoff" && e.text.includes("codex_usage_limit")));
});
