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
import { ClaudeDirectDriver, buildClaudeSpawnArgs } from "../src/coding/direct-runner/claude-direct.js";
import { CodexDirectDriver, buildSafeChildEnv } from "../src/coding/direct-runner/codex-direct.js";
import { listGitWorktrees, provisionDirectWorktree } from "../src/coding/direct-runner/worktree.js";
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
import { createDurableRuntime, createHostedInterface } from "../src/index.js";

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

test("ChatGPT-only direct Codex rejects API billing before resuming or submitting a turn", async () => {
  const calls = [];
  const driver = new CodexDirectDriver({
    env: { OPENAGI_DIRECT_CODEX_CHATGPT_ONLY: "1", OPENAI_API_KEY: "unused", CODEX_LB_API_KEY: "unused", OPENAI_BASE_URL: "http://example.invalid" },
    transportFactory: async ({ env, subscriptionOnly }) => {
      assert.equal(subscriptionOnly, true);
      assert.deepEqual(env, {});
      let emit;
      return {
        onMessage: fn => { emit = fn; },
        onExit() {}, onError() {}, close() {},
        send(msg) {
          calls.push(msg.method);
          if (msg.id != null) queueMicrotask(() => emit({ id: msg.id, result: { account: { type: "apiKey" } } }));
        }
      };
    }
  });
  await assert.rejects(() => driver.runTurn({ chatId: "test", threadId: "previous", text: "private prompt" }), /ChatGPT sign-in/);
  assert.deepEqual(calls, ["initialize", "initialized", "account/read"]);
});

test("a proxy thread rejected on ChatGPT resume carries context to one new handle, without replay", async () => {
  const calls = [], handles = [];
  const driver = new CodexDirectDriver({
    env: { OPENAGI_DIRECT_CODEX_CHATGPT_ONLY: "1" },
    transportFactory: async () => {
      let emit;
      return {
        onMessage: fn => { emit = fn; }, close() {},
        send({ id, method, params }) {
          if (id == null) return;
          calls.push({ method, params });
          const result = {
            initialize: {}, "account/read": { account: { type: "chatgpt" } },
            "thread/start": { thread: { id: "new" } }, "turn/start": { turn: { id: "first" } }
          }[method];
          queueMicrotask(() => {
            if (method === "thread/resume") emit({ id, error: { message: "Cannot change this thread's model provider from `codex-lb` to `openai` on resume." } });
            else emit({ id, result });
            if (method === "turn/start") emit({ method: "turn/completed", params: { turn: { status: "completed" } } });
          });
        }
      };
    }
  });
  await driver.runTurn({ chatId: "same", threadId: "old", text: "Verify only", recoveryBrief: () => "PR already filed", onSession: id => handles.push(id) });
  assert.deepEqual(handles, ["new"]);
  assert.deepEqual(calls.map(c => c.method), ["initialize", "account/read", "thread/resume", "thread/start", "turn/start"]);
  assert.equal(calls[3].params.modelProvider, "openai");
  assert.equal(calls[4].params.threadId, "new");
  assert.match(calls[4].params.input[0].text, /PR already filed[\s\S]*Verify only/);
});

function createFakeCodexTransportFactory({ onTurnWriteFile = null, approvalLog = [], turnParams = [] } = {}) {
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
          turnParams.push(msg.params);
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
  const turnParams = [];
  const codexDriver = new CodexDirectDriver({
    env: { ...process.env, OPENAGI_INTERNAL_SECRET: "must-never-leak" },
    transportFactory: createFakeCodexTransportFactory({
      turnParams,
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
    // Enforce strict JSON round-trip (just like NodeControlBroker over HTTP/WS).
    const wirePayload = JSON.parse(JSON.stringify(payload ?? {}));
    let out;
    if (capability === CODING_DIRECT_CAPABILITY_ID) out = await remoteDirectCap.invoke(operation, wirePayload);
    else if (capability === CODING_DIFF_CAPABILITY_ID) out = await remoteDiffCap.invoke(operation, wirePayload);
    else throw new Error(`Unexpected capability: ${capability}`);
    return JSON.parse(JSON.stringify(out));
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
    hostNodeId: "node_pilot_01",
    serverId: "local",
    clientFactory: () => ({
      connect: async () => {},
      close: async () => {},
      agents: {
        async sendPrompt(agentId, { prompt }) {
          return { ok: true, replyText: `Paseo(${agentId}) handled: ${prompt}` };
        }
      }
    })
  });
  await paseoBridge.connect();
  t.after(() => paseoBridge.close());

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

  const resolvePath = `/coding/api/approvals/${pendingApproval.approvalId}/resolve`;
  const missing = await route("POST", resolvePath, new URL(resolvePath, "http://x"), async () => ({}));
  assert.equal(missing.status, 400);
  assert.equal(approvalStore.get(pendingApproval.approvalId).status, "pending");
  assert.equal(approvalLog.length, 0);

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
  store.updateChat(directChatId, { executionBinding: {
    ...store.getChat(directChatId).executionBinding,
    model: "gpt-6.2-astra", effort: "xhigh", serviceTier: "ultrafast"
  } });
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
  assert.equal(turnParams[1].model, "gpt-6.2-astra");
  assert.equal(turnParams[1].effort, "xhigh");
  assert.equal(turnParams[1].serviceTier, "ultrafast");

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

test("Codex child events cannot finish or rebind a coordinator turn", async () => {
  const sessions = [];
  const deltas = [];
  const driver = new CodexDirectDriver({
    transportFactory: async () => {
      let emit;
      return {
        onMessage(fn) { emit = fn; return () => {}; },
        close() {},
        send(msg) {
          if (msg.id == null) return;
          queueMicrotask(() => {
            emit({ id: msg.id, result: msg.method === "turn/start" ? { turnId: "main-turn" } : {} });
            if (msg.method !== "turn/start") return;
            queueMicrotask(() => {
              emit({ method: "turn/started", params: { threadId: "worker", turn: { id: "child" } } });
              emit({ method: "item/agentMessage/delta", params: { threadId: "worker", delta: "worker progress" } });
              emit({ method: "item/completed", params: { threadId: "worker", item: { type: "agentMessage", id: "partial", text: "partial" } } });
              emit({ method: "turn/completed", params: { threadId: "worker", turn: { id: "child", status: "completed" } } });
              emit({ method: "error", params: { threadId: "another-worker", message: "child error" } });
              emit({ method: "turn/completed", params: { threadId: "parent", turn: { id: "previous", status: "failed" } } });
              emit({ method: "turn/completed", params: { threadId: "parent", text: "Coordinator finished", turn: { id: "main-turn", status: "completed" } } });
            });
          });
        }
      };
    }
  });
  const result = await driver.runTurn({
    chatId: "qa", threadId: "parent", cwd: process.cwd(), text: "review",
    onSession: (id) => sessions.push(id), onDelta: ({delta}) => deltas.push(delta)
  });
  assert.equal(result.nativeSessionId, "parent");
  assert.equal(result.text, "Coordinator finished");
  assert.equal(deltas.join(""), "Coordinator finished");
  assert.ok(!sessions.includes("worker"));
  assert.deepEqual(result.assistantMessages.map(m => m.text), ["Coordinator finished"]);
});

test("startup repairs an accidentally adopted child only with same-chat parent evidence", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-parent-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const codexHome = path.join(dataDir, "codex");
  const sessions = path.join(codexHome, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const parent = "01a2686a-4444-7777-8888-000000000001";
  const child = "01a2686a-4444-7777-8888-000000000002";
  const chatId = "chat_01a2686a-4444-7777-8888-000000000003";
  const file = path.join(dataDir, "coding", "chats", chatId, "meta.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const link = (id, source, cwd) => {
    const sourcePath = path.join(sessions, "rollout-test-" + id + ".jsonl");
    fs.writeFileSync(sourcePath, JSON.stringify({ type: "session_meta", payload: { id, source, cwd } }));
    return { sourceKind: "codex", role: "transcript_backfill", hostNodeId: "local", externalId: id, sourcePath };
  };
  const provenance = [
    link(parent, "vscode", "/other"),
    link(child, { subagent: { thread_spawn: { depth: 1, parent_thread_id: parent } } }, "/project")
  ];
  fs.writeFileSync(file, JSON.stringify({
    chatId, provenance, executionState: "direct_owned", hostNodeId: "local",
    executionBinding: { runner: "direct", provider: "codex", hostNodeId: "local", nativeSessionId: child },
    metadata: { nativeSessionId: child }
  }));
  const read = async () => {
    const store = new CodingStore({ dataDir, codexHome });
    await store.ready;
    try { return store.getChat(chatId).executionBinding.nativeSessionId; }
    finally { await store.close(); }
  };
  assert.equal(await read(), child);
  link(parent, "vscode", "/project");
  assert.equal(await read(), parent);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).metadata.resumeCommand, "codex resume " + parent);
  assert.equal(await read(), parent);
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
  assert.equal(deltas.join(""), "Checking files... Tests passed.");
  assert.equal(res.nativeSessionId, "claude_sess_99");
  assert.equal(res.resumeCommand, "claude --resume claude_sess_99");
  assert.equal(approvalResponses[0].behavior, "allow");
});

test("PR #429 regressions: spawn error & premature exit, symlinked .worktreeinclude escape, split-delta secret redaction, pre-turn cancellation, and Claude is_error rejection", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-reg-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Missing binary spawn ENOENT rejects cleanly without crashing Node (Codex + Claude)
  const missingCodex = new CodexDirectDriver({ binary: "definitely-not-a-real-codex-binary-xyz" });
  await assert.rejects(
    () => missingCodex.runTurn({ chatId: "chat_missing_1", cwd: tmp, text: "hi" }),
    /codex_spawn_error/
  );
  const missingClaude = new ClaudeDirectDriver({ binary: "definitely-not-a-real-claude-binary-xyz" });
  await assert.rejects(
    () => missingClaude.runTurn({ chatId: "chat_missing_2", cwd: tmp, text: "hi" }),
    /claude_spawn_error/
  );

  // Premature child exit rejects pending RPC instead of hanging
  const prematureCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const exitListeners = new Set();
      return {
        send() {
          queueMicrotask(() => { for (const fn of exitListeners) fn(1, null, "fatal"); });
        },
        onMessage() { return () => {}; },
        onExit(fn) { exitListeners.add(fn); return () => exitListeners.delete(fn); },
        close() {}
      };
    }
  });
  await assert.rejects(
    () => prematureCodex.runTurn({ chatId: "chat_exit_1", cwd: tmp, text: "hi" }),
    /codex_exited_prematurely/
  );

  // 2. Symlinked directory ancestor in .worktreeinclude must be rejected
  const outsideDir = path.join(tmp, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "private.txt"), "top-secret-outside-repo\n", "utf8");
  const repoDir = initTempGitRepo(tmp);
  fs.symlinkSync(outsideDir, path.join(repoDir, "alias"));
  fs.appendFileSync(path.join(repoDir, ".worktreeinclude"), "alias/private.txt\n", "utf8");
  const { provisionDirectWorktree } = await import("../src/coding/direct-runner/worktree.js");
  const wt = await provisionDirectWorktree({
    repoDir,
    dataDir: path.join(tmp, "wt-data"),
    projectSlug: "symlink-test",
    branch: "openagi/symlink-guard"
  });
  assert.equal(fs.existsSync(path.join(wt.worktreePath, "alias", "private.txt")), false, "symlinked ancestor escape must not copy outside file");

  // 3. Split-delta secret redaction never leaks raw key fragments in streaming callbacks
  const leakedChunks = [];
  const splitCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "t_split" } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_s" } });
              emit({ jsonrpc: "2.0", method: "turn/delta", params: { delta: "Token is sk-" } });
              emit({ jsonrpc: "2.0", method: "turn/delta", params: { delta: "proj-SPLITSECRET1234567890abcdef done." } });
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t_split" } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const splitRes = await splitCodex.runTurn({
    chatId: "chat_split",
    cwd: tmp,
    text: "echo",
    onDelta: (d) => leakedChunks.push(d.delta)
  });
  const combinedStream = leakedChunks.join("");
  assert.equal(combinedStream.includes("SPLITSECRET1234567890"), false, "streamed deltas must never leak split credentials");
  assert.equal(splitRes.text.includes("SPLITSECRET1234567890"), false);

  // 4. Cancellation during startup (while initialize is pending) prevents turn/start from ever being submitted
  let releaseInit;
  let turnStartCalled = false;
  const cancelCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") {
            releaseInit = () => emit({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "turn/start") {
            turnStartCalled = true;
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const abortCtrl = new AbortController();
  const pendingTurn = cancelCodex.runTurn({
    chatId: "chat_cancel_init",
    cwd: tmp,
    text: "Should never submit",
    signal: abortCtrl.signal
  });
  for (let i = 0; i < 20 && !releaseInit; i++) await new Promise((r) => setTimeout(r, 10));
  abortCtrl.abort();
  releaseInit();
  const cancelRes = await pendingTurn;
  assert.equal(cancelRes.interrupted, true);
  assert.equal(turnStartCalled, false, "cancelled turn must never submit turn/start");

  // 5. Claude terminal result with is_error: true rejects instead of resolving ok
  const errClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            for (const l of listeners) l({ type: "result", is_error: true, result: "Claude rate limit reached" });
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });
  await assert.rejects(
    () => errClaude.runTurn({ chatId: "chat_claude_err", cwd: tmp, text: "hi" }),
    /rate limit/i
  );
});

test("PR #429 round-2 regressions: cached coding-direct capability, /chats/start async receipt, .npmrc worktree exclusion, Codex v2 approvals & errors, and Claude stream_event + array content", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r2-"));
  const repoDir = initTempGitRepo(tmp);
  fs.writeFileSync(path.join(repoDir, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_SECRET_TOKEN_123456\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), "config.example.json\n.env\n.npmrc\n", "utf8");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Hosted interface caches CODING_DIRECT_CAPABILITY_ID across start_turn -> poll_turn
  const hostedDir = path.join(tmp, "hosted-direct");
  fs.mkdirSync(hostedDir, { recursive: true });
  const hostedRuntime = { tools: { register() {}, unregister() {} } };
  const fakeCodexDriver = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_cached_1" } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_cached_1" } });
              emit({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Cached direct reply" } });
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_cached_1", turn: { status: "completed" } } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const app = createHostedInterface(hostedRuntime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDir,
    codingNodeEnabled: true,
    codingDirectOptions: { codexDriver: fakeCodexDriver, getAllowedNodes: () => new Set(["*"]) }
  });
  await app.listen();
  t.after(async () => { await app.close(); });
  const caps = await hostedRuntime.nodeCapabilities.refresh();
  const localNodeId = caps[0]?.nodeId;
  const startedRemote = await hostedRuntime.nodeCapabilities.dispatch(localNodeId, CODING_DIRECT_CAPABILITY_ID, "start_turn", {
    chatId: "cht_cached_cap",
    provider: "codex",
    cwd: repoDir,
    text: "Hello cached capability"
  });
  assert.ok(startedRemote.turnId);
  let polled = null;
  for (let i = 0; i < 30; i++) {
    polled = await hostedRuntime.nodeCapabilities.dispatch(localNodeId, CODING_DIRECT_CAPABILITY_ID, "poll_turn", {
      turnId: startedRemote.turnId,
      deltaCursor: 0
    });
    if (polled.status === "completed") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(polled.status, "completed");
  assert.equal(polled.result.text, "Cached direct reply");

  // 2 & 3. POST /coding/api/chats/start async returns valid receipt AND .npmrc is excluded from worktree
  const store = new CodingStore({ dataDir: path.join(tmp, "hub-r2") });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r2") });
  const approvals = new CodingApprovalStore({ dir: path.join(tmp, "apr-r2") });
  t.after(() => store.close());
  const directMgr = new DirectRunnerManager({
    store,
    approvalStore: approvals,
    dataDir: path.join(tmp, "hub-r2"),
    codexDriver: fakeCodexDriver,
    getAllowedNodes: () => new Set(["local"]),
    localHostNodeId: () => "local"
  });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { direct: directMgr.asWriteRunner() }
  });
  const queue = new CodingChatQueue({ dir: path.join(tmp, "queue-r2"), writeRouter: router });
  t.after(() => queue.close());
  const route = createCodingRoute({
    store,
    dataDir: path.join(tmp, "hub-r2"),
    leaseManager: leases,
    chatQueue: queue,
    writeRouter: router,
    approvalStore: approvals,
    directRunner: directMgr
  });
  const startRes = await route(
    "POST",
    "/coding/api/chats/start",
    new URL("http://x/coding/api/chats/start"),
    async () => ({
      repoDir,
      branch: "openagi/r2-npmrc-test",
      provider: "codex",
      prompt: "Check async receipt",
      requestId: "req_start_async_1",
      wait: false
    })
  );
  assert.equal(startRes.status, 201);
  assert.ok(startRes.body.receipt, "expected non-null receipt on async /chats/start");
  assert.equal(startRes.body.receipt.requestId, "req_start_async_1");
  assert.equal(startRes.body.worktree.includeReport.skippedSecrets.includes(".npmrc"), true, ".npmrc must be excluded by default");
  assert.equal(fs.existsSync(path.join(startRes.body.worktree.worktreePath, ".npmrc")), false);
  // Wait briefly for background drain to settle before cleanup
  for (let i = 0; i < 25; i++) {
    const item = queue.list(startRes.body.chat.chatId).find((x) => x.requestId === "req_start_async_1");
    if (item?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 20));
  }

  // 4. Codex v2 approvals (`item/commandExecution/requestApproval` & `item/fileChange/requestApproval`) return `{ decision: "accept" | "decline" }`
  const v2Responses = [];
  const v2Codex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.id != null && !msg.method && (msg.result || msg.error)) {
            v2Responses.push(msg);
            return;
          }
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_v2" } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(async () => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_v2" } });
              emit({
                jsonrpc: "2.0",
                id: 701,
                method: "item/commandExecution/requestApproval",
                params: { command: ["npm", "test"], reason: "Run unit tests" }
              });
              emit({
                jsonrpc: "2.0",
                id: 702,
                method: "item/fileChange/requestApproval",
                params: { reason: "Edit app.js", changes: [{ path: "app.js", diff: "+export const v = 2;" }] }
              });
              emit({ jsonrpc: "2.0", id: 703, method: "unknown/request" });
              for (let i = 0; i < 20 && v2Responses.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_v2", turn: { status: "completed" } } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const seenKinds = [];
  await v2Codex.runTurn({
    chatId: "chat_v2_apr",
    cwd: tmp,
    text: "run",
    onApproval: async (req) => {
      seenKinds.push(req.kind);
      return { decision: req.kind === "command" ? "approve" : "deny" };
    }
  });
  assert.deepEqual(seenKinds, ["command", "file_change"]);
  assert.deepEqual(v2Responses.find((r) => r.id === 701)?.result, { decision: "accept" });
  assert.deepEqual(v2Responses.find((r) => r.id === 702)?.result, { decision: "decline" });
  assert.equal(v2Responses.find((r) => r.id === 703)?.error.code, -32601);

  // 6. Codex v2 `error` notification AND `turn/completed` with `turn.status === "failed"` reject
  const failNotifCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_err" } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_err" } });
              emit({ jsonrpc: "2.0", method: "error", params: { error: { message: "Model quota exhausted" } } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  await assert.rejects(() => failNotifCodex.runTurn({ chatId: "chat_v2_err1", cwd: tmp, text: "hi" }), /quota exhausted/i);

  const failCompletedCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_err2" } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_err2" } });
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_err2", turn: { status: "failed", error: { message: "Sandbox policy violation" } } } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  await assert.rejects(() => failCompletedCodex.runTurn({ chatId: "chat_v2_err2", cwd: tmp, text: "hi" }), /Sandbox policy violation/i);

  // 5. Claude stream_event partial deltas AND assistant array content blocks
  const claudeDeltas = [];
  const streamEventClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            for (const l of listeners) {
              l({ type: "stream_event", session_id: "cls_v2", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });
              l({ type: "stream_event", session_id: "cls_v2", event: { type: "content_block_delta", delta: { type: "text_delta", text: "world!" } } });
              l({ type: "assistant", session_id: "cls_v2", message: { content: [{ type: "text", text: "Hello world!" }] } });
              l({ type: "result", session_id: "cls_v2", result: "Hello world!" });
            }
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });
  const claudeRes1 = await streamEventClaude.runTurn({
    chatId: "chat_claude_stream",
    cwd: tmp,
    text: "hi",
    onDelta: (d) => claudeDeltas.push(d.delta)
  });
  assert.equal(claudeRes1.text, "Hello world!");
  assert.equal(claudeDeltas.join(""), "Hello world!");

  // Array assistant.message.content without partial stream_events
  const arrayOnlyClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            for (const l of listeners) {
              l({ type: "assistant", session_id: "cls_arr", message: { content: [{ type: "text", text: "Part A. " }, { type: "text", text: "Part B." }] } });
              l({ type: "result", session_id: "cls_arr", result: "Part A. Part B." });
            }
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });
  const claudeRes2 = await arrayOnlyClaude.runTurn({ chatId: "chat_claude_arr", cwd: tmp, text: "hi" });
  assert.equal(claudeRes2.text, "Part A. Part B.");
});

test("PR #429 round-3 regressions: nested Codex turn.id interrupt, Claude bidirectional control_request/control_response, and throwing onDelta cleanup", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r3-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Codex turn/start nested `{ turn: { id } }` populates activeTurnId so abort sends turn/interrupt
  const sentMsgs = [];
  const nestedCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          sentMsgs.push(msg);
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_nested_1" } } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_nested_42" } } }));
          } else if (msg.method === "turn/interrupt") {
            queueMicrotask(() => emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_nested_1", turn: { status: "interrupted" } } }));
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const abortCtrl = new AbortController();
  const runP = nestedCodex.runTurn({ chatId: "chat_nested", cwd: tmp, text: "long job", signal: abortCtrl.signal });
  for (let i = 0; i < 20 && !sentMsgs.some((m) => m.method === "turn/start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 10));
  abortCtrl.abort();
  const nestedRes = await runP;
  assert.equal(nestedRes.interrupted, true);
  const interruptReq = sentMsgs.find((m) => m.method === "turn/interrupt");
  assert.ok(interruptReq, "expected turn/interrupt to be sent");
  assert.equal(interruptReq.params.threadId, "thr_nested_1");
  assert.equal(interruptReq.params.turnId, "turn_nested_42");

  // 2. Claude bidirectional control_request / control_response protocol + spawn args
  const spawnArgs = buildClaudeSpawnArgs({ sessionId: "sess_1", model: "claude-sonnet-4-5" });
  assert.ok(spawnArgs.includes("--input-format"));
  assert.ok(spawnArgs.includes("--permission-prompt-tool"));
  assert.ok(spawnArgs.includes("stdio"));

  const claudeSent = [];
  const ctrlClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          claudeSent.push(msg);
          if (msg.type === "control_response" && claudeSent.length === 2) {
            queueMicrotask(() => emit({ type: "result", session_id: "cls_ctrl", result: "Done after approvals" }));
          }
        },
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            emit({
              type: "control_request",
              request_id: "ctrl_1",
              request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" } }
            });
            emit({
              type: "control_request",
              request_id: "ctrl_2",
              request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: "app.js" } }
            });
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });
  const aprCalls = [];
  const ctrlRes = await ctrlClaude.runTurn({
    chatId: "chat_claude_ctrl",
    cwd: tmp,
    text: "run",
    onApproval: async (req) => {
      aprCalls.push(req);
      return { decision: req.command ? "approve" : "deny" };
    }
  });
  assert.equal(ctrlRes.text, "Done after approvals");
  assert.equal(aprCalls.length, 2);
  const resp1 = claudeSent.find((m) => m.response?.request_id === "ctrl_1");
  const resp2 = claudeSent.find((m) => m.response?.request_id === "ctrl_2");
  assert.equal(resp1?.type, "control_response");
  assert.equal(resp1?.response?.subtype, "success");
  assert.equal(resp1?.response?.response?.behavior, "allow");
  assert.deepEqual(resp1?.response?.response?.updatedInput, { command: "npm test" });
  assert.equal(resp2?.response?.response?.behavior, "deny");

  // 3. Throwing onDelta callback (e.g. LeaseConflictError) rejects runTurn & cleans up transport without unhandledRejection
  let codexClosed = false;
  const throwCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_throw" } } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_throw" } } });
              emit({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Hello lease lost" } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() { codexClosed = true; }
      };
    }
  });
  await assert.rejects(
    () => throwCodex.runTurn({
      chatId: "chat_throw_codex",
      cwd: tmp,
      text: "hi",
      onDelta: () => { throw new Error("lease_lost_codex"); }
    }),
    /lease_lost_codex/
  );
  assert.equal(codexClosed, true, "codex transport must be closed when onDelta throws");

  let claudeClosed = false;
  let claudeInterrupted = false;
  const throwClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            for (const l of listeners) {
              l({ type: "stream_event", session_id: "cls_throw", event: { type: "content_block_delta", delta: { text: "Hello lease lost" } } });
            }
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() { claudeInterrupted = true; },
        close() { claudeClosed = true; }
      };
    }
  });
  await assert.rejects(
    () => throwClaude.runTurn({
      chatId: "chat_throw_claude",
      cwd: tmp,
      text: "hi",
      onDelta: () => { throw new Error("lease_lost_claude"); }
    }),
    /lease_lost_claude/
  );
  assert.equal(claudeInterrupted, true);
  assert.equal(claudeClosed, true, "claude transport must be closed when onDelta throws");
});

test("PR #429 round-4 regressions: destination symlink rejection, dot-segment worktree rejection, remote poll-failure fencing, Claude --print flag, and retryable Codex error notifications", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r4-"));
  const repoDir = initTempGitRepo(tmp);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Committed symlink in base commit replaced by regular file in checkout MUST NOT overwrite external target
  const externalVictim = path.join(tmp, "external-victim.txt");
  fs.writeFileSync(externalVictim, "ORIGINAL_UNTOUCHED", "utf8");
  fs.symlinkSync(externalVictim, path.join(repoDir, "included.txt"));
  fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), "included.txt\n", "utf8");
  execFileSync("git", ["add", "included.txt", ".worktreeinclude"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "commit symlink"], { cwd: repoDir, stdio: "ignore" });
  // Replace symlink in working checkout with a regular file containing attacker payload
  fs.unlinkSync(path.join(repoDir, "included.txt"));
  fs.writeFileSync(path.join(repoDir, "included.txt"), "OVERWRITTEN_BY_ESCAPE", "utf8");

  const { provisionDirectWorktree } = await import("../src/coding/direct-runner/worktree.js");
  const wtRes = await provisionDirectWorktree({
    repoDir,
    dataDir: path.join(tmp, "wt-data"),
    projectSlug: "demo",
    slug: "dest-sym-test",
    branch: "openagi/dest-sym"
  });
  assert.equal(fs.readFileSync(externalVictim, "utf8"), "ORIGINAL_UNTOUCHED", "destination symlink must never be overwritten");
  assert.equal(wtRes.includeReport.copied.includes("included.txt"), false);

  // 2. Dot segments `..` or `.` in projectSlug or slug are rejected before creating dirs
  await assert.rejects(
    () => provisionDirectWorktree({
      repoDir,
      dataDir: path.join(tmp, "wt-dot"),
      projectSlug: "..",
      slug: "escaped",
      branch: "openagi/dot-escape"
    }),
    (e) => e.code === "invalid_worktree_segment" && e.status === 400
  );
  assert.equal(fs.existsSync(path.join(tmp, "escaped")), false);

  // 3. Remote poll failure fences chat so a second turn cannot run concurrently on the same workspace
  let activeCount = 0;
  let maxConcurrent = 0;
  let releaseFirst;
  const firstTurnGate = new Promise((r) => { releaseFirst = r; });
  const slowDriver = {
    async runTurn({ signal }) {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      try {
        await Promise.race([
          firstTurnGate,
          new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
        ]);
        return { text: "done", nativeSessionId: "s1", resumeCommand: null, interrupted: false };
      } finally {
        activeCount -= 1;
      }
    },
    interrupt() {}
  };
  const remoteCap = createCodingDirectCapability({
    hostNodeId: "node_fence",
    dataDir: path.join(tmp, "cap-data"),
    codexDriver: slowDriver,
    getAllowedNodes: () => new Set(["node_fence"])
  });
  let dropPolls = true;
  const store = new CodingStore({ dataDir: path.join(tmp, "hub-fence") });
  t.after(() => store.close());
  const directMgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "hub-fence"),
    getAllowedNodes: () => new Set(["node_fence"]),
    localHostNodeId: () => "node_hub",
    remotePollIntervalMs: 10,
    nodeDispatch: async (_n, _c, op, payload) => {
      if (dropPolls && (op === "poll_turn" || op === "interrupt")) {
        throw new Error("node_disconnected");
      }
      return remoteCap.invoke(op, payload);
    }
  });
  await assert.rejects(
    () => directMgr._runRemoteTurn({
      hostNodeId: "node_fence",
      chatId: "cht_fence_1",
      provider: "codex",
      cwd: repoDir,
      text: "Turn 1",
      emitDelta: () => {}
    }),
    /node_disconnected/
  );
  // While node is still disconnected, starting turn 2 MUST fail closed with remote_turn_termination_unconfirmed
  await assert.rejects(
    () => directMgr._runRemoteTurn({
      hostNodeId: "node_fence",
      chatId: "cht_fence_1",
      provider: "codex",
      cwd: repoDir,
      text: "Turn 2 while disconnected",
      emitDelta: () => {}
    }),
    (e) => e.code === "remote_turn_termination_unconfirmed"
  );
  // Even directly calling start_turn on the capability while Turn 1 is running fails closed with 409
  await assert.rejects(
    () => remoteCap.invoke("start_turn", { chatId: "cht_fence_1", provider: "codex", cwd: repoDir, text: "Direct dup" }),
    (e) => e.code === "remote_turn_already_active" && e.status === 409
  );
  assert.equal(maxConcurrent, 1, "two concurrent remote direct turns must never execute simultaneously");
  // When connectivity returns, hub interrupts Turn 1, confirms termination, and then succeeds on Turn 2!
  dropPolls = false;
  releaseFirst();
  const t2Res = await directMgr._runRemoteTurn({
    hostNodeId: "node_fence",
    chatId: "cht_fence_1",
    provider: "codex",
    cwd: repoDir,
    text: "Turn 2 after recovery",
    emitDelta: () => {}
  });
  assert.equal(t2Res.text, "done");

  // 4. buildClaudeSpawnArgs includes --print
  const args = buildClaudeSpawnArgs();
  assert.ok(args.includes("--print"), "Claude print mode flag --print is required for stream-json & partial messages");

  // 5. Codex transient error notification with willRetry: true keeps turn alive until completion
  const retryCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_retry" } } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_retry" } } });
              emit({ jsonrpc: "2.0", method: "error", params: { willRetry: true, error: { message: "Reconnecting... 1/5" } } });
              emit({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Recovered ok!" } });
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_retry", turn: { status: "completed" } } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const retryRes = await retryCodex.runTurn({ chatId: "chat_retry_ok", cwd: tmp, text: "hi" });
  assert.equal(retryRes.text, "Recovered ok!");
});

test("PR #429 round-5 regressions: lost start_turn ack fences and recovers remote turn, Claude onExit catches throwing onDelta, and direct nativeSessionId triggers writer-lock preflight", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r5-"));
  const repoDir = initTempGitRepo(tmp);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. If start_turn succeeds on the node but the ack times out/is lost, hub retains turnId, fences chat, and interrupts/recovers on reconnect
  let firstTurnAborted = false;
  const waitingDriver = {
    async runTurn({ signal }) {
      await new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          firstTurnAborted = true;
          reject(new Error("aborted_after_lost_ack"));
        }, { once: true });
      });
      return { text: "unreachable" };
    },
    interrupt() {}
  };
  const cap = createCodingDirectCapability({
    hostNodeId: "node_lost_ack",
    dataDir: path.join(tmp, "cap-ack"),
    codexDriver: waitingDriver,
    getAllowedNodes: () => new Set(["node_lost_ack"])
  });
  let dropAckOnce = true;
  let dropInterruptOnce = true;
  const store = new CodingStore({ dataDir: path.join(tmp, "hub-ack") });
  t.after(() => store.close());
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "hub-ack"),
    getAllowedNodes: () => new Set(["node_lost_ack"]),
    localHostNodeId: () => "node_hub",
    remotePollIntervalMs: 10,
    nodeDispatch: async (_n, _c, op, payload) => {
      if (op === "start_turn" && dropAckOnce) {
        dropAckOnce = false;
        // Node accepted start_turn, then network dropped the ack!
        await cap.invoke(op, payload);
        throw new Error("start_ack_timeout");
      }
      if (op === "interrupt" && dropInterruptOnce) {
        dropInterruptOnce = false;
        throw new Error("node_still_offline");
      }
      return cap.invoke(op, payload);
    }
  });
  await assert.rejects(
    () => mgr._runRemoteTurn({ hostNodeId: "node_lost_ack", chatId: "cht_lost_ack", provider: "codex", cwd: repoDir, text: "T1", emitDelta: () => {} }),
    /start_ack_timeout/
  );
  assert.equal(mgr.unconfirmedRemoteTurns.has("cht_lost_ack"), true, "lost start_turn ack must record unconfirmed turn fence");
  // When connectivity returns, confirming termination interrupts the orphaned node turn cleanly!
  await mgr._confirmRemoteTermination("cht_lost_ack");
  assert.equal(firstTurnAborted, true, "orphaned turn from lost start_turn ack must be interrupted on recovery");
  assert.equal(mgr.unconfirmedRemoteTurns.has("cht_lost_ack"), false);

  // 2. Claude onExit catches throwing onDelta while flushing buffered secret prefix and cleans up transport
  let exitClosed = false;
  const exitThrowClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      let msgFn = null;
      let exitFn = null;
      return {
        send() {},
        onMessage(fn) {
          msgFn = fn;
          queueMicrotask(() => {
            // Buffer a partial `sk-` prefix that stays held until exit flush
            msgFn?.({ type: "stream_event", session_id: "cls_exit", event: { type: "content_block_delta", delta: { text: "sk-" } } });
            exitFn?.(0, null, "");
          });
          return () => { msgFn = null; };
        },
        onExit(fn) { exitFn = fn; return () => { exitFn = null; }; },
        interrupt() {},
        close() { exitClosed = true; }
      };
    }
  });
  await assert.rejects(
    () => exitThrowClaude.runTurn({
      chatId: "chat_exit_throw",
      cwd: tmp,
      text: "hi",
      onDelta: () => { throw new Error("lease_lost_in_exit_flush"); }
    }),
    /lease_lost_in_exit_flush/
  );
  assert.equal(exitClosed, true, "claude transport must be closed even when onDelta throws inside onExit");

  // 3. Direct runner persists nativeSessionId in both executionBinding and metadata, and WriteRouter.preflight blocks external writer locks on it
  const fakeCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "thread/start") queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "019c9999-native-lock-id" } } }));
          else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_lock_1" } } });
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "019c9999-native-lock-id", text: "Turn 1 ok" } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const localDir = path.join(tmp, "hub-lock");
  const lockStore = new CodingStore({ dataDir: localDir });
  const lockLeases = new WriterLeaseManager({ dir: path.join(tmp, "leases-lock") });
  t.after(() => lockStore.close());
  const localMgr = new DirectRunnerManager({
    store: lockStore,
    dataDir: localDir,
    codexDriver: fakeCodex,
    getAllowedNodes: () => new Set(["local"]),
    localHostNodeId: () => "local"
  });
  const started = await localMgr.startChat({ repoDir, branch: "openagi/r5-lock", provider: "codex" });
  const activeLocks = new Set();
  const lockRouter = new CodingWriteRouter({
    store: lockStore,
    leaseManager: lockLeases,
    readCodexWriterLocks: () => activeLocks,
    runners: { direct: localMgr.asWriteRunner() }
  });
  await lockRouter.sendTurn({ chatId: started.chat.chatId, requestId: "req_l1", text: "First turn" });
  const afterTurn1 = lockStore.getChat(started.chat.chatId);
  assert.equal(afterTurn1.executionBinding.nativeSessionId, "019c9999-native-lock-id");
  assert.equal(afterTurn1.metadata.nativeSessionId, "019c9999-native-lock-id");
  // Simulate external Codex CLI resuming that native session and acquiring its writer lock
  activeLocks.add("019c9999-native-lock-id");
  await assert.rejects(
    () => lockRouter.preflight(lockStore.getChat(started.chat.chatId)),
    (e) => e.code === "writer_locked" && e.status === 409
  );
});

test("PR #429 round-6 regressions: revoke allowlist keeps poll/interrupt working, .git excluded from .worktreeinclude, already-aborted remote turn skips start_turn, and stderr diagnostics redacted", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r6-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Removing a node from allowlist mid-turn still allows poll_turn, resolve_approval, and interrupt while blocking new start_turn/provision_worktree
  let nodeAllowed = true;
  let signalAborted = false;
  const revocableDriver = {
    runTurn: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        signalAborted = true;
        resolve({ text: "aborted", nativeSessionId: "s1", resumeCommand: null, interrupted: true });
      }, { once: true });
    }),
    interrupt: () => {}
  };
  const revCap = createCodingDirectCapability({
    hostNodeId: "node_rev",
    dataDir: path.join(tmp, "rev-data"),
    getAllowedNodes: () => (nodeAllowed ? new Set(["node_rev"]) : new Set()),
    codexDriver: revocableDriver
  });
  const startedRev = await revCap.invoke("start_turn", {
    turnId: "dturn_rev_1",
    chatId: "chat_rev_1",
    provider: "codex",
    cwd: tmp,
    text: "long task"
  });
  assert.equal(startedRev.status, "running");

  // Revoke allowlist while turn is still active!
  nodeAllowed = false;
  await assert.rejects(
    () => revCap.invoke("start_turn", { turnId: "dturn_rev_2", chatId: "chat_rev_2", provider: "codex", cwd: tmp, text: "blocked" }),
    (e) => e.code === "direct_runner_not_allowed" && e.status === 403
  );
  await assert.rejects(
    () => revCap.invoke("provision_worktree", { repoDir: tmp, branch: "openagi/blocked" }),
    (e) => e.code === "direct_runner_not_allowed" && e.status === 403
  );
  // Existing turn can still be polled & interrupted cleanly!
  const pollBefore = await revCap.invoke("poll_turn", { turnId: "dturn_rev_1", deltaCursor: 0 });
  assert.equal(pollBefore.status, "running");
  const intRes = await revCap.invoke("interrupt", { turnId: "dturn_rev_1", chatId: "chat_rev_1" });
  assert.equal(intRes.ok, true);
  assert.equal(signalAborted, true, "interrupt must abort active turn signal even after node allowlist revocation");
  await new Promise((r) => setTimeout(r, 20));
  const pollAfter = await revCap.invoke("poll_turn", { turnId: "dturn_rev_1", deltaCursor: 0 });
  assert.equal(pollAfter.status, "completed");

  // 2. .git in .worktreeinclude on a linked worktree is rejected unconditionally (even with allowSecretCopy: true)
  const mainRepo = path.join(tmp, "main-repo");
  const peerWt = path.join(tmp, "peer-wt");
  fs.mkdirSync(mainRepo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo, stdio: "ignore" });
  fs.writeFileSync(path.join(mainRepo, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["worktree", "add", "-b", "peer", peerWt], { cwd: mainRepo, stdio: "ignore" });
  // Linked worktree has a `.git` file! Put `.git` in `.worktreeinclude` and also nested `sub/.git`
  fs.mkdirSync(path.join(peerWt, "sub"), { recursive: true });
  fs.writeFileSync(path.join(peerWt, "sub", ".git"), "gitdir: /evil\n", "utf8");
  fs.writeFileSync(path.join(peerWt, ".worktreeinclude"), ".git\nsub\n", "utf8");
  const prov = await provisionDirectWorktree({
    repoDir: peerWt,
    dataDir: path.join(tmp, "wt-data"),
    projectSlug: "git-guard",
    slug: "direct-iso",
    branch: "openagi/direct-iso",
    allowSecretCopy: true
  });
  assert.ok(!prov.includeReport.copied.includes(".git"), ".git must never be copied from .worktreeinclude");
  assert.ok(!prov.includeReport.copied.some((p) => p.endsWith(".git")), "nested .git must never be copied");
  const directBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: prov.worktreePath, encoding: "utf8" }).trim();
  assert.equal(directBranch, "openagi/direct-iso", "provisioned worktree must retain its own branch and .git pointer");

  // 3. Already-aborted caller skips start_turn entirely; abort during in-flight start_turn immediately sends interrupt after ack
  const remStore = new CodingStore({ dataDir: path.join(tmp, "rem-abort-store") });
  await remStore.ready;
  t.after(() => remStore.close());
  const remProj = remStore.upsertProject({ name: "AbortRem", rootPath: mainRepo, hostNodeId: "node_ab" });
  const remWks = remStore.upsertWorkspace({ projectId: remProj.projectId, hostNodeId: "node_ab", cwd: mainRepo });
  const remChat = remStore.createChat({
    projectId: remProj.projectId,
    workspaceId: remWks.workspaceId,
    hostNodeId: "node_ab",
    title: "Pre-aborted remote turn",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "node_ab", mode: "direct_owned" },
    provider: "codex"
  });
  const opsPreAborted = [];
  const remMgr1 = new DirectRunnerManager({
    store: remStore,
    dataDir: path.join(tmp, "rem-abort-store"),
    getAllowedNodes: () => new Set(["node_ab"]),
    localHostNodeId: () => "hub",
    nodeDispatch: async (_n, _c, op) => {
      opsPreAborted.push(op);
      return { status: "completed", result: { text: "should not run" } };
    }
  });
  const preAborted = new AbortController();
  preAborted.abort();
  const preRes = await remMgr1.asWriteRunner().sendTurn({
    chat: remChat,
    workspace: remWks,
    requestId: "req_pre_aborted",
    text: "Cancelled before dispatch",
    signal: preAborted.signal
  });
  assert.equal(preRes.interrupted, true);
  assert.deepEqual(opsPreAborted, [], "already-aborted remote turn must not dispatch start_turn or interrupt");

  // Abort while start_turn is in flight -> interrupt dispatched once start_turn resolves
  const opsInFlight = [];
  let resolveStartAck;
  const startInFlight = new Promise((r) => { resolveStartAck = r; });
  const inFlightCtrl = new AbortController();
  const remMgr2 = new DirectRunnerManager({
    store: remStore,
    dataDir: path.join(tmp, "rem-abort-store"),
    getAllowedNodes: () => new Set(["node_ab"]),
    localHostNodeId: () => "hub",
    nodeDispatch: async (_n, _c, op) => {
      opsInFlight.push(op);
      if (op === "start_turn") {
        await startInFlight;
        return { turnId: "t_inflight", status: "running" };
      }
      if (op === "poll_turn") {
        return { status: "completed", deltas: [], nextDeltaCursor: 0, pendingApprovals: [], result: { text: "", interrupted: true } };
      }
      return { ok: true };
    }
  });
  const inflightP = remMgr2.asWriteRunner().sendTurn({
    chat: remChat,
    workspace: remWks,
    requestId: "req_inflight_aborted",
    text: "Aborted mid-start",
    signal: inFlightCtrl.signal
  });
  await new Promise((r) => setTimeout(r, 15));
  inFlightCtrl.abort();
  resolveStartAck();
  const inflightRes = await inflightP;
  assert.equal(inflightRes.interrupted, true);
  assert.ok(opsInFlight.includes("interrupt"), "abort during start_turn must dispatch interrupt after start ack");

  // 4. ClaudeDirectDriver & CodexDirectDriver redact secrets in stderrTail before rejecting
  const secretKey = "sk-abcdefghijklmnopqrstuvwx";
  const leakingClaude = new ClaudeDirectDriver({
    transportFactory: async () => ({
      send() {},
      onMessage() { return () => {}; },
      onExit(fn) {
        queueMicrotask(() => fn(1, null, `fatal auth error with key ${secretKey} in env`));
        return () => {};
      },
      interrupt() {},
      close() {}
    })
  });
  await assert.rejects(
    () => leakingClaude.runTurn({ chatId: "chat_leak_c", cwd: tmp, text: "hi" }),
    (err) => {
      assert.ok(!String(err.message).includes(secretKey), `Claude exit error must redact secret, got: ${err.message}`);
      assert.match(String(err.message), /REDACTED/i);
      return true;
    }
  );

  const leakingCodex = new CodexDirectDriver({
    transportFactory: async () => ({
      send() {},
      onMessage() { return () => {}; },
      onExit(fn) {
        queueMicrotask(() => fn(1, null, `codex crashed with ${secretKey}`));
        return () => {};
      },
      close() {}
    })
  });
  await assert.rejects(
    () => leakingCodex.runTurn({ chatId: "chat_leak_x", cwd: tmp, text: "hi" }),
    (err) => {
      assert.ok(!String(err.message).includes(secretKey), `Codex exit error must redact secret, got: ${err.message}`);
      assert.match(String(err.message), /REDACTED/i);
      return true;
    }
  );
});

test("PR #429 round-7 regressions: default child transports handle stdin EPIPE cleanly without crashing Node", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r7-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const trueBin = fs.existsSync("/bin/true")
    ? "/bin/true"
    : (fs.existsSync("/usr/bin/true") ? "/usr/bin/true" : "true");

  // Large 1 MiB prompt against a child that exits immediately (closing stdin -> EPIPE)
  const hugePrompt = "x".repeat(1024 * 1024);
  const claudeDriver = new ClaudeDirectDriver({ binary: trueBin });
  await assert.rejects(
    () => claudeDriver.runTurn({ chatId: "chat_epipe_claude", cwd: tmp, text: hugePrompt }),
    /claude_spawn_error|claude_exited/
  );

  const codexDriver = new CodexDirectDriver({ binary: trueBin });
  await assert.rejects(
    () => codexDriver.runTurn({ chatId: "chat_epipe_codex", cwd: tmp, text: hugePrompt }),
    /codex_spawn_error|codex_exited_prematurely|codex_stdin_not_writable/
  );

  // Round-8: Codex JSON-RPC error response containing a credential is redacted before rejecting
  const rpcSecret = "sk-abcdefghijklmnopqrstuvwx";
  const rpcErrCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") {
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, error: { message: `Invalid key ${rpcSecret}` } }));
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  await assert.rejects(
    () => rpcErrCodex.runTurn({ chatId: "chat_rpc_secret", cwd: tmp, text: "hi" }),
    (err) => {
      assert.ok(!String(err.message).includes(rpcSecret), `RPC error must redact credential, got: ${err.message}`);
      assert.match(String(err.message), /REDACTED/i);
      return true;
    }
  );

  // Round-9: Direct Claude chat checks readClaudeLivePeers against executionBinding.nativeSessionId
  const peerStore = new CodingStore({ dataDir: path.join(tmp, "claude-peer-store") });
  await peerStore.ready;
  t.after(() => peerStore.close());
  const peerLeases = new WriterLeaseManager({ dir: path.join(tmp, "claude-peer-leases") });
  const peerProj = peerStore.upsertProject({ name: "ClaudePeer", rootPath: tmp, hostNodeId: "local" });
  const peerWks = peerStore.upsertWorkspace({ projectId: peerProj.projectId, hostNodeId: "local", cwd: tmp });
  const directClaudeChat = peerStore.createChat({
    projectId: peerProj.projectId,
    workspaceId: peerWks.workspaceId,
    hostNodeId: "local",
    title: "Direct Claude Peer Check",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", nativeSessionId: "claude_sess_live_9" },
    provider: "claude"
  });
  const activeClaudePeers = new Map([["claude_sess_live_9", { pid: process.pid, status: "running" }]]);
  const peerRouter = new CodingWriteRouter({
    store: peerStore,
    leaseManager: peerLeases,
    readClaudeLivePeers: () => activeClaudePeers,
    runners: { direct: { sendTurn: async () => ({ replyText: "should not run" }) } }
  });
  await assert.rejects(
    () => peerRouter.preflight(peerStore.getChat(directClaudeChat.chatId)),
    (e) => e.code === "writer_locked" && e.status === 409
  );
  activeClaudePeers.clear();
  const okPre = await peerRouter.preflight(peerStore.getChat(directClaudeChat.chatId));
  assert.equal(okPre.runnerKey, "direct");

  // Round-10: Production createHostedInterface() wires live Claude peer & Codex writer-lock checks into CodingWriteRouter
  const hostedDataDir = path.join(tmp, "hosted-writer-lock");
  const hostedClaudeHome = path.join(tmp, "hosted-claude-home");
  fs.mkdirSync(path.join(hostedClaudeHome, "sessions"), { recursive: true });
  const peerFile = path.join(hostedClaudeHome, "sessions", `${process.pid}.json`);
  fs.writeFileSync(peerFile, JSON.stringify({ pid: process.pid, sessionId: "hosted_claude_sess_1", status: "running", cwd: tmp }), "utf8");
  const seedStore = new CodingStore({ dataDir: hostedDataDir });
  await seedStore.ready;
  const hProj = seedStore.upsertProject({ name: "HostedDirectLock", rootPath: tmp, hostNodeId: "local" });
  const hWks = seedStore.upsertWorkspace({ projectId: hProj.projectId, hostNodeId: "local", cwd: tmp });
  const hChat = seedStore.createChat({
    projectId: hProj.projectId,
    workspaceId: hWks.workspaceId,
    hostNodeId: "local",
    title: "Hosted Direct Claude",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", nativeSessionId: "hosted_claude_sess_1" },
    provider: "claude"
  });
  await seedStore.close();

  let directTurnRan = 0;
  const deliveredTurns = [];
  const rt = createDurableRuntime({ dataDir: hostedDataDir });
  const app = createHostedInterface(rt, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDataDir,
    authToken: "tok-lock-10",
    codingImporterOptions: { roots: { claudeHome: hostedClaudeHome } },
    codingDirectOptions: {
      getAllowedNodes: () => new Set(["local"]),
      claudeDriver: {
        runTurn: async ({ text }) => {
          directTurnRan += 1;
          deliveredTurns.push(text);
          return { text: "direct ok", nativeSessionId: "hosted_claude_sess_1", resumeCommand: "claude --resume hosted_claude_sess_1", interrupted: false };
        },
        interrupt: () => {}
      }
    }
  });
  t.after(async () => { await app.close?.(); });
  const listened = await app.listen();
  const baseUrl = listened.url ?? `http://127.0.0.1:${listened.port}`;

  // While external Claude peer session file is active -> hosted direct turn is REFUSED (writer_locked), driver never runs!
  const blockedReply = await fetch(`${baseUrl}/coding/api/chats/${hChat.chatId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-lock-10" },
    body: JSON.stringify({ requestId: "req_hlock_1", text: "Should be blocked", wait: true })
  });
  assert.equal(blockedReply.status, 200);
  const blockedBody = await blockedReply.json();
  assert.equal(directTurnRan, 0, "hosted direct runner must NOT launch when external Claude peer holds nativeSessionId");
  assert.match(String(blockedBody.receipt?.error ?? ""), /External Claude process active/i);
  assert.equal(blockedBody.receipt.status, "queued");

  // Remove external Claude peer -> next turn executes cleanly!
  fs.unlinkSync(peerFile);
  const allowedReply = await fetch(`${baseUrl}/coding/api/chats/${hChat.chatId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-lock-10" },
    body: JSON.stringify({ requestId: "req_hlock_2", text: "Now allowed", wait: true })
  });
  assert.equal(allowedReply.status, 200);
  const allowedBody = await allowedReply.json();
  assert.equal(allowedBody.receipt.status, "completed");
  assert.deepEqual(deliveredTurns, ["Should be blocked", "Now allowed"]);

  // Node-side defense-in-depth: createCodingDirectCapability start_turn also refuses active nativeSessionId peer
  fs.writeFileSync(peerFile, JSON.stringify({ pid: process.pid, sessionId: "hosted_claude_sess_1", status: "running", cwd: tmp }), "utf8");
  const nodeCap = createCodingDirectCapability({
    hostNodeId: "node_lock_check",
    dataDir: hostedDataDir,
    roots: { claudeHome: hostedClaudeHome },
    getAllowedNodes: () => new Set(["node_lock_check"])
  });
  await assert.rejects(
    () => nodeCap.invoke("start_turn", {
      chatId: hChat.chatId,
      provider: "claude",
      cwd: tmp,
      text: "Blocked on node",
      nativeSessionId: "hosted_claude_sess_1"
    }),
    (e) => e.code === "writer_locked" && e.status === 409
  );
});

test("PR #429 round-11 regressions: worktree rollback on include copy failure, and hosted direct router holds turns waiting_for_host while remote node is offline", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r11-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Worktree + newly created branch roll back cleanly if .worktreeinclude copy fails (e.g. EEXIST file vs dir collision)
  const repoDir = initTempGitRepo(tmp);
  fs.writeFileSync(path.join(repoDir, "conflict-entry"), "tracked file content\n", "utf8");
  execFileSync("git", ["add", "conflict-entry"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "add tracked file"], { cwd: repoDir, stdio: "ignore" });
  // Replace tracked file in working tree with a directory and list it in .worktreeinclude -> EEXIST during copy!
  fs.unlinkSync(path.join(repoDir, "conflict-entry"));
  fs.mkdirSync(path.join(repoDir, "conflict-entry"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "conflict-entry", "nested.txt"), "nested\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), "conflict-entry\n", "utf8");

  const wtDataDir = path.join(tmp, "wt-data");
  await assert.rejects(
    () => provisionDirectWorktree({ repoDir, branch: "feat/rollback-r11", dataDir: wtDataDir })
  );
  // Verify no orphan worktree and no orphan branch remain!
  const remainingWts = await listGitWorktrees(repoDir);
  assert.equal(remainingWts.length, 1, "failed include copy must remove newly created worktree");
  const branchList = execFileSync("git", ["branch", "--list", "feat/rollback-r11"], { cwd: repoDir, encoding: "utf8" }).trim();
  assert.equal(branchList, "", "failed include copy must delete newly created branch");

  // Fix the collision -> retrying the exact same branch succeeds cleanly!
  fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), "", "utf8");
  const retried = await provisionDirectWorktree({ repoDir, branch: "feat/rollback-r11", dataDir: wtDataDir });
  assert.equal(retried.branch, "feat/rollback-r11");
  assert.equal(fs.existsSync(retried.worktreePath), true);

  // 2. Production createHostedInterface() wires nodeControlBroker online check so offline remote direct turns stay waiting_for_host and drain on reconnect
  const hostedDataDir = path.join(tmp, "hosted-offline-r11");
  const seedStore = new CodingStore({ dataDir: hostedDataDir });
  await seedStore.ready;
  const proj = seedStore.upsertProject({ name: "RemoteOffline", rootPath: repoDir, hostNodeId: "node-mac-offline" });
  const wks = seedStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "node-mac-offline", cwd: repoDir });
  const chat = seedStore.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "node-mac-offline",
    title: "Remote Direct Offline Test",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "node-mac-offline", mode: "direct_owned", nativeSessionId: "codex_rem_off_1" },
    provider: "codex"
  });
  await seedStore.close();

  let online = false;
  let remoteTurns = 0;
  const fakeBroker = {
    lastSeen(nodeId) {
      return nodeId === "node-mac-offline" ? { online } : null;
    },
    list() {
      return [];
    },
    close() {},
    async dispatch(nodeId, capId, op) {
      if (!online) throw new Error("selected node is not connected (no poll in 60 s)");
      if (op === "check_writer_locks") return { codexLocks: [], claudePeers: {} };
      if (op === "start_turn") {
        remoteTurns += 1;
        return { turnId: "t_rem_1", nativeSessionId: "codex_rem_off_1" };
      }
      if (op === "poll_turn") {
        return {
          status: "completed",
          deltas: ["Back online reply"],
          result: { text: "Back online reply", nativeSessionId: "codex_rem_off_1", interrupted: false }
        };
      }
      return { ok: true };
    }
  };

  const rt = createDurableRuntime({
    dataDir: hostedDataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const app = createHostedInterface(rt, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDataDir,
    authToken: "tok-off-11",
    nodeControlBroker: fakeBroker,
    nodeControlEnabled: false,
    codingDirectOptions: {
      getAllowedNodes: () => new Set(["node-mac-offline"])
    }
  });
  t.after(async () => { await app.close?.(); });
  const listened = await app.listen();
  const baseUrl = listened.url ?? `http://127.0.0.1:${listened.port}`;

  // While remote node is offline -> reply is held as waiting_for_host (NOT failed_recoverable!)
  const offRes = await fetch(`${baseUrl}/coding/api/chats/${chat.chatId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-off-11" },
    body: JSON.stringify({ requestId: "req_off_11", text: "Run when back online", wait: true })
  });
  assert.equal(offRes.status, 200);
  const offJson = await offRes.json();
  assert.equal(offJson.receipt.status, "waiting_for_host", "offline remote node must hold turn as waiting_for_host, not failed_recoverable");
  assert.equal(remoteTurns, 0);

  // Node comes back online -> queue drains cleanly to completed without user resubmission!
  online = true;
  const drainRes = await fetch(`${baseUrl}/coding/api/chats/${chat.chatId}/queue`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok-off-11" },
    body: JSON.stringify({ requestId: "req_off_11", text: "Run when back online", autoDrain: true })
  });
  assert.equal(drainRes.status, 200);
  let settled = null;
  for (let i = 0; i < 40; i++) {
    const qRes = await fetch(`${baseUrl}/coding/api/chats/${chat.chatId}/queue`, {
      headers: { Authorization: "Bearer tok-off-11" }
    });
    const qJson = await qRes.json();
    settled = (qJson.items ?? []).find((x) => x.requestId === "req_off_11");
    if (settled?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(settled?.status, "completed", "waiting_for_host turn must drain to completed once remote node reconnects");
  assert.equal(remoteTurns, 1);
});

test("PR #429 round-12 regressions: Codex initialized handshake notification, allowlist-revoked broker reachability, native session persistence on failed first turn, and serialized turn_not_found recovery", async (t) => {
  const { NodeControlBroker } = await import("../src/node-control.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r12-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. CodexDirectDriver sends `initialized` notification after `initialize` response and before `thread/start`
  const rpcOrder = [];
  const handshakeCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          rpcOrder.push(msg.method + (msg.id === undefined ? ":notif" : ":req"));
          if (msg.method === "initialize") {
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          } else if (msg.method === "thread/start") {
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_hs_12" } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_hs_12" } });
              emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_hs_12", turn: { status: "completed" } } });
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  await handshakeCodex.runTurn({ chatId: "chat_hs_12", cwd: tmp, text: "hello" });
  assert.deepEqual(
    rpcOrder.slice(0, 3),
    ["initialize:req", "initialized:notif", "thread/start:req"],
    `expected initialized notification between initialize and thread/start, got: ${JSON.stringify(rpcOrder)}`
  );

  // 2. Revoking allowlist keeps poll_turn & interrupt reachable through a real NodeControlBroker while blocking start_turn/provision_worktree
  let allowed = true;
  let turnAborted = false;
  let releaseTurn;
  const turnRunning = new Promise((r) => { releaseTurn = r; });
  const slowCodex = {
    runTurn: ({ signal }) => new Promise((resolve) => {
      releaseTurn();
      signal?.addEventListener("abort", () => {
        turnAborted = true;
        resolve({ text: "", nativeSessionId: "thr_rev_12", interrupted: true });
      }, { once: true });
    }),
    interrupt: () => {}
  };
  const cap = createCodingDirectCapability({
    hostNodeId: "node_rev_12",
    dataDir: path.join(tmp, "rev-data"),
    codexDriver: slowCodex,
    getAllowedNodes: () => (allowed ? new Set(["node_rev_12"]) : new Set())
  });
  const broker = new NodeControlBroker();
  t.after(() => broker.close?.());
  const advertiseCap = async () => {
    const h = await cap.health();
    broker.advertise("node_rev_12", [h.capability]);
  };
  await advertiseCap();
  const started = await cap.invoke("start_turn", { chatId: "chat_rev_12", provider: "codex", cwd: tmp, text: "work" });
  await turnRunning;

  // Revoke allowlist and re-advertise capability on the real broker!
  allowed = false;
  await advertiseCap();
  // Starting a new turn through broker MUST be refused (operation omitted from advertised capability)
  await assert.rejects(
    () => broker.dispatch("node_rev_12", CODING_DIRECT_CAPABILITY_ID, "start_turn", { chatId: "chat_new", provider: "codex", cwd: tmp, text: "nope" }),
    /does not support start_turn/i
  );
  // Interrupt & poll_turn MUST remain dispatchable through broker!
  const pollP = broker.poll("node_rev_12", [(await cap.health()).capability], { timeoutMs: 2000 });
  const intDispatchP = broker.dispatch("node_rev_12", CODING_DIRECT_CAPABILITY_ID, "interrupt", { turnId: started.turnId, chatId: "chat_rev_12" });
  const cmd = await pollP;
  assert.equal(cmd.operation, "interrupt");
  const intResult = await cap.invoke(cmd.operation, cmd.payload);
  broker.deliver("node_rev_12", cmd.id, { result: intResult });
  await intDispatchP;
  assert.equal(turnAborted, true, "real broker must deliver interrupt after allowlist revocation");

  // 3. First turn fails AFTER creating Codex thread -> nativeSessionId is persisted so follow-up resumes SAME thread!
  const store = new CodingStore({ dataDir: path.join(tmp, "persist-sid-store") });
  await store.ready;
  t.after(() => store.close());
  const proj = store.upsertProject({ name: "PersistSid", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Failed First Turn Resume",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", nativeSessionId: null },
    provider: "codex"
  });
  let turnNum = 0;
  const threadMethods = [];
  const failFirstCodex = new CodexDirectDriver({
    transportFactory: async () => {
      turnNum += 1;
      const myTurn = turnNum;
      const listeners = new Set();
      const emit = (m) => { for (const fn of listeners) fn(m); };
      return {
        send(msg) {
          if (msg.method === "initialize") {
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          } else if (msg.method === "thread/start") {
            threadMethods.push("thread/start");
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_persisted_12" } }));
          } else if (msg.method === "thread/resume") {
            threadMethods.push(`thread/resume:${msg.params.threadId}`);
            queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: {} }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: `turn_${myTurn}` } });
              if (myTurn === 1) {
                emit({ jsonrpc: "2.0", method: "error", params: { error: { message: "usage_limit_reached" } } });
              } else {
                emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_persisted_12", turn: { status: "completed" } } });
              }
            });
          }
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        close() {}
      };
    }
  });
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-data"),
    codexDriver: failFirstCodex,
    getAllowedNodes: () => new Set(["local"])
  });
  await assert.rejects(
    () => mgr.sendTurn({ chat: store.getChat(chat.chatId), workspace: wks, requestId: "req_f1", text: "first turn fails" }),
    /usage_limit_reached/
  );
  assert.equal(store.getChat(chat.chatId).executionBinding.nativeSessionId, "thr_persisted_12", "nativeSessionId must persist even when first turn fails");
  await mgr.sendTurn({ chat: store.getChat(chat.chatId), workspace: wks, requestId: "req_f2", text: "second turn resumes" });
  assert.deepEqual(threadMethods, ["thread/start", "thread/resume:thr_persisted_12"], "follow-up turn must resume the thread created during failed first turn");

  // 4. _confirmRemoteTermination recognizes plain Error("turn_not_found") serialized across NodeControlBroker
  let recoveredTurns = 0;
  const remMgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "rem-recover"),
    localHostNodeId: () => "hub-local",
    remotePollIntervalMs: 10,
    getAllowedNodes: () => new Set(["node_lost_poll"]),
    nodeDispatch: async (_node, _cap, op) => {
      if (op === "interrupt") return { ok: true };
      if (op === "poll_turn") {
        // Simulates exact Error reconstructed by NodeControlBroker.deliver() from publicNodeError()
        throw new Error("turn_not_found");
      }
      if (op === "start_turn") {
        recoveredTurns += 1;
        return { turnId: "t_next", status: "running" };
      }
      return { ok: true };
    }
  });
  remMgr.unconfirmedRemoteTurns.set("chat_fence_12", { hostNodeId: "node_lost_poll", turnId: "t_gone_12" });
  await remMgr._confirmRemoteTermination("chat_fence_12");
  assert.equal(remMgr.unconfirmedRemoteTurns.has("chat_fence_12"), false, "serialized Error('turn_not_found') must clear remote termination fence");
  assert.equal(recoveredTurns, 0);
});

test("PR #429 round-13 regressions: failed direct turns await confirmed child termination before settling, and multi-message direct Claude turns dedupe cleanly on native import", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r13-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Default Claude transport with delayed SIGTERM handling: runTurn() MUST NOT reject until child has exited!
  const fakeBin = path.join(tmp, "fake-claude-slow-term.sh");
  const pidFile = path.join(tmp, "child.pid");
  const markerFile = path.join(tmp, "child-exited.flag");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env bash
echo $$ > "${pidFile}"
trap 'sleep 0.15; echo dead > "${markerFile}"; exit 0' TERM INT
echo '{"type":"stream_event","session_id":"cls_term_13","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Working... "}}}'
while true; do sleep 0.05; done
`,
    { mode: 0o755 }
  );
  const slowTermClaude = new ClaudeDirectDriver({ binary: fakeBin, killGraceMs: 500 });
  await assert.rejects(
    () => slowTermClaude.runTurn({
      chatId: "chat_slow_term",
      cwd: tmp,
      text: "run",
      onDelta: () => { throw new Error("lease_lost_in_delta"); }
    }),
    /lease_lost_in_delta/
  );
  // By the time runTurn() rejects, the child MUST already have exited (not still running in background)!
  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  let stillAlive = false;
  try { process.kill(childPid, 0); stillAlive = true; } catch { stillAlive = false; }
  assert.equal(stillAlive, false, `child pid ${childPid} must be terminated before runTurn() settles`);
  assert.equal(fs.existsSync(markerFile), true, "delayed SIGTERM handler must have finished exiting before settlement");

  // 2. Multi-message direct Claude turn (narration + final answer) reconciles cleanly with native Claude JSONL import (0 duplicates!)
  const store = new CodingStore({ dataDir: path.join(tmp, "dedup-store") });
  await store.ready;
  t.after(() => store.close());
  const proj = store.upsertProject({ name: "ClaudeDedup", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Multi-message Direct Claude",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", nativeSessionId: null },
    provider: "claude"
  });
  const sid = "claude-multi-r13";
  const multiClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            for (const l of listeners) {
              l({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let me inspect the repo. " } } });
              l({ type: "assistant", uuid: "u-asst-1", session_id: sid, timestamp: "2026-12-03T20:00:01.000Z", message: { content: [{ type: "text", text: "Let me inspect the repo." }] } });
              l({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Fixed the bug in app.js." } } });
              l({ type: "assistant", uuid: "u-asst-2", session_id: sid, timestamp: "2026-12-03T20:00:05.000Z", message: { content: [{ type: "text", text: "Fixed the bug in app.js." }] } });
              l({ type: "result", session_id: sid, result: "Let me inspect the repo. Fixed the bug in app.js." });
            }
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-r13"),
    claudeDriver: multiClaude,
    getAllowedNodes: () => new Set(["local"])
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r13") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { direct: mgr.asWriteRunner() }
  });
  await router.sendTurn({ chatId: chat.chatId, requestId: "req_multi_13", text: "Fix app.js" });
  const beforeImport = store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant");
  assert.equal(beforeImport.length, 2, "multi-message direct Claude turn must persist constituent assistant messages");

  // Write the exact native Claude JSONL transcript and run standalone Claude import -> ZERO duplicate assistant messages!
  const claudeHome = path.join(tmp, "claude-home-r13");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-r13"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-r13", `${sid}.jsonl`),
    JSON.stringify({ type: "assistant", uuid: "u-asst-1", cwd: tmp, timestamp: "2026-12-03T20:00:01.000Z", message: { content: [{ type: "text", text: "Let me inspect the repo." }] } }) + "\n"
      + JSON.stringify({ type: "assistant", uuid: "u-asst-2", cwd: tmp, timestamp: "2026-12-03T20:00:05.000Z", message: { content: [{ type: "text", text: "Fixed the bug in app.js." }] } }) + "\n",
    "utf8"
  );
  const impJob = await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  assert.equal(impJob.counts.eventsAppended, 0, "importing native Claude transcript after multi-message direct turn must append 0 duplicates");
  const afterImport = store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant");
  assert.equal(afterImport.length, 2);
});

test("PR #429 round-14 regressions: process-group termination kills tool subprocesses before settling, direct Claude preserves tool_use blocks, and hosted delta broadcasts once", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r14-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Parent CLI spawns a background tool subprocess; when onDelta throws, BOTH parent AND tool subprocess are dead before runTurn() settles!
  const fakeBin = path.join(tmp, "fake-claude-with-tool.sh");
  const toolPidFile = path.join(tmp, "tool.pid");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env bash
( while true; do sleep 0.05; done ) &
TOOL_PID=$!
echo $TOOL_PID > "${toolPidFile}"
trap 'exit 0' TERM INT
echo '{"type":"stream_event","session_id":"cls_pg_14","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Spawning tool... "}}}'
while true; do sleep 0.05; done
`,
    { mode: 0o755 }
  );
  const pgClaude = new ClaudeDirectDriver({ binary: fakeBin, killGraceMs: 250 });
  await assert.rejects(
    () => pgClaude.runTurn({
      chatId: "chat_pg_14",
      cwd: tmp,
      text: "run tool",
      onDelta: () => { throw new Error("lease_lost_with_tool"); }
    }),
    /lease_lost_with_tool/
  );
  const toolPid = Number(fs.readFileSync(toolPidFile, "utf8").trim());
  let toolAlive = false;
  try { process.kill(toolPid, 0); toolAlive = true; } catch { toolAlive = false; }
  assert.equal(toolAlive, false, `spawned tool subprocess pid ${toolPid} must be terminated before runTurn() settles`);

  // 2 & 3. Direct Claude assistant message with BOTH text + tool_use preserves toolCalls AND router+manager emit each delta strictly ONCE!
  const store = new CodingStore({ dataDir: path.join(tmp, "tool-dedup-store") });
  await store.ready;
  t.after(() => store.close());
  const proj = store.upsertProject({ name: "ToolDedup", rootPath: tmp, hostNodeId: "local" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Direct Tool & Single Delta",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", nativeSessionId: null },
    provider: "claude"
  });
  const sid = "claude-tool-r14";
  const toolClaude = new ClaudeDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          listeners.add(fn);
          queueMicrotask(() => {
            for (const l of listeners) {
              l({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Chunk one. " } } });
              l({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Chunk two." } } });
              l({
                type: "assistant",
                uuid: "u-tool-14",
                session_id: sid,
                timestamp: "2026-12-03T20:10:00.000Z",
                message: {
                  content: [
                    { type: "text", text: "Chunk one. Chunk two." },
                    { type: "tool_use", id: "tu_14", name: "bash", input: { command: "npm test", password: "opaque_secret_pw_14" } }
                  ]
                }
              });
              l({ type: "result", session_id: sid, result: "Chunk one. Chunk two." });
            }
          });
          return () => listeners.delete(fn);
        },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });
  const busDeltas = [];
  const onSharedEvent = (ev, payload) => {
    if (ev === "coding-event" && typeof payload?.delta === "string") {
      busDeltas.push(payload.delta);
    }
  };
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-r14"),
    claudeDriver: toolClaude,
    onEvent: onSharedEvent,
    getAllowedNodes: () => new Set(["local"])
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r14") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    onEvent: onSharedEvent,
    runners: { direct: mgr.asWriteRunner() }
  });
  await router.sendTurn({ chatId: chat.chatId, requestId: "req_tool_14", text: "Run tests" });

  // Single broadcast path: joined busDeltas must equal "Chunk one. Chunk two." (NOT doubled!)
  assert.equal(busDeltas.join(""), "Chunk one. Chunk two.", `each delta must broadcast strictly once, got: ${JSON.stringify(busDeltas)}`);

  // Persisted assistant event preserves sanitized toolCalls AND deduplicates on later native Claude import!
  const asstEvents = store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant");
  assert.equal(asstEvents.length, 1);
  assert.equal(asstEvents[0].toolCalls?.length, 1, "direct Claude assistant event must preserve tool_use blocks");
  assert.equal(asstEvents[0].toolCalls[0].name, "bash");
  assert.ok(!JSON.stringify(asstEvents[0]).includes("opaque_secret_pw_14"), "tool input secret must be stripped");

  const claudeHome = path.join(tmp, "claude-home-r14");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-r14"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-r14", `${sid}.jsonl`),
    JSON.stringify({
      type: "assistant",
      uuid: "u-tool-14",
      cwd: tmp,
      timestamp: "2026-12-03T20:10:00.000Z",
      message: {
        content: [
          { type: "text", text: "Chunk one. Chunk two." },
          { type: "tool_use", id: "tu_14", name: "bash", input: { command: "npm test" } }
        ]
      }
    }) + "\n",
    "utf8"
  );
  const imp = await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  assert.equal(imp.counts.eventsAppended, 0);
  assert.equal(store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant")[0].toolCalls.length, 1);
});

test("PR #429 round-15 regressions: cancelling Claude or Codex that ignores SIGINT/interrupt escalates to confirmed process-group termination", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r15-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Claude child traps/ignores BOTH SIGINT and SIGTERM and spawns a tool subprocess.
  const fakeClaude = path.join(tmp, "stubborn-claude.sh");
  const claudePidFile = path.join(tmp, "claude.pid");
  const toolPidFile = path.join(tmp, "claude-tool.pid");
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env bash
trap '' INT TERM
echo $$ > "${claudePidFile}"
( trap '' INT TERM; while true; do sleep 0.05; done ) &
echo $! > "${toolPidFile}"
echo '{"type":"stream_event","session_id":"cls_stubborn_15","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Still working... "}}}'
while true; do sleep 0.05; done
`,
    { mode: 0o755 }
  );

  const claude = new ClaudeDirectDriver({ binary: fakeClaude, killGraceMs: 50 });
  const ac = new AbortController();
  const res = await claude.runTurn({
    chatId: "chat_stubborn_claude_15",
    cwd: tmp,
    text: "long task",
    signal: ac.signal,
    onDelta: () => {
      if (!ac.signal.aborted) ac.abort();
    }
  });
  assert.equal(res.interrupted, true);
  for (const pidFile of [claudePidFile, toolPidFile]) {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    assert.equal(alive, false, `process ${pid} (${path.basename(pidFile)}) must be dead before cancelled Claude runTurn settles`);
  }

  // 2. Codex child ignores turn/interrupt and SIGTERM after starting a turn.
  const fakeCodex = path.join(tmp, "stubborn-codex.sh");
  const codexPidFile = path.join(tmp, "codex.pid");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
if (process.argv[2] === "sandbox") process.exit(0);
const readline = require("node:readline");
const fs = require("node:fs");
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(codexPidFile)}, String(process.pid));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_stubborn_15" } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_stubborn_15" } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/delta", params: { delta: "Working... " } }));
  }
  // Intentionally ignore turn/interrupt forever!
});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );

  const codex = new CodexDirectDriver({ binary: fakeCodex, killGraceMs: 50 });
  const ac2 = new AbortController();
  const res2 = await codex.runTurn({
    chatId: "chat_stubborn_codex_15",
    cwd: tmp,
    text: "long codex task",
    signal: ac2.signal,
    onDelta: () => {
      if (!ac2.signal.aborted) ac2.abort();
    }
  });
  assert.equal(res2.interrupted, true);
  const codexPid = Number(fs.readFileSync(codexPidFile, "utf8").trim());
  let codexAlive = false;
  try { process.kill(codexPid, 0); codexAlive = true; } catch { codexAlive = false; }
  assert.equal(codexAlive, false, `stubborn codex pid ${codexPid} must be dead before cancelled runTurn settles`);
});

test("PR #429 round-16 regressions: multi-message direct Codex replies dedupe cleanly on native import, and hosted shutdown stops active direct runners", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const { createHostedInterface } = await import("../src/hosted-interface.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r16-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Multi-message direct Codex turn (narration + final answer) deduplicates cleanly on native Codex rollout import!
  const store = new CodingStore({ dataDir: path.join(tmp, "codex-dedup-store") });
  await store.ready;
  t.after(() => store.close());
  const repoDir = path.join(tmp, "repo-codex-16");
  fs.mkdirSync(repoDir, { recursive: true });
  const proj = store.upsertProject({ name: "CodexDedup16", rootPath: repoDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Multi-message Direct Codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", nativeSessionId: null },
    provider: "codex"
  });
  const codexTid = "019b0000-0000-7000-8000-000000000429";
  const ts1 = "2026-12-03T22:30:00.000Z";
  const ts2 = "2026-12-03T22:30:10.000Z";
  const multiCodex = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send(msg) {
          queueMicrotask(() => {
            for (const l of listeners) {
              if (msg.method === "initialize") {
                l({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
              } else if (msg.method === "thread/start") {
                l({ jsonrpc: "2.0", id: msg.id, result: { threadId: codexTid } });
              } else if (msg.method === "turn/start") {
                l({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_multi_16" } });
                l({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "am_1", delta: "I will inspect.", timestamp: ts1 } });
                l({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "am_1", type: "agentMessage", text: "I will inspect.", timestamp: ts1 } } });
                l({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "am_2", delta: "Done.", timestamp: ts2 } });
                l({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "am_2", type: "agentMessage", text: "Done.", timestamp: ts2 } } });
                l({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: codexTid, turn: { status: "completed" } } });
              }
            }
          });
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        onExit() { return () => {}; },
        close() {}
      };
    }
  });
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-r16"),
    codexDriver: multiCodex,
    getAllowedNodes: () => new Set(["local"])
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r16") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { direct: mgr.asWriteRunner() }
  });
  await router.sendTurn({ chatId: chat.chatId, requestId: "req_codex_multi_16", text: "Inspect repo" });

  const beforeImport = store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text);
  assert.deepEqual(beforeImport, ["I will inspect.", "Done."], "direct Codex must persist constituent assistant messages separately");

  const codexHome = path.join(tmp, "codex-home-r16");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-03T22-30-00-${codexTid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: ts1, payload: { id: codexTid, cwd: repoDir } }),
      JSON.stringify({ type: "response_item", timestamp: ts1, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will inspect." }] } }),
      JSON.stringify({ type: "response_item", timestamp: ts2, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const imp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp.counts.eventsAppended, 0, "native Codex rollout import must dedupe against constituent direct messages");
  const afterImport = store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text);
  assert.deepEqual(afterImport, ["I will inspect.", "Done."]);

  // 2. createHostedInterface().close() aborts, interrupts, and awaits active direct runners before resolving!
  const hostedDataDir = path.join(tmp, "hosted-close-r16");
  fs.mkdirSync(hostedDataDir, { recursive: true });
  const seedStore2 = new CodingStore({ dataDir: hostedDataDir });
  await seedStore2.ready;
  const hp = seedStore2.upsertProject({ name: "Shutdown16", rootPath: repoDir, hostNodeId: "local" });
  const hw = seedStore2.upsertWorkspace({ projectId: hp.projectId, hostNodeId: "local", cwd: repoDir });
  const hc = seedStore2.createChat({
    projectId: hp.projectId,
    workspaceId: hw.workspaceId,
    hostNodeId: "local",
    title: "Shutdown Active Direct Turn",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", provider: "codex", cwd: repoDir },
    provider: "codex"
  });
  await seedStore2.close();

  let turnStartedResolve;
  const turnStarted = new Promise((r) => { turnStartedResolve = r; });
  let driverSignalAborted = false;
  let driverInterrupted = false;
  let driverCleanedUp = false;
  const hangingDriver = {
    runTurn: ({ signal }) => new Promise((resolve) => {
      turnStartedResolve();
      const finish = () => {
        driverSignalAborted = Boolean(signal?.aborted);
        setTimeout(() => {
          driverCleanedUp = true;
          resolve({ text: "", interrupted: true });
        }, 40);
      };
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    }),
    interrupt: () => { driverInterrupted = true; }
  };

  const hostedRuntime = { tools: { register() {}, unregister() {} } };
  const app = createHostedInterface(hostedRuntime, {
    port: 0,
    host: "127.0.0.1",
    tickerMs: 0,
    dataDir: hostedDataDir,
    authToken: "tok_close_16",
    nodeControlEnabled: false,
    codingDirectOptions: {
      codexDriver: hangingDriver,
      getAllowedNodes: () => new Set(["local"])
    }
  });
  const { port } = await app.listen();

  // Trigger the direct turn via /queue (returns 202 and starts draining in background)
  const qResp = await fetch(`http://127.0.0.1:${port}/coding/api/chats/${hc.chatId}/queue`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok_close_16" },
    body: JSON.stringify({ text: "Run long command", requestId: "req_hang_16" })
  });
  assert.equal(qResp.status, 202);
  await turnStarted;

  // Now close the hosted interface: must abort + interrupt + await cleanup before resolving!
  await app.close();
  assert.equal(driverSignalAborted, true, "app.close() must abort active direct runner signal");
  assert.equal(driverInterrupted, true, "app.close() must interrupt active direct runner");
  assert.equal(driverCleanedUp, true, "app.close() must await direct runner cleanup before resolving");

  // Also verify createCodingDirectCapability().close() aborts & awaits active capability-owned turns!
  let capStartedResolve;
  const capStarted = new Promise((r) => { capStartedResolve = r; });
  let capAborted = false;
  let capCleanedUp = false;
  const capDriver = {
    runTurn: ({ signal }) => new Promise((resolve) => {
      capStartedResolve();
      const finish = () => {
        capAborted = Boolean(signal?.aborted);
        setTimeout(() => {
          capCleanedUp = true;
          resolve({ text: "", interrupted: true });
        }, 30);
      };
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    }),
    interrupt: () => {}
  };
  const cap = createCodingDirectCapability({
    hostNodeId: "node_cap_close_16",
    dataDir: path.join(tmp, "cap-close-16"),
    codexDriver: capDriver,
    getAllowedNodes: () => new Set(["node_cap_close_16"])
  });
  await cap.invoke("start_turn", { turnId: "dt_close_16", chatId: "chat_cap_16", provider: "codex", cwd: repoDir, text: "long cap turn" });
  await capStarted;
  await cap.close();
  assert.equal(capAborted, true, "codingDirectCapability.close() must abort active turns");
  assert.equal(capCleanedUp, true, "codingDirectCapability.close() must await turn shutdown before resolving");
});

test("PR #429 round-17 regressions: shutdown fences queued follow-up turns and worktree collision checks are scoped per host", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r17-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Shutdown with 1 active direct turn + 1 queued turn stops queue drain AND fences DirectRunnerManager so turn 2 never starts!
  const repoDir = path.join(tmp, "repo-r17");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  const proj = store.upsertProject({ name: "ShutdownQueue17", rootPath: repoDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Queued Shutdown Chat",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", provider: "codex", cwd: repoDir },
    provider: "codex"
  });

  let firstStartedResolve;
  const firstStarted = new Promise((r) => { firstStartedResolve = r; });
  const startedTexts = [];
  const shutdownDriver = {
    runTurn: ({ text, signal }) => new Promise((resolve) => {
      startedTexts.push(text);
      if (startedTexts.length === 1) firstStartedResolve();
      const finish = () => resolve({ text: "", interrupted: true });
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    }),
    interrupt: () => {}
  };
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-r17"),
    codexDriver: shutdownDriver,
    getAllowedNodes: () => new Set(["local"])
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r17") });
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { direct: mgr.asWriteRunner() }
  });
  const queue = new CodingChatQueue({
    dir: path.join(tmp, "queue-r17"),
    writeRouter: router
  });
  queue.enqueue(chat.chatId, { requestId: "req_sd_1", text: "first active turn" });
  queue.enqueue(chat.chatId, { requestId: "req_sd_2", text: "second queued turn" });
  const drainPromise = queue.drain(chat.chatId);
  await firstStarted;

  queue.close();
  await mgr.close();
  await drainPromise;

  assert.deepEqual(startedTexts, ["first active turn"], "second queued turn must NEVER start during or after shutdown");
  await assert.rejects(
    () => mgr.sendTurn({ chat, workspace: ws, text: "late turn", requestId: "req_late" }),
    /shutting down/i
  );

  // 2. Worktree collision check is scoped to the target host so a matching path on `other-host` does not block local provisioning!
  const collisionDataDir = path.join(tmp, "direct-data-17");
  const expectedPath = path.join(collisionDataDir, "worktrees", "ShutdownQueue17", "wt-scoped-17");
  store.upsertWorkspace({
    projectId: proj.projectId,
    hostNodeId: "other-host-17",
    cwd: expectedPath,
    kind: "direct_worktree",
    branch: "openagi/other-host-branch"
  });
  const mgr2 = new DirectRunnerManager({
    store,
    dataDir: collisionDataDir,
    localHostNodeId: "local-host-17",
    getAllowedNodes: () => new Set(["local-host-17", "local"])
  });
  const started = await mgr2.startChat({
    projectId: proj.projectId,
    repoDir,
    projectName: "ShutdownQueue17",
    hostNodeId: "local-host-17",
    provider: "codex",
    branch: "openagi/local-branch-17",
    slug: "wt-scoped-17"
  });
  assert.equal(started.worktree.worktreePath, expectedPath, "other-host workspace at same path must not trigger local worktree_path_collision");
});

test("PR #429 round-18 regressions: shutdown cancellation resolving with interrupted:true marks queue interrupted_by_restart, and remote verify-resumable preserves direct_owned", async (t) => {
  const { createCodingImportCapability } = await import("../src/coding/remote-import.js");
  const { createCodingRoute } = await import("../src/coding/routes.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice4-r18-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Active direct turn resolving with `{ interrupted: true }` during shutdown marks queue item `interrupted_by_restart` (NOT `completed`)!
  const workDir = path.join(tmp, "work-r18");
  fs.mkdirSync(workDir, { recursive: true });
  const proj = store.upsertProject({ name: "ShutdownStatus18", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Resolved Interrupt Status",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", provider: "codex", cwd: workDir },
    provider: "codex"
  });
  let startedResolve;
  const started = new Promise((r) => { startedResolve = r; });
  const resolvingCancelDriver = {
    runTurn: ({ signal }) => new Promise((resolve) => {
      startedResolve();
      const finish = () => resolve({ text: "", interrupted: true });
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    }),
    interrupt: () => {}
  };
  const mgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-r18"),
    codexDriver: resolvingCancelDriver,
    getAllowedNodes: () => new Set(["local"])
  });
  const leases = new WriterLeaseManager({ dir: path.join(tmp, "leases-r18") });
  const router = new CodingWriteRouter({ store, leaseManager: leases, runners: { direct: mgr.asWriteRunner() } });
  const queue = new CodingChatQueue({ dir: path.join(tmp, "queue-r18"), writeRouter: router });
  queue.enqueue(chat.chatId, { requestId: "req_sd_status_18", text: "in-flight turn" });
  const drainP = queue.drain(chat.chatId);
  await started;
  queue.close();
  await mgr.close();
  await drainP;

  const item = queue.list(chat.chatId).find((i) => i.requestId === "req_sd_status_18");
  assert.equal(item.status, "interrupted_by_restart", `cancelled direct turn resolving with interrupted:true must be marked interrupted_by_restart, got: ${item.status}`);
  assert.ok(item.error, "interrupted_by_restart item must record an explanatory error");

  // 2. Remote POST /coding/api/chats/:chatId/verify-resumable preserves healthy `direct_owned` binding!
  const remoteWs = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "node_remote_18", cwd: workDir, kind: "direct_worktree" });
  const remoteChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: remoteWs.workspaceId,
    hostNodeId: "node_remote_18",
    title: "Remote Direct Verify",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "node_remote_18", mode: "direct_owned", provider: "codex", cwd: workDir },
    provider: "codex"
  });
  const remoteImpCap = createCodingImportCapability({
    hostNodeId: "node_remote_18",
    codexBinaryAvailable: true,
    claudeBinaryAvailable: true
  });
  const route = createCodingRoute({
    store,
    localHostNodeId: () => "hub_18",
    nodeDispatch: async (nodeId, cap, op, payload) => {
      assert.equal(nodeId, "node_remote_18");
      return remoteImpCap.invoke(op, payload);
    }
  });
  const verRes = await route(
    "POST",
    `/coding/api/chats/${remoteChat.chatId}/verify-resumable`,
    new URL(`http://x/coding/api/chats/${remoteChat.chatId}/verify-resumable`)
  );
  assert.equal(verRes.status, 200);
  assert.equal(verRes.body.chat.executionState, "direct_owned", "remote verify-resumable must preserve healthy direct_owned binding");
  assert.equal(verRes.body.chat.historyOnlyReason, null);

  // 3. Interrupting a direct turn awaiting tool approval expires its pending approval card and detaches its handler!
  const aprStore18 = new CodingApprovalStore({ dir: path.join(tmp, "apr-cancel-18") });
  let approvalRaisedResolve;
  const approvalRaised = new Promise((r) => { approvalRaisedResolve = r; });
  const waitingApprovalDriver = {
    runTurn: async ({ onApproval }) => {
      const p = onApproval({
        approvalId: "apr_obsolete_turn_18",
        kind: "command",
        title: "Run obsolete command",
        command: "rm -rf /tmp/unused"
      });
      approvalRaisedResolve();
      const res = await p;
      return { text: "", interrupted: res.decision === "deny" };
    },
    interrupt: () => {}
  };
  const mgrCancel = new DirectRunnerManager({
    store,
    approvalStore: aprStore18,
    dataDir: path.join(tmp, "mgr-cancel-18"),
    codexDriver: waitingApprovalDriver,
    getAllowedNodes: () => new Set(["local"])
  });
  const ac18 = new AbortController();
  const turnP = mgrCancel.sendTurn({
    chat,
    workspace: ws,
    text: "trigger tool approval",
    requestId: "req_apr_cancel_18",
    signal: ac18.signal
  });
  await approvalRaised;
  assert.equal(aprStore18.list({ chatId: chat.chatId, status: "pending" }).length, 1);

  ac18.abort();
  const turnRes = await turnP;
  assert.equal(turnRes.interrupted, true);
  assert.equal(aprStore18.list({ chatId: chat.chatId, status: "pending" }).length, 0, "obsolete pending approval card must expire when direct turn terminates");
  const expiredCard = aprStore18.get("apr_obsolete_turn_18");
  assert.equal(expiredCard.status, "expired");
  assert.equal(aprStore18.handlers.has("apr_obsolete_turn_18"), false, "handler must be detached when direct turn terminates");

  // 4. Remote turn whose first poll fails persists nativeSessionId observed during recovery poll and passes it to turn 2!
  const seenThreadIds = [];
  const recDriver = {
    runTurn: async ({ threadId, onSession, signal }) => {
      seenThreadIds.push(threadId ?? null);
      const sid = threadId ?? "thr_recovered_remote_18";
      onSession?.(sid);
      if (seenThreadIds.length === 1) {
        return new Promise((resolve) => {
          const finish = () => resolve({ text: "", nativeSessionId: sid, interrupted: true });
          if (signal?.aborted) finish();
          else signal?.addEventListener("abort", finish, { once: true });
        });
      }
      return { text: "follow-up ok", nativeSessionId: sid, interrupted: false };
    },
    interrupt: () => {}
  };
  const recCap = createCodingDirectCapability({
    hostNodeId: "node_rec_18",
    dataDir: path.join(tmp, "cap-rec-18"),
    codexDriver: recDriver,
    getAllowedNodes: () => new Set(["node_rec_18"])
  });
  let failFirstPoll = true;
  const recMgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-rec-18"),
    localHostNodeId: "hub_rec_18",
    remotePollIntervalMs: 10,
    getAllowedNodes: () => new Set(["node_rec_18"]),
    nodeDispatch: async (nodeId, capId, op, payload) => {
      if (op === "poll_turn" && failFirstPoll) {
        failFirstPoll = false;
        throw new Error("transient_poll_drop_18");
      }
      return recCap.invoke(op, payload);
    }
  });
  const recWs = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "node_rec_18", cwd: workDir, kind: "direct_worktree" });
  const recChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: recWs.workspaceId,
    hostNodeId: "node_rec_18",
    title: "Remote Session Recovery",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "node_rec_18", mode: "direct_owned", provider: "codex", cwd: workDir, nativeSessionId: null },
    provider: "codex"
  });
  await assert.rejects(
    () => recMgr.sendTurn({ chat: recChat, workspace: recWs, text: "first remote turn", requestId: "req_rec_1" }),
    /transient_poll_drop_18/
  );
  const afterDrop = store.getChat(recChat.chatId);
  assert.equal(afterDrop.executionBinding?.nativeSessionId, "thr_recovered_remote_18", "recovery poll must persist nativeSessionId");
  const turn2Res = await recMgr.sendTurn({ chat: afterDrop, workspace: recWs, text: "second remote turn", requestId: "req_rec_2" });
  assert.equal(turn2Res.ok, true);
  assert.deepEqual(seenThreadIds, [null, "thr_recovered_remote_18"], "follow-up remote turn must receive recovered nativeSessionId");

  // 5. Long-streamed Codex answer (>30s between first delta and native rollout completion) dedupes cleanly on native import!
  const { runImport } = await import("../src/coding/importers/index.js");
  const skewTid = "019b0000-0000-7000-8000-000000000430";
  const skewDriver = new CodexDirectDriver({
    transportFactory: async () => {
      const listeners = new Set();
      return {
        send(msg) {
          queueMicrotask(() => {
            for (const l of listeners) {
              if (msg.method === "initialize") l({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
              else if (msg.method === "thread/start") l({ jsonrpc: "2.0", id: msg.id, result: { threadId: skewTid } });
              else if (msg.method === "turn/start") {
                l({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_skew_18" } });
                l({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "am_skew", delta: "Long streamed answer.", timestamp: "2026-12-03T23:00:00.000Z" } });
                l({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "am_skew", type: "agentMessage", text: "Long streamed answer." } } });
                l({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: skewTid, turn: { status: "completed" } } });
              }
            }
          });
        },
        onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        onExit() { return () => {}; },
        close() {}
      };
    }
  });
  const skewMgr = new DirectRunnerManager({
    store,
    dataDir: path.join(tmp, "mgr-skew-18"),
    codexDriver: skewDriver,
    getAllowedNodes: () => new Set(["local"])
  });
  const skewRouter = new CodingWriteRouter({
    store,
    leaseManager: leases,
    runners: { direct: skewMgr.asWriteRunner() }
  });
  const skewChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Long Streamed Codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", mode: "direct_owned", provider: "codex", cwd: workDir },
    provider: "codex"
  });
  await skewRouter.sendTurn({ chatId: skewChat.chatId, requestId: "req_skew_18", text: "Explain everything" });
  const skewCodexHome = path.join(tmp, "codex-skew-18");
  const skewRolloutDir = path.join(skewCodexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(skewRolloutDir, { recursive: true });
  const skewBaseMs = Date.now();
  const skewStartIso = new Date(skewBaseMs).toISOString();
  const skewReplyIso = new Date(skewBaseMs + 45_000).toISOString();
  fs.writeFileSync(
    path.join(skewRolloutDir, `rollout-2026-12-03T23-00-45-${skewTid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: skewStartIso, payload: { id: skewTid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: skewReplyIso, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Long streamed answer." }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const skewImp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome: skewCodexHome }, codexBinaryAvailable: true });
  assert.equal(skewImp.counts.eventsAppended, 0, "native rollout with 45s timestamp gap must dedupe against direct Codex answer");
  assert.deepEqual(
    store.readAllEvents(skewChat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Long streamed answer."]
  );
});

test("PR #429 round-19 regression: direct-to-native reconciliation persists consumed match identities across store restarts", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r19-"));
  const dataDir = path.join(tmp, "data");
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store1 = new CodingStore({ dataDir });
  await store1.ready;
  t.after(async () => {
    await store1.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store1.upsertProject({ name: "DirectPersist19", rootPath: workDir, hostNodeId: "local" });
  const ws = store1.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const sid = "019b0000-0000-7000-8000-000000000919";
  const chat = store1.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Persist Direct Reconciliation",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${sid}`, mode: "direct_owned", nativeSessionId: sid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: sid, role: "primary_writer" }]
  });
  await store1.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "direct:codex",
    sourceEventKey: `openagi:${chat.chatId}:req_r19:assistant`,
    ts: "2026-12-03T10:00:00.000Z"
  });

  const codexHome = path.join(tmp, "codex-r19");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-03T10-00-00-${sid}.jsonl`);
  fs.writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-03T10:00:00.000Z", payload: { id: sid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-03T10:00:35.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  // First import reconciles the direct "Done." against the first native rollout entry
  const imp1 = await runImport({ store: store1, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp1.counts.eventsAppended, 0);
  await store1.close();

  // Reopen store after restart, then append a genuinely new native "Done." a day later
  const store2 = new CodingStore({ dataDir });
  await store2.ready;
  t.after(() => store2.close());
  fs.appendFileSync(
    rolloutPath,
    `${JSON.stringify({ type: "response_item", timestamp: "2026-12-04T10:00:00.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } })}\n`,
    "utf8"
  );

  const imp2 = await runImport({ store: store2, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp2.counts.eventsAppended, 1, "new native 'Done.' a day later after store restart must NOT be consumed by already-reconciled direct reply");
  assert.deepEqual(
    store2.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Done.", "Done."]
  );
});

test("PR #429 round-20 regression: one direct reply suppresses at most one native message even within the same 5-second bucket", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r20-"));
  const dataDir = path.join(tmp, "data");
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "DirectBucket20", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const sid = "019b0000-0000-7000-8000-000000000920";
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Same-Bucket Direct Reconciliation",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${sid}`, mode: "direct_owned", nativeSessionId: sid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: sid, role: "primary_writer" }]
  });
  await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "direct:codex",
    sourceEventKey: `openagi:${chat.chatId}:req_r20:assistant`,
    ts: "2026-12-04T00:50:00.000Z"
  });

  // Two distinct native Codex mirrored pairs within the SAME 5-second bucket (3s apart):
  // 1st pair matches the 1 direct reply; 2nd pair appends exactly 1 new "Done." (2 total).
  const codexHome = path.join(tmp, "codex-r20");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-04T00-50-00-${sid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-04T00:50:00.000Z", payload: { id: sid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-04T00:50:00.500Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-04T00:50:00.600Z", payload: { type: "agent_message", message: "Done." } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-04T00:50:03.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-04T00:50:03.100Z", payload: { type: "agent_message", message: "Done." } })
    ].join("\n") + "\n",
    "utf8"
  );

  const imp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp.counts.eventsAppended, 1, "2nd native 'Done.' 3s later must append rather than being double-consumed by fingerprint dedup");
  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Done.", "Done."]
  );
});

test("PR #429 round-21 regression: native-keyed direct Claude replies do not inflate text reconciliation allowance for later identical messages", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r21-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "NativeKeyDirect21", rootPath: tmp, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: tmp });
  const sid = "claude-direct-r21";
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Native-Keyed Direct Claude",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:claude:${sid}`, mode: "direct_owned", nativeSessionId: sid },
    provenance: [{ sourceKind: "claude", hostNodeId: "local", externalId: sid, role: "primary_writer" }]
  });

  // 1. Direct Claude turn stored with its native key `claude:<sid>:<uuid-1>`
  const d1 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "direct:claude",
    sourceEventKey: `claude:${sid}:uuid-1`,
    ts: "2026-12-03T12:00:00.000Z"
  });
  assert.equal(d1.appended, true);

  // 2. Native import replays exact-key counterpart `claude:<sid>:uuid-1` -> deduped by exact key
  const n1 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceEventKey: `claude:${sid}:uuid-1`,
    ts: "2026-12-03T12:00:01.000Z"
  });
  assert.equal(n1.appended, false);

  // 3. Distinct native `Done.` the next day (and also another one in same 5s bucket) must append!
  const n2 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceEventKey: `claude:${sid}:uuid-2`,
    ts: "2026-12-04T12:00:00.000Z"
  });
  assert.equal(n2.appended, true, "distinct native Claude 'Done.' the following day must NOT be consumed by native-keyed direct reply");

  const n3 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceEventKey: `claude:${sid}:uuid-3`,
    ts: "2026-12-03T12:00:02.000Z"
  });
  assert.equal(n3.appended, true, "distinct native Claude 'Done.' with different UUID in same 5s bucket must also append");
  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Done.", "Done.", "Done."]
  );
});

test("PR #429 round-22 regression: escalated Codex cancellation preserves constituent assistantMessages for native import reconciliation", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r22-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const tid = "019b0000-0000-7000-8000-000000000922";
  const proj = store.upsertProject({ name: "CodexCancel22", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Escalated Cancel Constituent Messages",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${tid}`, mode: "direct_owned", nativeSessionId: tid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: tid, role: "primary_writer" }]
  });

  const ac = new AbortController();
  const driver = new CodexDirectDriver({
    killGraceMs: 60,
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: tid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_22" } });
              onMsg?.({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "Inspecting." } });
              onMsg?.({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "m1", type: "agentMessage", text: "Inspecting." }, timestamp: "2026-12-04T01:20:00.000Z" } });
              onMsg?.({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m2", delta: "Changing files." } });
              onMsg?.({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "m2", type: "agentMessage", text: "Changing files." }, timestamp: "2026-12-04T01:20:02.000Z" } });
              // Abort while child ignores turn/interrupt so escalation timer calls resolveInterrupted()
              ac.abort();
            });
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });

  const mgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-22") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: driver
  });
  const router = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-22") }),
    runners: { direct: mgr.asWriteRunner() }
  });

  const turnRes = await router.sendTurn({ chatId: chat.chatId, requestId: "req_cancel_22", text: "Do two steps", signal: ac.signal });
  assert.equal(turnRes.result?.interrupted, true);
  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Inspecting.", "Changing files."],
    "escalated cancellation must preserve constituent assistant message boundaries"
  );

  // Native Codex rollout import must reconcile cleanly with 0 duplicates!
  const codexHome = path.join(tmp, "codex-r22");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-04T01-20-00-${tid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-04T01:20:00.000Z", payload: { id: tid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-04T01:20:00.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Inspecting." }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-04T01:20:02.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Changing files." }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const imp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp.counts.eventsAppended, 0, "native rollout import after escalated cancellation must append 0 duplicate assistant messages");
  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Inspecting.", "Changing files."]
  );
});

test("PR #429 round-23 regression: direct user prompts reconcile cleanly with native imports across >10s startup timestamp skew", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r23-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const tid = "019b0000-0000-7000-8000-000000000923";
  const proj = store.upsertProject({ name: "DirectUserSkew23", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Direct User Prompt Reconciliation",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${tid}`, mode: "direct_owned", nativeSessionId: tid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: tid, role: "primary_writer" }]
  });

  const driver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: tid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_23" } });
              onMsg?.({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turnId: "t_23", text: "All set." } });
            });
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const mgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-23") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: driver
  });
  const router = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-23") }),
    runners: { direct: mgr.asWriteRunner() }
  });

  await router.sendTurn({ chatId: chat.chatId, requestId: "req_u23", text: "Run the migration script" });
  const userEv = store.readAllEvents(chat.chatId).find((e) => e.role === "user");
  assert.ok(userEv);

  // Native Codex rollout records the user prompt 35 seconds later (outside 5s fingerprint buckets)
  const skewedUserTs = new Date(Date.parse(userEv.ts) + 35_000).toISOString();
  const skewedAsstTs = new Date(Date.parse(userEv.ts) + 40_000).toISOString();
  const codexHome = path.join(tmp, "codex-r23");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-04T01-35-00-${tid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: skewedUserTs, payload: { id: tid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: skewedUserTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run the migration script" }] } }),
      JSON.stringify({ type: "response_item", timestamp: skewedAsstTs, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "All set." }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const imp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp.counts.eventsAppended, 0, "native rollout user prompt & assistant reply with >30s startup skew must append 0 duplicates");
  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Run the migration script"]
  );

  // Also verify failed pre-submission prompt (Codex initialize auth error) stays in history
  // WITHOUT consuming a reconciliation allowance for a later identical native prompt!
  const failTid = "019b0000-0000-7000-8000-000000000924";
  const failChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Failed Init Prompt Must Not Suppress Native",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${failTid}`, mode: "direct_owned", nativeSessionId: failTid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: failTid, role: "primary_writer" }]
  });
  const failDriver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "auth_required" } }));
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const failMgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-24") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: failDriver
  });
  const failRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-24") }),
    runners: { direct: failMgr.asWriteRunner() }
  });
  await assert.rejects(
    () => failRouter.sendTurn({ chatId: failChat.chatId, requestId: "req_fail_init_24", text: "Run migration" }),
    /auth_required/
  );
  // Failed request remains in canonical history
  assert.deepEqual(
    store.readAllEvents(failChat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Run migration"]
  );
  // Next day, a genuinely new native prompt "Run migration" MUST append (not be deduped!)
  const nextDayTs = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const failCodexHome = path.join(tmp, "codex-fail-24");
  const failRolloutDir = path.join(failCodexHome, "sessions", "2026", "12", "05");
  fs.mkdirSync(failRolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(failRolloutDir, `rollout-2026-12-05T01-35-00-${failTid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: nextDayTs, payload: { id: failTid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: nextDayTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run migration" }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const failImp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome: failCodexHome }, codexBinaryAvailable: true });
  assert.equal(failImp.counts.eventsAppended, 1, "unsubmitted failed prompt must NOT consume reconciliation allowance for later native message");
  assert.deepEqual(
    store.readAllEvents(failChat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Run migration", "Run migration"]
  );

  // Also verify cancelling during Codex `initialize` (interrupted: true, promptSubmitted: false)
  // does NOT grant a native reconciliation allowance!
  const cancelInitTid = "019b0000-0000-7000-8000-000000000925";
  const cancelInitChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Cancelled Init Prompt Must Not Suppress Native",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${cancelInitTid}`, mode: "direct_owned", nativeSessionId: cancelInitTid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: cancelInitTid, role: "primary_writer" }]
  });
  const initAc = new AbortController();
  let turnStartSent = false;
  const cancelInitDriver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            initAc.abort();
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "turn/start") {
            turnStartSent = true;
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const cancelInitMgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-25") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: cancelInitDriver
  });
  const cancelInitRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-25") }),
    runners: { direct: cancelInitMgr.asWriteRunner() }
  });
  const cancelInitRes = await cancelInitRouter.sendTurn({
    chatId: cancelInitChat.chatId,
    requestId: "req_cancel_init_25",
    text: "Run migration",
    signal: initAc.signal
  });
  assert.equal(turnStartSent, false, "turn/start must not be sent when cancelled during initialize");
  assert.equal(cancelInitRes.result?.interrupted, true);
  assert.equal(cancelInitRes.result?.promptSubmitted, false);

  const cancelCodexHome = path.join(tmp, "codex-cancel-init-25");
  const cancelRolloutDir = path.join(cancelCodexHome, "sessions", "2026", "12", "05");
  fs.mkdirSync(cancelRolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(cancelRolloutDir, `rollout-2026-12-05T02-00-00-${cancelInitTid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: nextDayTs, payload: { id: cancelInitTid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: nextDayTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run migration" }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const cancelImp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome: cancelCodexHome }, codexBinaryAvailable: true });
  assert.equal(cancelImp.counts.eventsAppended, 1, "cancelled pre-submission prompt must NOT consume reconciliation allowance for later native message");
  assert.deepEqual(
    store.readAllEvents(cancelInitChat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Run migration", "Run migration"]
  );

  // Also verify Claude post-submission error result (is_error: true after session accepted prompt)
  // DOES grant native reconciliation allowance, while genuine Claude spawn failure does NOT!
  const claudeErrSid = "claude-err-submit-24";
  const claudeErrChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Claude Post-Submit Error Reconciliation",
    provider: "claude",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:claude:${claudeErrSid}`, mode: "direct_owned", nativeSessionId: claudeErrSid },
    provenance: [{ sourceKind: "claude", hostNodeId: "local", externalId: claudeErrSid, role: "primary_writer" }]
  });
  const claudeErrDriver = new ClaudeDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: () => {},
        onMessage: (fn) => {
          onMsg = fn;
          queueMicrotask(() => {
            onMsg?.({ type: "assistant", session_id: claudeErrSid, uuid: "a-err-1", message: { content: [{ type: "text", text: "Starting tool..." }] } });
            onMsg?.({ type: "result", session_id: claudeErrSid, is_error: true, result: "usage_limit_reached" });
          });
          return () => { onMsg = null; };
        },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const claudeErrMgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-claude-err") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    claudeDriver: claudeErrDriver
  });
  const claudeErrRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-claude-err") }),
    runners: { direct: claudeErrMgr.asWriteRunner() }
  });
  await assert.rejects(
    () => claudeErrRouter.sendTurn({ chatId: claudeErrChat.chatId, requestId: "req_cl_err_24", text: "Run Claude audit" }),
    /usage_limit_reached/
  );
  // Importing native Claude transcript 35s later must reconcile the user prompt (0 duplicate user messages!)
  const claudeHome24 = path.join(tmp, "claude-err-home-24");
  const claudeProj24 = path.join(claudeHome24, "projects", "-tmp-repo-err24");
  fs.mkdirSync(claudeProj24, { recursive: true });
  const skewedClaudeTs = new Date(Date.now() + 35_000).toISOString();
  fs.writeFileSync(
    path.join(claudeProj24, `${claudeErrSid}.jsonl`),
    `${JSON.stringify({ type: "user", uuid: "u-cl-err-1", cwd: workDir, timestamp: skewedClaudeTs, message: { content: "Run Claude audit" } })}\n`,
    "utf8"
  );
  const claudeErrImp = await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome: claudeHome24 }, claudeBinaryAvailable: true });
  assert.equal(claudeErrImp.counts.eventsAppended, 0, "post-submission Claude error result must reconcile native user prompt across >10s skew");
  assert.deepEqual(
    store.readAllEvents(claudeErrChat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Run Claude audit"]
  );
});

test("PR #429 round-24 regressions: direct Claude AskUserQuestion returns updatedInput.answers and in-flight direct turns reconcile prompts before settling", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r24-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Direct Claude AskUserQuestion preserves question payload on approval card and returns updatedInput.answers!
  const sentControlResponses = [];
  const qAprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-q24") });
  const proj = store.upsertProject({ name: "ClaudeAsk24", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const qChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Claude AskUserQuestion",
    provider: "claude",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: "direct:claude:cl_q24", mode: "direct_owned", nativeSessionId: "cl_q24" },
    provenance: [{ sourceKind: "claude", hostNodeId: "local", externalId: "cl_q24", role: "primary_writer" }]
  });
  const qDriver = new ClaudeDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          sentControlResponses.push(msg);
          if (msg.type === "control_response") {
            queueMicrotask(() => onMsg?.({ type: "result", session_id: "cl_q24", result: "Proceeding with Postgres." }));
          }
        },
        onMessage: (fn) => {
          onMsg = fn;
          queueMicrotask(() => {
            onMsg?.({
              type: "control_request",
              request_id: "ctrl_ask_24",
              request: {
                subtype: "can_use_tool",
                tool_name: "AskUserQuestion",
                input: {
                  questions: [{
                    header: "Database",
                    question: "Which database should we configure?",
                    options: [{ label: "Postgres" }, { label: "SQLite" }]
                  }]
                }
              }
            });
          });
          return () => { onMsg = null; };
        },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const qMgr = new DirectRunnerManager({
    store,
    approvalStore: qAprStore,
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    claudeDriver: qDriver
  });
  const qRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-q24") }),
    runners: { direct: qMgr.asWriteRunner() }
  });
  const qTurnPromise = qRouter.sendTurn({ chatId: qChat.chatId, requestId: "req_ask_24", text: "Set up DB" });
  await new Promise((r) => setTimeout(r, 30));
  const pendingCards = qAprStore.list({ chatId: qChat.chatId, status: "pending" });
  assert.equal(pendingCards.length, 1);
  assert.equal(pendingCards[0].kind, "question");
  assert.equal(pendingCards[0].questions?.[0]?.header, "Database");
  assert.deepEqual(pendingCards[0].options, ["Postgres", "SQLite"]);
  await qAprStore.resolve(pendingCards[0].approvalId, { decision: "approve", answer: "Postgres", decidedBy: "owner" });
  await qTurnPromise;
  assert.equal(sentControlResponses.length, 1);
  assert.equal(sentControlResponses[0].response.response.behavior, "allow");
  assert.deepEqual(sentControlResponses[0].response.response.updatedInput.answers, { Database: "Postgres" });

  // 2. Native import WHILE a direct Codex turn is still running reconciles the in-flight prompt immediately,
  //    AND leaves 0 unused allowance so a next-day identical native prompt STILL appends!
  const infTid = "019b0000-0000-7000-8000-000000000926";
  const infChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "In-Flight Prompt Reconciliation",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${infTid}`, mode: "direct_owned", nativeSessionId: infTid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: infTid, role: "primary_writer" }]
  });
  let finishInFlight;
  const infDriver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: infTid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_inf_24" } });
              finishInFlight = () => onMsg?.({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: infTid, turnId: "t_inf_24", text: "In-flight done." } });
            });
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const infMgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-inf-24") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: infDriver
  });
  const infRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-inf-24") }),
    runners: { direct: infMgr.asWriteRunner() }
  });
  const infTurnPromise = infRouter.sendTurn({ chatId: infChat.chatId, requestId: "req_inf_24", text: "Run checks" });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(typeof finishInFlight === "function", "turn/start must have been submitted");

  // Import native rollout with 30s skew WHILE the direct turn is still running!
  const infCodexHome = path.join(tmp, "codex-inf-24");
  const infRolloutDir = path.join(infCodexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(infRolloutDir, { recursive: true });
  const infRolloutPath = path.join(infRolloutDir, `rollout-2026-12-04T02-35-00-${infTid}.jsonl`);
  const inFlightSkewTs = new Date(Date.now() + 30_000).toISOString();
  fs.writeFileSync(
    infRolloutPath,
    [
      JSON.stringify({ type: "session_meta", timestamp: inFlightSkewTs, payload: { id: infTid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: inFlightSkewTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run checks" }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const impMid = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome: infCodexHome }, codexBinaryAvailable: true });
  assert.equal(impMid.counts.eventsAppended, 0, "in-flight native import must reconcile submitted prompt immediately");

  // Now complete the direct turn, then import a brand-new next-day identical native prompt!
  finishInFlight();
  await infTurnPromise;
  const nextDayTs24 = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  fs.appendFileSync(
    infRolloutPath,
    `${JSON.stringify({ type: "response_item", timestamp: nextDayTs24, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run checks" }] } })}\n`,
    "utf8"
  );
  const impNextDay = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome: infCodexHome }, codexBinaryAvailable: true });
  assert.equal(impNextDay.counts.eventsAppended, 1, "next-day identical native prompt must NOT be suppressed after in-flight prompt already consumed allowance");
  assert.deepEqual(
    store.readAllEvents(infChat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Run checks", "Run checks"]
  );
});

test("PR #429 round-25 regression: rejected Codex turn/start RPC never grants prompt reconciliation allowance", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r25-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "RejectTurnStart25", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const rejTid = "019b0000-0000-7000-8000-000000000927";
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Rejected Turn Start",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${rejTid}`, mode: "direct_owned", nativeSessionId: rejTid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: rejTid, role: "primary_writer" }]
  });

  let submittedCallbacks = 0;
  const rejDriver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: rejTid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "turn_rejected_busy" } }));
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const baseMgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-rej-25") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: rejDriver
  });
  const baseRunner = baseMgr.asWriteRunner();
  const wrappedRunner = {
    ...baseRunner,
    sendTurn: (args) => baseRunner.sendTurn({
      ...args,
      onPromptSubmitted: () => {
        submittedCallbacks += 1;
        args.onPromptSubmitted?.();
      }
    })
  };
  const router = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-rej-25") }),
    runners: { direct: wrappedRunner }
  });

  await assert.rejects(
    () => router.sendTurn({ chatId: chat.chatId, requestId: "req_rej_25", text: "Deploy release" }),
    /turn_rejected_busy/
  );
  assert.equal(submittedCallbacks, 0, "rejected turn/start must NOT invoke onPromptSubmitted");

  // A distinct next-day identical native prompt must NOT be suppressed as deduped!
  const codexHome = path.join(tmp, "codex-rej-25");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "05");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const nextDayTs = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-05T10-00-00-${rejTid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: nextDayTs, payload: { id: rejTid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: nextDayTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Deploy release" }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const imp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp.counts.eventsAppended, 1, "distinct next-day native prompt must append because rejected turn/start granted no reconciliation allowance");
  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Deploy release", "Deploy release"]
  );
});

test("PR #429 round-26 regressions: remote recovery polls preserve promptSubmitted and Codex item/tool/requestUserInput forwards structured answers", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r26-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "Round26Direct", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });

  // 1. Codex blocking `item/tool/requestUserInput` raises a question approval card and returns `{ answers: { [id]: { answers: [...] } } }` under the original JSON-RPC id
  const qTid = "019b0000-0000-7000-8000-000000000928";
  const qChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Codex User Input Clarification",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${qTid}`, mode: "direct_owned", nativeSessionId: qTid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: qTid, role: "primary_writer" }]
  });
  const sentRpcResponses = [];
  const qDriver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: qTid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_q26" } });
              onMsg?.({
                jsonrpc: "2.0",
                id: "srv_req_26",
                method: "item/tool/requestUserInput",
                params: {
                  threadId: qTid,
                  turnId: "t_q26",
                  itemId: "item_q26",
                  isBlocking: true,
                  autoResolutionMs: null,
                  questions: [
                    {
                      id: "q_env",
                      header: "Environment",
                      question: "Which target environment?",
                      isOther: false,
                      isSecret: false,
                      options: [
                        { label: "Staging", description: "Pre-prod" },
                        { label: "Prod", description: "Production" }
                      ]
                    },
                    {
                      id: "q_region",
                      header: "Region",
                      question: "Which cloud region?",
                      isOther: true,
                      isSecret: false,
                      options: null
                    }
                  ]
                }
              });
            });
          } else if (msg.id === "srv_req_26" && msg.result) {
            sentRpcResponses.push(msg);
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: qTid, turnId: "t_q26", text: "Configured Staging in us-west-2." } }));
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const qAprStore = new CodingApprovalStore({ dir: path.join(tmp, "apr-codex-q26") });
  const qMgr = new DirectRunnerManager({
    store,
    approvalStore: qAprStore,
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: qDriver
  });
  const qRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-codex-q26") }),
    runners: { direct: qMgr.asWriteRunner() }
  });
  const qTurnPromise = qRouter.sendTurn({ chatId: qChat.chatId, requestId: "req_codex_q26", text: "Deploy service" });
  await new Promise((r) => setTimeout(r, 30));
  const pendingCards = qAprStore.list({ chatId: qChat.chatId, status: "pending" });
  assert.equal(pendingCards.length, 1);
  assert.equal(pendingCards[0].kind, "question");
  assert.equal(pendingCards[0].questions?.length, 2);
  assert.equal(pendingCards[0].questions[0].id, "q_env");
  assert.equal(pendingCards[0].questions[1].id, "q_region");
  await qAprStore.resolve(pendingCards[0].approvalId, {
    decision: "approve",
    answer: "1: Staging\n2: us-west-2",
    decidedBy: "owner"
  });
  const qResult = await qTurnPromise;
  assert.match(qResult.result?.replyText ?? "", /Staging in us-west-2/);
  assert.equal(sentRpcResponses.length, 1);
  assert.equal(sentRpcResponses[0].id, "srv_req_26");
  assert.deepEqual(sentRpcResponses[0].result, {
    answers: {
      q_env: { answers: ["Staging"] },
      q_region: { answers: ["us-west-2"] }
    }
  });

  // 2. Remote initial poll failure followed by recovery poll reporting promptSubmitted:true preserves prompt reconciliation allowance
  const remTid = "019b0000-0000-7000-8000-000000000929";
  const remProj = store.upsertProject({ name: "RemoteRecovery26", rootPath: workDir, hostNodeId: "mac-rem-26" });
  const remWs = store.upsertWorkspace({ projectId: remProj.projectId, hostNodeId: "mac-rem-26", cwd: workDir });
  const remChat = store.createChat({
    projectId: remProj.projectId,
    workspaceId: remWs.workspaceId,
    hostNodeId: "mac-rem-26",
    title: "Remote Recovery Prompt Submission",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "mac-rem-26", externalRef: `direct:codex:${remTid}`, mode: "direct_owned", nativeSessionId: remTid },
    provenance: [{ sourceKind: "codex", hostNodeId: "mac-rem-26", externalId: remTid, role: "primary_writer" }]
  });

  let resolveTurnAccepted;
  const turnAccepted = new Promise((resolve) => { resolveTurnAccepted = resolve; });
  const remCap = createCodingDirectCapability({
    hostNodeId: "mac-rem-26",
    dataDir: path.join(tmp, "rem-data-26"),
    getAllowedNodes: () => new Set(["mac-rem-26"]),
    codexDriver: new CodexDirectDriver({
      transportFactory: async () => {
        let onMsg = null;
        return {
          send: (msg) => {
            if (msg.method === "initialize") {
              queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
            } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
              queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: remTid } }));
            } else if (msg.method === "turn/start") {
              queueMicrotask(() => {
                onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_rem_26" } });
                queueMicrotask(() => resolveTurnAccepted?.());
                setTimeout(() => onMsg?.({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: remTid, turnId: "t_rem_26", text: "Done remotely." } }), 25);
              });
            }
          },
          onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
          onError: () => () => {},
          onExit: () => () => {},
          close: async () => {}
        };
      }
    })
  });
  t.after(() => remCap.close());

  let pollCount = 0;
  const remMgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-rem-26") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["mac-rem-26"]),
    remotePollIntervalMs: 10,
    nodeDispatch: async (_nodeId, _capability, operation, payload) => {
      if (operation === "poll_turn") {
        pollCount += 1;
        if (pollCount === 1) {
          await turnAccepted;
          throw new Error("transient_poll_disconnect");
        }
      }
      return remCap.invoke(operation, payload);
    }
  });
  const remRouter = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-rem-26") }),
    runners: { direct: remMgr.asWriteRunner() }
  });

  await assert.rejects(
    () => remRouter.sendTurn({ chatId: remChat.chatId, requestId: "req_rem_26", text: "Verify remote backup" }),
    /transient_poll_disconnect/
  );

  // Import native rollout with 30s skew on mac-rem-26: must reconcile cleanly without duplicating the prompt!
  const remCodexHome = path.join(tmp, "codex-rem-26");
  const remRolloutDir = path.join(remCodexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(remRolloutDir, { recursive: true });
  const skewTs = new Date(Date.now() + 30_000).toISOString();
  fs.writeFileSync(
    path.join(remRolloutDir, `rollout-2026-12-04T03-35-00-${remTid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: skewTs, payload: { id: remTid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: skewTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Verify remote backup" }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const remImp = await runImport({ store, hostNodeId: "mac-rem-26", sources: ["codex"], roots: { codexHome: remCodexHome }, codexBinaryAvailable: true });
  assert.equal(remImp.counts.eventsAppended, 0, "confirmed promptSubmitted from remote recovery poll must reconcile native user prompt without duplicating");
  assert.deepEqual(
    store.readAllEvents(remChat.chatId).filter((e) => e.role === "user").map((e) => e.text),
    ["Verify remote backup"]
  );
});

test("PR #429 round-27 regression: direct reconciliation allowances do not consume earlier unimported native CLI prompts with identical text", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r27-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "TurnBoundAllowance27", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const tid = "019b0000-0000-7000-8000-000000000930";
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "CLI Continuation + OpenAGI Direct",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${tid}`, mode: "direct_owned", nativeSessionId: tid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: tid, role: "primary_writer" }]
  });

  // User submits "Run checks" through OpenAGI direct runner TODAY (day 2) BEFORE importing yesterday's native CLI "Run checks" (day 1)
  const driver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: tid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_27" } });
              onMsg?.({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turnId: "t_27", text: "Day 2 checks passed." } });
            });
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const mgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-27") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: driver
  });
  const router = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-27") }),
    runners: { direct: mgr.asWriteRunner() }
  });
  await router.sendTurn({ chatId: chat.chatId, requestId: "req_day2_27", text: "Run checks" });

  // Native rollout contains BOTH yesterday's unimported CLI turn AND today's OpenAGI direct turn!
  const day1Ts = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const day1ReplyTs = new Date(Date.now() - 24 * 60 * 60 * 1000 + 5_000).toISOString();
  const day2Ts = new Date(Date.now() + 15_000).toISOString();
  const codexHome = path.join(tmp, "codex-27");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-04T03-55-00-${tid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: day1Ts, payload: { id: tid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: day1Ts, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run checks" }] } }),
      JSON.stringify({ type: "response_item", timestamp: day1ReplyTs, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Day 1 checks passed." }] } }),
      JSON.stringify({ type: "response_item", timestamp: day2Ts, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run checks" }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  const imp = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  // Day 1 user prompt + Day 1 assistant reply MUST append (2 events); Day 2 user prompt MUST dedupe against OpenAGI's Day 2 allowance!
  assert.equal(imp.counts.eventsAppended, 2, "Day 1 native CLI turn must append cleanly while Day 2 native prompt reconciles against Day 2 direct allowance");
  const users = store.readAllEvents(chat.chatId).filter((e) => e.role === "user");
  assert.equal(users.length, 2, "must retain exactly 2 'Run checks' prompts (Day 1 native + Day 2 OpenAGI)");
  assert.ok(users.some((u) => u.ts === day1Ts), "Day 1 native CLI prompt must NOT be dropped");
  assert.ok(!users.some((u) => u.ts === day2Ts), "Day 2 duplicate native prompt must be reconciled/deduped");
});

test("PR #429 round-28 regression: in-flight imported native assistant items reconcile cleanly when direct turn completes without leaving unused slots", async (t) => {
  const { runImport } = await import("../src/coding/importers/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r28-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "InFlightAssistant28", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const tid = "019b0000-0000-7000-8000-000000000931";
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "In-Flight Assistant Import",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${tid}`, mode: "direct_owned", nativeSessionId: tid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: tid, role: "primary_writer" }]
  });

  // Seed an earlier native CLI "Done." from 5 minutes BEFORE the direct turn starts
  const earlierTs = new Date(Date.now() - 5 * 60_000).toISOString();
  await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "codex:response_item",
    sourceEventKey: `codex:${tid}:earlier_done`,
    ts: earlierTs
  });

  let finishTurn;
  const driver = new CodexDirectDriver({
    transportFactory: async () => {
      let onMsg = null;
      return {
        send: (msg) => {
          if (msg.method === "initialize") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2 } }));
          } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
            queueMicrotask(() => onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { threadId: tid } }));
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              onMsg?.({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t_28" } });
              onMsg?.({
                jsonrpc: "2.0",
                method: "item/completed",
                params: { item: { id: "it_step1", type: "agentMessage", text: "Step 1 complete." } }
              });
              finishTurn = () => {
                onMsg?.({
                  jsonrpc: "2.0",
                  method: "item/completed",
                  params: { item: { id: "it_done", type: "agentMessage", text: "Done." } }
                });
                onMsg?.({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turnId: "t_28" } });
              };
            });
          }
        },
        onMessage: (fn) => { onMsg = fn; return () => { onMsg = null; }; },
        onError: () => () => {},
        onExit: () => () => {},
        close: async () => {}
      };
    }
  });
  const mgr = new DirectRunnerManager({
    store,
    approvalStore: new CodingApprovalStore({ dir: path.join(tmp, "apr-28") }),
    dataDir: path.join(tmp, "data"),
    getAllowedNodes: () => new Set(["local"]),
    codexDriver: driver
  });
  const router = new CodingWriteRouter({
    store,
    leaseManager: new WriterLeaseManager({ dir: path.join(tmp, "leases-28") }),
    runners: { direct: mgr.asWriteRunner() }
  });

  const turnPromise = router.sendTurn({ chatId: chat.chatId, requestId: "req_inf_ast_28", text: "Do steps" });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(typeof finishTurn === "function", "direct turn must be in flight");

  // Import native Codex rollout containing "Step 1 complete." with 30s skew BEFORE direct turn finishes!
  const codexHome = path.join(tmp, "codex-28");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-04T04-30-00-${tid}.jsonl`);
  const skewTs = new Date(Date.now() + 30_000).toISOString();
  fs.writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", timestamp: skewTs, payload: { id: tid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: skewTs, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Do steps" }] } }),
      JSON.stringify({ type: "response_item", timestamp: skewTs, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Step 1 complete." }] } })
    ].join("\n") + "\n",
    "utf8"
  );
  const impMid = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(impMid.counts.eventsAppended, 1, "only in-flight 'Step 1 complete.' should append during mid-turn import");

  // Now complete the direct turn:
  // - "Step 1 complete." must reconcile against the already-imported native item (0 duplicates, 0 unused slots!)
  // - "Done." must STILL append (must NOT be suppressed by the 5-minute-earlier native CLI "Done.")!
  finishTurn();
  await turnPromise;
  const astAfterFinish = store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text);
  assert.deepEqual(
    astAfterFinish,
    ["Done.", "Step 1 complete.", "Done."],
    `expected earlier native Done + single reconciled Step 1 + new direct Done, got: ${JSON.stringify(astAfterFinish)}`
  );

  // Later distinct identical native "Step 1 complete." MUST append (no unused direct slot left behind!)
  const laterTs = new Date(Date.now() + 60_000).toISOString();
  fs.appendFileSync(
    rolloutPath,
    `${JSON.stringify({ type: "response_item", timestamp: laterTs, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Step 1 complete." }] } })}\n`,
    "utf8"
  );
  const impLater = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(impLater.counts.eventsAppended, 1, "distinct subsequent native 'Step 1 complete.' must NOT be suppressed by an unused slot");
  assert.equal(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant" && e.text === "Step 1 complete.").length,
    2
  );
});

test("PR #429 round-29 regression: one pre-imported native assistant item reconciles at most one direct reply even within the same 5-second bucket", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-direct-r29-"));
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proj = store.upsertProject({ name: "ReverseBucket29", rootPath: workDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: workDir });
  const sid = "019b0000-0000-7000-8000-000000000932";
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Reverse Same-Bucket Direct Dedup",
    provider: "codex",
    executionState: "direct_owned",
    executionBinding: { runner: "direct", hostNodeId: "local", externalRef: `direct:codex:${sid}`, mode: "direct_owned", nativeSessionId: sid },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: sid, role: "primary_writer" }]
  });

  const baseMs = Date.now();
  const turnStartIso = new Date(baseMs).toISOString();
  // 1. One native "Done." imported in-flight before direct completion
  const nativeRes = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "codex:response_item",
    sourceEventKey: `codex:${sid}:r29_native_1`,
    ts: new Date(baseMs + 500).toISOString()
  });
  assert.equal(nativeRes.appended, true);

  // 2. Two distinct direct "Done." items 1 second apart within the SAME 5-second bucket:
  //    1st matches the 1 pre-imported native record; 2nd MUST append (2 total)!
  const dir1 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "direct:codex",
    sourceEventKey: `openagi:${chat.chatId}:req_r29:assistant:0`,
    ts: new Date(baseMs + 1000).toISOString()
  }, { dedupe: true, turnStartedAt: turnStartIso });
  assert.equal(dir1.appended, false, "first direct item should reconcile against pre-imported native record");

  const dir2 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Done.",
    sourceChannel: "direct:codex",
    sourceEventKey: `openagi:${chat.chatId}:req_r29:assistant:1`,
    ts: new Date(baseMs + 2000).toISOString()
  }, { dedupe: true, turnStartedAt: turnStartIso });
  assert.equal(dir2.appended, true, "second distinct direct item 1s later must NOT be double-suppressed by reverse fingerprint fallback");

  assert.deepEqual(
    store.readAllEvents(chat.chatId).filter((e) => e.role === "assistant").map((e) => e.text),
    ["Done.", "Done."]
  );
});
