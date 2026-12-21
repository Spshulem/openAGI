import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CodexDirectDriver, resolveCodexModeSettings } from "../src/coding/direct-runner/codex-direct.js";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { CodingStore } from "../src/coding/store.js";
import { listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { decideThread } from "../src/fleet/policy.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCodexTransport(sentRpcs) {
  const listeners = new Set();
  const emit = (msg) => {
    for (const fn of listeners) fn(msg);
  };
  return {
    send(msg) {
      sentRpcs.push(msg);
      if (msg.method === "initialize") {
        queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake" } } }));
      } else if (msg.method === "thread/start") {
        queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_mode_1" } }));
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          emit({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_mode_1" } });
          emit({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_mode_1", turn: { status: "completed", items: [] }, text: "ok" } });
        });
      }
    },
    onMessage(fn) { listeners.add(fn); },
    onError() {},
    onExit() {},
    close() {},
    kill() {}
  };
}

test("resolveCodexModeSettings and CodexDirectDriver.runTurn forward approvalPolicy/sandbox for bypass and plan, omitting when unset", async () => {
  assert.deepEqual(resolveCodexModeSettings("bypass"), {
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    sandboxPolicy: { type: "dangerFullAccess" }
  });
  assert.deepEqual(resolveCodexModeSettings("full-access"), {
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    sandboxPolicy: { type: "dangerFullAccess" }
  });
  assert.deepEqual(resolveCodexModeSettings("plan"), {
    approvalPolicy: "on-request",
    sandbox: "read-only",
    sandboxPolicy: { type: "readOnly" }
  });
  assert.equal(resolveCodexModeSettings("accept-edits"), null);
  assert.equal(resolveCodexModeSettings(undefined), null);

  for (const [mode, expectPolicy, expectSandbox, expectTurnSandbox] of [
    ["bypass", "never", "danger-full-access", { type: "dangerFullAccess" }],
    ["plan", "on-request", "read-only", { type: "readOnly" }],
    [null, undefined, undefined, undefined]
  ]) {
    const sent = [];
    const driver = new CodexDirectDriver({
      transportFactory: async () => makeFakeCodexTransport(sent)
    });
    const res = await driver.runTurn({
      chatId: `chat_mode_${String(mode)}`,
      cwd: process.cwd(),
      text: "hello",
      mode
    });
    assert.equal(res.text, "ok");
    const tStart = sent.find((m) => m.method === "thread/start");
    const turnStart = sent.find((m) => m.method === "turn/start");
    assert.equal(tStart.params.approvalPolicy, expectPolicy);
    assert.equal(tStart.params.sandbox, expectSandbox);
    assert.equal(turnStart.params.approvalPolicy, expectPolicy);
    assert.deepEqual(turnStart.params.sandboxPolicy, expectTurnSandbox);
  }
});

test("listCodingFleetThreads surfaces live pending CodingApprovalStore cards only for running chats and policy emits codingApprovalId prompt", (t) => {
  const dir = tmpDir("openagi-coding-approvals-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const codingStore = new CodingStore({ dataDir: dir });
  t.after(() => codingStore.close());
  const approvalStore = new CodingApprovalStore({ dir: path.join(codingStore.dir, "approvals") });

  const proj = codingStore.upsertProject({ name: "openAGI", repoSlug: "Spshulem/openAGI" });
  const wks = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Fix Active badge",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "accept-edits",
      modeId: "accept-edits",
      runner: "direct",
      provider: "codex",
      model: "gpt-6.3-astra",
      hostNodeId: "local",
      externalRef: "placeholder"
    },
    provider: "codex",
    model: "gpt-6.3-astra"
  });

  approvalStore.raise({
    approvalId: "apr_test_cmd_1",
    chatId: chat.chatId,
    sourceKind: "direct:codex",
    kind: "command",
    title: "May I create the fix branch?",
    command: "git switch -c fix/ios-ui origin/main",
    options: ["approve", "deny"],
    onResolve: async () => {}
  });

  // 1. Not running -> stale pending card is NOT surfaced
  const idleThreads = listCodingFleetThreads(codingStore, { activeTurnChatIds: new Set(), approvalStore });
  assert.equal(idleThreads.length, 1);
  assert.equal(idleThreads[0].meta.pendingPermission, undefined);
  assert.equal(idleThreads[0].meta.blockedOnOwner, undefined);

  // 2. Running -> pendingPermission + blockedOnOwner + codingModeId surfaced
  const runningThreads = listCodingFleetThreads(codingStore, { activeTurnChatIds: new Set([chat.chatId]), approvalStore });
  assert.equal(runningThreads.length, 1);
  const th = runningThreads[0];
  assert.equal(th.meta.codingModeId, "accept-edits");
  assert.equal(th.meta.blockedOnOwner, true);
  assert.equal(th.meta.pendingPermission.id, "apr_test_cmd_1");
  assert.equal(th.meta.pendingPermission.command, "git switch -c fix/ios-ui origin/main");

  // 3. policy.decideThread turns it into an owner prompt card with Allow & Full Access
  const intent = decideThread({ state: "needs-human" }, th, { mode: "auto", now: Date.now() });
  assert.equal(intent.action, "ask-user");
  assert.equal(intent.question.kind, "prompt");
  assert.equal(intent.question.meta.codingApprovalId, "apr_test_cmd_1");
  assert.equal(intent.question.meta.paseoFullAccessModeId, "bypass");
  assert.deepEqual(intent.question.options, ["Allow", "Allow & Full Access", "Deny", "later"]);
});

test("FleetSupervisor._deliverCodingThread resolves expectedPermissionId and upgrades modeId to bypass on Allow & Full Access", async (t) => {
  const dir = tmpDir("openagi-coding-resolve-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const codingStore = new CodingStore({ dataDir: dir });
  t.after(() => codingStore.close());
  const approvalStore = new CodingApprovalStore({ dir: path.join(codingStore.dir, "approvals") });

  const proj = codingStore.upsertProject({ name: "openAGI", repoSlug: "Spshulem/openAGI" });
  const wks = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Fix Active badge",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "accept-edits",
      modeId: "accept-edits",
      runner: "direct",
      provider: "codex",
      model: "gpt-6.3-astra",
      hostNodeId: "local",
      externalRef: "placeholder"
    },
    provider: "codex",
    model: "gpt-6.3-astra"
  });

  let resolvedDecision = null;
  approvalStore.raise({
    approvalId: "apr_test_upgrade_1",
    chatId: chat.chatId,
    sourceKind: "direct:codex",
    kind: "command",
    title: "May I create the fix branch?",
    command: "git switch -c fix/ios-ui origin/main",
    onResolve: async ({ decision }) => {
      resolvedDecision = decision;
    }
  });

  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore, codingApprovalStore: approvalStore },
    config: { paseo: { enabled: false } }
  });

  const res = await sup._deliverCodingThread({
    thread: { key: `coding:${chat.chatId}`, id: chat.chatId, kind: "coding" },
    text: "Allow & Full Access",
    ownerChoice: "Allow & Full Access",
    expectedPermissionId: "apr_test_upgrade_1"
  });

  assert.equal(res.status, "sent");
  assert.equal(res.route, "coding-approval");
  assert.equal(res.decision, "approve");
  assert.equal(res.upgradedMode, "bypass");
  assert.equal(resolvedDecision, "approve");

  const updated = codingStore.getChat(chat.chatId);
  assert.equal(updated.executionBinding.modeId, "bypass");
  assert.equal(updated.executionBinding.mode, "bypass");
  assert.equal(updated.metadata.modeId, "bypass");
});
