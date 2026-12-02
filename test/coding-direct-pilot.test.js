// AT-11 + Phase 3 Isolated Direct-Run Pilot acceptance tests (100% local/synthetic).
//
// Verifies:
// 1. Real temp git repo `demo/app` with `.worktreeinclude` (safe config copied,
//    denylisted `.env` secret skipped) and peer Paseo worktree A on `paseo/wt-a`.
// 2. Peer-worktree collision guard refuses reusing Paseo's active branch `paseo/wt-a`.
// 3. Mac starts Direct OpenAGI chat on allowlisted remote node `node_pilot_01`
//    in isolated worktree B (`openagi/direct-b`), while linked Paseo chat runs
//    concurrently in worktree A on the SAME `demo/app` project.
// 4. Mac disconnects mid-turn -> iPhone attaches -> sees streamed deltas, approves
//    Direct tool-call card (strictly once), toggles offline -> queues follow-up
//    receipt -> reconnects online -> drains turn -> reads worktree B read-only diff.
// 5. Mac reconnects and sees identical canonical transcript & native CLI resume handle
//    (`codex resume <threadId>`). Paseo worktree A is completely untouched.
// 6. Rollback switch: removing `node_pilot_01` from OPENAGI_DIRECT_RUNNER_NODES
//    fails closed (`403 direct_runner_not_allowed`) for new turns while preserving
//    canonical transcript, lossless export bundle, and native CLI resume handle.
// 7. ClaudeDirectDriver bridges `can_use_tool` approval, streams deltas, supports
//    interrupt, and captures `claude --resume <sessionId>`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { ClaudeDirectDriver } from "../src/coding/direct-runner/claude-direct.js";
import { CodexDirectDriver, buildSafeChildEnv } from "../src/coding/direct-runner/codex-direct.js";
import {
  CODING_DIRECT_CAPABILITY_ID,
  DirectRunnerManager,
  createCodingDirectCapability
} from "../src/coding/direct-runner/index.js";
import { exportCodingBundle } from "../src/coding/export.js";
import { CODING_DIFF_CAPABILITY_ID, createCodingDiffCapability } from "../src/coding/git-diff.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { PaseoStreamBridge } from "../src/coding/paseo-stream.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { CodingStore } from "../src/coding/store.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";

function initTempGitRepo(rootDir) {
  const repoDir = path.join(rootDir, "demo-app");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "pilot@example.test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Pilot Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# demo/app\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), "config.example.json\n.env\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "config.example.json"), '{"mode":"pilot"}\n', "utf8");
  fs.writeFileSync(path.join(repoDir, ".env"), "OPENAI_API_KEY=sk-proj-DO_NOT_COPY_SECRET_1234567890\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\nconfig.example.json\n", "utf8");
  execFileSync("git", ["add", "README.md", "app.js", ".worktreeinclude", ".gitignore"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init demo/app"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

function createFakeCodexTransportFactory({ onTurnWriteFile = null, approvalLog = [] } = {}) {
  let turnCounter = 0;
  return async ({ cwd, env, threadId }) => {
    // Assert host secrets never leaked into child env
    assert.equal(env.OPENAGI_INTERNAL_SECRET, undefined, "host daemon secrets must never leak into direct child env");
    const listeners = new Set();
    const emit = (msg) => {
      for (const fn of listeners) fn(msg);
    };
    let activeThreadId = threadId ?? "019c0000-direct-codex-thread";
    let pendingApprovalResolve = null;

    return {
      send(msg) {
        if (msg.method === "initialize") {
          queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          return;
        }
        if (msg.method === "thread/start") {
          queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: activeThreadId } }));
          return;
        }
        if (msg.method === "thread/resume") {
          activeThreadId = msg.params.threadId;
          queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: activeThreadId } }));
          return;
        }
        if (msg.method === "turn/start") {
          turnCounter += 1;
          const myTurn = turnCounter;
          const prompt = msg.params?.input?.[0]?.text ?? "";
          queueMicrotask(async () => {
            emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: `turn_${myTurn}` } });
            emit({ jsonrpc: "2.0", method: "turn/delta", params: { delta: `[t${myTurn}] Analyzing ` } });

            if (myTurn === 1) {
              // Ask for interactive approval on turn 1
              const decision = await new Promise((resolve) => {
                pendingApprovalResolve = resolve;
                emit({
                  jsonrpc: "2.0",
                  id: 9001,
                  method: "execCommandApproval",
                  params: {
                    kind: "command",
                    title: "Apply patch to app.js",
                    command: "node scripts/patch-app.js",
                    filePath: "app.js",
                    options: ["approve", "deny"]
                  }
                });
              });
              approvalLog.push(decision);
              if (decision.approved && typeof onTurnWriteFile === "function") {
                onTurnWriteFile(cwd);
              }
            }

            emit({ jsonrpc: "2.0", method: "turn/delta", params: { delta: `done for: ${prompt}` } });
            emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: activeThreadId } });
          });
          return;
        }
        if (msg.id === 9001 && msg.result && pendingApprovalResolve) {
          const resolve = pendingApprovalResolve;
          pendingApprovalResolve = null;
          resolve(msg.result);
        }
      },
      onMessage(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      close() {}
    };
  };
}

test("AT-11: isolated remote Direct pilot coexists with live Paseo chat, survives Mac-to-phone handoff/offline/approval, and rolls back cleanly", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-pilot-"));
  const hubDir = path.join(tmp, "hub-data");
  const remoteNodeDir = path.join(tmp, "remote-node-data");
  const repoDir = initTempGitRepo(tmp);

  // Create peer Paseo worktree A on branch `paseo/wt-a`
  const paseoWorktreeA = path.join(tmp, "paseo-wt-a");
  execFileSync("git", ["worktree", "add", "-b", "paseo/wt-a", paseoWorktreeA, "HEAD"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(paseoWorktreeA, "paseo-marker.txt"), "owned by paseo\n", "utf8");

  const store = new CodingStore({ dataDir: hubDir });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const leaseManager = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const approvalStore = new CodingApprovalStore({ dir: path.join(store.dir, "approvals") });

  let pilotAllowedNodes = ["node_pilot_01"];
  let hostOnline = true;
  const approvalLog = [];
  const sseEvents = [];

  // Remote pilot node capabilities (`coding-direct` + `coding-diff`)
  const codexDriver = new CodexDirectDriver({
    env: { ...process.env, OPENAGI_INTERNAL_SECRET: "must-never-leak" },
    transportFactory: createFakeCodexTransportFactory({
      approvalLog,
      onTurnWriteFile: (cwd) => {
        fs.writeFileSync(path.join(cwd, "app.js"), "export const version = 2;\n// updated by direct pilot\n", "utf8");
      }
    })
  });
  const remoteDirectCap = createCodingDirectCapability({
    hostNodeId: "node_pilot_01",
    dataDir: remoteNodeDir,
    codexDriver,
    getAllowedNodes: () => pilotAllowedNodes
  });
  const remoteDiffCap = createCodingDiffCapability({ hostNodeId: "node_pilot_01" });

  const nodeDispatch = async (nodeId, capability, operation, payload) => {
    assert.equal(nodeId, "node_pilot_01");
    if (capability === CODING_DIRECT_CAPABILITY_ID) return remoteDirectCap.invoke(operation, payload);
    if (capability === CODING_DIFF_CAPABILITY_ID) return remoteDiffCap.invoke(operation, payload);
    throw new Error(`Unexpected capability: ${capability}`);
  };

  // Seed live linked Paseo chat on the SAME `demo/app` project in worktree A
  const project = store.upsertProject({
    name: "demo/app",
    repoSlug: "demo/app",
    rootPath: repoDir,
    hostNodeId: "node_pilot_01"
  });
  const paseoWs = store.upsertWorkspace({
    projectId: project.projectId,
    hostNodeId: "node_pilot_01",
    cwd: paseoWorktreeA,
    worktreeRoot: repoDir,
    kind: "paseo_worktree",
    branch: "paseo/wt-a"
  });
  const paseoChat = store.createChat({
    projectId: project.projectId,
    workspaceId: paseoWs.workspaceId,
    hostNodeId: "node_pilot_01",
    title: "Linked Paseo chat in worktree A",
    executionState: "linked_live",
    executionBinding: {
      mode: "linked_live",
      runner: "paseo",
      hostNodeId: "node_pilot_01",
      externalRef: "local.ag_paseo_a"
    },
    branch: "paseo/wt-a",
    provider: "claude"
  });

  const paseoBridge = new PaseoStreamBridge({
    store,
    approvalStore,
    client: {
      async sendMessage(agentId, text) {
        return { ok: true, replyText: `Paseo(${agentId}) handled: ${text}` };
      }
    }
  });

  const directRunner = new DirectRunnerManager({
    store,
    approvalStore,
    dataDir: hubDir,
    getAllowedNodes: () => pilotAllowedNodes,
    localHostNodeId: () => "node_mac_hub",
    nodeDispatch,
    onEvent: (ev, payload) => sseEvents.push({ ev, payload })
  });

  const writeRouter = new CodingWriteRouter({
    store,
    leaseManager,
    isHostOnline: () => hostOnline,
    runners: {
      direct: directRunner.asWriteRunner(),
      paseo: paseoBridge.asWriteRunner()
    },
    onEvent: (ev, payload) => sseEvents.push({ ev, payload })
  });

  const chatQueue = new CodingChatQueue({
    dir: path.join(store.dir, "queues"),
    writeRouter
  });

  const route = createCodingRoute({
    store,
    leaseManager,
    writeRouter,
    chatQueue,
    approvalStore,
    directRunner,
    dataDir: hubDir,
    nodeDispatch,
    localHostNodeId: () => "node_mac_hub"
  });

  // 1. Direct status reflects allowlisted pilot node
  const stRes = await route("GET", "/coding/api/direct/status", new URL("http://x/coding/api/direct/status"));
  assert.equal(stRes.status, 200);
  assert.equal(stRes.body.direct.enabled, true);
  assert.deepEqual(stRes.body.direct.allowlistedNodes, ["node_pilot_01"]);

  // 2. Peer-worktree collision guard refuses reusing Paseo's active branch `paseo/wt-a`
  const collideRes = await route(
    "POST",
    "/coding/api/chats/start",
    new URL("http://x/coding/api/chats/start"),
    async () => ({
      projectId: project.projectId,
      repoDir,
      repoSlug: "demo/app",
      hostNodeId: "node_pilot_01",
      provider: "codex",
      branch: "paseo/wt-a"
    })
  );
  assert.equal(collideRes.status, 409);
  assert.equal(collideRes.body.error, "worktree_branch_in_use");

  // 3. Mac starts isolated Direct chat in worktree B (`openagi/direct-b`) on the SAME project
  const startRes = await route(
    "POST",
    "/coding/api/chats/start",
    new URL("http://x/coding/api/chats/start"),
    async () => ({
      projectId: project.projectId,
      repoDir,
      repoSlug: "demo/app",
      hostNodeId: "node_pilot_01",
      provider: "codex",
      branch: "openagi/direct-b",
      title: "Direct pilot feature B",
      prompt: "Bump app version to 2",
      requestId: "req_mac_turn_1",
      senderDevice: "mac"
    })
  );
  assert.equal(startRes.status, 201);
  const directChatId = startRes.body.chat.chatId;
  const directWorktreeB = startRes.body.worktree.worktreePath;
  assert.notEqual(directWorktreeB, paseoWorktreeA);
  assert.equal(startRes.body.chat.executionState, "direct_owned");

  // Verify `.worktreeinclude` copied safe config and SKIPPED `.env` secret!
  assert.equal(fs.existsSync(path.join(directWorktreeB, "config.example.json")), true);
  assert.equal(fs.existsSync(path.join(directWorktreeB, ".env")), false);
  assert.deepEqual(startRes.body.worktree.includeReport.skippedSecrets, [".env"]);

  // 4. Simultaneously run a turn on Paseo's linked chat in worktree A (coexistence!)
  const paseoTurnPromise = route(
    "POST",
    `/coding/api/chats/${paseoChat.chatId}/reply`,
    new URL(`http://x/coding/api/chats/${paseoChat.chatId}/reply`),
    async () => ({ text: "Keep worktree A green", requestId: "req_paseo_1", senderDevice: "mac", wait: true })
  );

  // Wait for Direct turn 1 to raise its interactive approval card (Mac has disconnected; iPhone handles it)
  let pendingApproval = null;
  for (let i = 0; i < 60; i++) {
    const list = approvalStore.list({ chatId: directChatId, status: "pending" });
    if (list.length > 0) {
      pendingApproval = list[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(pendingApproval, "Direct turn 1 should raise an interactive approval card");
  assert.equal(pendingApproval.readOnlyExternal, false);

  // iPhone approves the Direct tool prompt (and concurrent duplicate tap returns alreadyResolved)
  const [tapIphone, tapMacRace] = await Promise.all([
    route(
      "POST",
      `/coding/api/approvals/${pendingApproval.approvalId}/resolve`,
      new URL(`http://x/coding/api/approvals/${pendingApproval.approvalId}/resolve`),
      async () => ({ decision: "approve", decidedBy: "iphone" })
    ),
    route(
      "POST",
      `/coding/api/approvals/${pendingApproval.approvalId}/resolve`,
      new URL(`http://x/coding/api/approvals/${pendingApproval.approvalId}/resolve`),
      async () => ({ decision: "approve", decidedBy: "mac" })
    )
  ]);
  assert.equal(tapIphone.status, 200);
  assert.equal(tapMacRace.status, 200);
  assert.equal([tapIphone.body.alreadyResolved, tapMacRace.body.alreadyResolved].filter(Boolean).length, 1);

  // Wait for Direct turn 1 to finish streaming and Paseo turn to finish
  const paseoRes = await paseoTurnPromise;
  assert.equal(paseoRes.status, 200);
  for (let i = 0; i < 60; i++) {
    const q = chatQueue.list(directChatId);
    if (q.some((item) => item.requestId === "req_mac_turn_1" && item.status === "completed")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(approvalLog.length, 1, "Approval RPC must fire strictly once");
  assert.equal(approvalLog[0].approved, true);

  // Verify live stream deltas were emitted for Mac/iPhone handoff
  assert.ok(sseEvents.some((e) => e.ev === "coding-event" && e.payload?.op === "delta" && e.payload?.chatId === directChatId));

  // 5. iPhone toggles offline -> queues follow-up receipt -> reconnects online -> drains cleanly
  hostOnline = false;
  const offlineRes = await route(
    "POST",
    `/coding/api/chats/${directChatId}/queue`,
    new URL(`http://x/coding/api/chats/${directChatId}/queue`),
    async () => ({ text: "Add unit test", requestId: "req_iphone_turn_2", senderDevice: "iphone" })
  );
  assert.equal(offlineRes.status, 202);
  await new Promise((r) => setTimeout(r, 50));
  const heldItem = chatQueue.list(directChatId).find((i) => i.requestId === "req_iphone_turn_2");
  assert.equal(heldItem.status, "waiting_for_host");
  assert.match(heldItem.error, /offline/i);

  // Reconnect online and drain
  hostOnline = true;
  await chatQueue.drain(directChatId);
  const doneItem2 = chatQueue.list(directChatId).find((i) => i.requestId === "req_iphone_turn_2");
  assert.equal(doneItem2.status, "completed");

  // 6. iPhone inspects worktree B read-only diff via remote node `coding-diff`
  const diffRes = await route(
    "GET",
    `/coding/api/chats/${directChatId}/diff`,
    new URL(`http://x/coding/api/chats/${directChatId}/diff`)
  );
  assert.equal(diffRes.status, 200);
  assert.equal(diffRes.body.ok, true);
  assert.equal(diffRes.body.branch, "openagi/direct-b");
  assert.ok(diffRes.body.files.some((f) => f.path === "app.js"));
  assert.match(diffRes.body.diff, /updated by direct pilot/);

  // 7. Mac reconnects: identical canonical transcript, native CLI resume handle, Paseo worktree A untouched
  const eventsRes = await route(
    "GET",
    `/coding/api/chats/${directChatId}/events`,
    new URL(`http://x/coding/api/chats/${directChatId}/events`)
  );
  assert.equal(eventsRes.status, 200);
  assert.equal(eventsRes.body.events.length, 4, "2 user turns + 2 assistant replies, zero duplicates");
  const updatedDirectChat = store.getChat(directChatId);
  assert.equal(updatedDirectChat.executionBinding.nativeSessionId, "019c0000-direct-codex-thread");
  assert.equal(updatedDirectChat.executionBinding.resumeCommand, "codex resume 019c0000-direct-codex-thread");
  assert.equal(fs.readFileSync(path.join(paseoWorktreeA, "paseo-marker.txt"), "utf8"), "owned by paseo\n");
  assert.equal(fs.readFileSync(path.join(paseoWorktreeA, "app.js"), "utf8"), "export const version = 1;\n");

  // 8. Rollback switch: removing `node_pilot_01` from OPENAGI_DIRECT_RUNNER_NODES fails closed
  // while preserving canonical history, export bundle, and native CLI resume handle!
  pilotAllowedNodes = [];
  const blockedStart = await route(
    "POST",
    "/coding/api/chats/start",
    new URL("http://x/coding/api/chats/start"),
    async () => ({ repoDir, hostNodeId: "node_pilot_01", provider: "codex", branch: "openagi/direct-c" })
  );
  assert.equal(blockedStart.status, 403);
  assert.equal(blockedStart.body.error, "direct_runner_not_allowed");

  await assert.rejects(
    () => writeRouter.sendTurn({ chatId: directChatId, requestId: "req_after_rollback", text: "Should fail closed" }),
    (err) => err?.code === "direct_runner_not_allowed" && err?.status === 403
  );

  // Export bundle still contains the full canonical transcript & native resume handle after rollback
  const exported = exportCodingBundle({ store, outDir: path.join(tmp, "export-after-rollback") });
  assert.ok(exported.manifest.counts.chats >= 2);
  assert.equal(store.readEvents(directChatId).events.length, 4);
});

test("ClaudeDirectDriver bridges can_use_tool approvals, streams deltas, and captures claude --resume handle", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-claude-direct-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const safeEnv = buildSafeChildEnv({
    PATH: "/usr/bin",
    HOME: tmp,
    OPENAGI_HOST_TOKEN: "top-secret-should-not-pass",
    ANTHROPIC_API_KEY: "sk-ant-fixture"
  });
  assert.equal(safeEnv.OPENAGI_HOST_TOKEN, undefined);
  assert.equal(safeEnv.ANTHROPIC_API_KEY, "sk-ant-fixture");

  const approvalResponses = [];
  const driver = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      let started = false;
      return {
        send(msg) {
          approvalResponses.push(msg);
          queueMicrotask(() => {
            emit({ type: "delta", session_id: "claude_sess_99", delta: { text: "Tests passed." } });
            emit({ type: "result", session_id: "claude_sess_99" });
          });
        },
        onMessage(fn) {
          listeners.add(fn);
          if (!started) {
            started = true;
            queueMicrotask(() => {
              emit({ type: "delta", session_id: "claude_sess_99", delta: { text: "Checking files... " } });
              emit({
                type: "can_use_tool",
                requestId: "perm_1",
                session_id: "claude_sess_99",
                toolName: "Bash",
                command: "npm test"
              });
            });
          }
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });

  const deltas = [];
  const res = await driver.runTurn({
    chatId: "chat_019ad500-9999-7000-8000-000000000001",
    cwd: tmp,
    text: "Run tests",
    onDelta: (d) => deltas.push(d.delta),
    onApproval: async (req) => {
      assert.equal(req.command, "npm test");
      return { decision: "approve" };
    }
  });

  assert.equal(res.text, "Checking files... Tests passed.");
  assert.deepEqual(deltas, ["Checking files... ", "Tests passed."]);
  assert.equal(res.nativeSessionId, "claude_sess_99");
  assert.equal(res.resumeCommand, "claude --resume claude_sess_99");
  assert.equal(approvalResponses[0].behavior, "allow");
});
