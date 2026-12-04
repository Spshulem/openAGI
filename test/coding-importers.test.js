// AT-01 (Cross-Source Dedup incl. Paseo-mirrored Codex/Claude & Antigravity plugin:),
// AT-03 (Resumable Remote Chunked Import & Crash Recovery),
// AT-04 (history_only vs verified_resumable vs linked_live Classification).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import { previewImport, runImport, verifyChatResumable } from "../src/coding/importers/index.js";
import { unwrapAntigravityPluginSessionId } from "../src/coding/importers/paseo.js";
import { createCodingImportCapability, pullRemoteImport } from "../src/coding/remote-import.js";

test("AT-01: cross-source dedup collapses Paseo-mirrored Codex & Claude and unwraps Antigravity plugin: handle", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at01-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const paseoHome = path.join(root, "paseo");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  const repoA = path.join(root, "payments-api");
  fs.mkdirSync(path.join(paseoHome, "projects"), { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "agents", "payments-api"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "11", "28"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-payments-api"), { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });

  // Verify Antigravity plugin: unwrap helper directly.
  assert.equal(
    unwrapAntigravityPluginSessionId('plugin:{"version":1,"data":{"conversationId":"conv-agy-77"}}'),
    "conv-agy-77"
  );

  // Paseo projects + workspaces
  fs.writeFileSync(path.join(paseoHome, "projects", "projects.json"), JSON.stringify([
    { projectId: "prj_1", rootPath: repoA, kind: "git", displayName: "Payments API", projectKey: "acme/payments-api" }
  ]));
  fs.writeFileSync(path.join(paseoHome, "projects", "workspaces.json"), JSON.stringify([
    { workspaceId: "wks_1", projectId: "prj_1", cwd: repoA, kind: "worktree", displayName: "Fix Idempotency", branch: "fix/idem" }
  ]));

  const mirroredCodexId = "019a0000-0000-7000-8000-000000000101";
  const mirroredClaudeId = "22222222-2222-4222-8222-222222222222";
  const standaloneCodexId = "019a0000-0000-7000-8000-000000000102";
  const standaloneClaudeId = "33333333-3333-4333-8333-333333333333";

  // 3 Paseo agents: 1 Codex-mirrored, 1 Claude-mirrored, 1 Antigravity plugin:
  fs.writeFileSync(path.join(paseoHome, "agents", "payments-api", "ag_codex.json"), JSON.stringify({
    id: "ag_codex",
    provider: "codex",
    cwd: repoA,
    workspaceId: "wks_1",
    title: "Fix idempotency key",
    createdAt: "2026-11-28T10:00:00Z",
    updatedAt: "2026-11-28T10:15:00Z",
    persistence: { provider: "codex", sessionId: mirroredCodexId }
  }));
  fs.writeFileSync(path.join(paseoHome, "agents", "payments-api", "ag_claude.json"), JSON.stringify({
    id: "ag_claude",
    provider: "claude",
    cwd: repoA,
    workspaceId: "wks_1",
    title: "Review webhook retries",
    createdAt: "2026-11-28T11:00:00Z",
    updatedAt: "2026-11-28T11:15:00Z",
    persistence: { provider: "claude", sessionId: mirroredClaudeId }
  }));
  fs.writeFileSync(path.join(paseoHome, "agents", "payments-api", "ag_agy.json"), JSON.stringify({
    id: "ag_agy",
    provider: "antigravity",
    cwd: repoA,
    workspaceId: "wks_1",
    title: "UI polish in Antigravity",
    createdAt: "2026-11-28T12:00:00Z",
    updatedAt: "2026-11-28T12:15:00Z",
    persistence: { provider: "antigravity", sessionId: 'plugin:{"version":1,"data":{"conversationId":"conv-agy-77"}}' }
  }));

  // Standalone Codex rollouts: 1 mirrored + 1 standalone
  const writeRollout = (id, msg) => {
    const file = path.join(codexHome, "sessions", "2026", "11", "28", `rollout-2026-11-28T10-00-00-${id}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session_meta", timestamp: "2026-11-28T10:00:00Z", payload: { cwd: repoA, git: { branch: "fix/idem", repository_url: "https://github.com/acme/payments-api.git" }, originator: "codex_cli_rs" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-11-28T10:01:00Z", payload: { role: "user", content: msg } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-11-28T10:02:00Z", payload: { role: "assistant", content: "Done! Opened https://github.com/acme/payments-api/pull/42" } })
    ];
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
  };
  writeRollout(mirroredCodexId, "Fix idempotency key collision");
  writeRollout(standaloneCodexId, "Add unit tests for refund ledger");

  // Standalone Claude JSONLs: 1 mirrored + 1 standalone (with subagent artifact)
  const writeClaude = (id, msg) => {
    const file = path.join(claudeHome, "projects", "-tmp-payments-api", `${id}.jsonl`);
    const lines = [
      JSON.stringify({ type: "user", uuid: `u-${id}`, timestamp: "2026-11-28T11:01:00Z", cwd: repoA, gitBranch: "fix/idem", message: { role: "user", content: msg } }),
      JSON.stringify({ type: "assistant", uuid: `a-${id}`, timestamp: "2026-11-28T11:02:00Z", cwd: repoA, message: { role: "assistant", content: [{ type: "text", text: "Webhook retries audited." }] } })
    ];
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
  };
  writeClaude(mirroredClaudeId, "Audit webhook retries");
  writeClaude(standaloneClaudeId, "Draft billing schema migration");
  const subDir = path.join(claudeHome, "projects", "-tmp-payments-api", standaloneClaudeId, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "sub-1.jsonl"), JSON.stringify({
    type: "assistant", uuid: "sub-a1", timestamp: "2026-11-28T11:03:00Z",
    message: { role: "assistant", content: [{ type: "text", text: "Subagent checked indexes." }] }
  }) + "\n");

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  // Preview reports exactly 5 new chats (not 7) and 2 deduped aliases!
  const preview = await previewImport({
    store,
    hostNodeId: "node_mac_01",
    roots: { paseoHome, codexHome, claudeHome }
  });
  assert.equal(preview.counts.newChats, 5);
  assert.equal(preview.counts.dedupedAliases, 2);

  // Execute import with Paseo RPC overlapping one message to confirm message-level dedup.
  const job = await runImport({
    store,
    hostNodeId: "node_mac_01",
    roots: { paseoHome, codexHome, claudeHome },
    timelineFetcher: async ({ agentId }) => {
      if (agentId !== "ag_codex") return [];
      return [
        { id: "pm1", timestamp: "2026-11-28T10:01:01Z", item: { type: "user_message", text: "Fix idempotency key collision" } }
      ];
    }
  });
  assert.equal(job.counts.newChats, 5);
  assert.equal(job.counts.dedupedAliases, 2);
  assert.equal(job.counts.artifactsWritten, 1);

  const chats = store.listChats({ includeArchived: true });
  assert.equal(chats.length, 5);

  const codexChatId = store.resolveProvenance("codex", "node_mac_01", mirroredCodexId);
  const codexChat = store.getChat(codexChatId);
  assert.equal(codexChat.executionBinding.runner, "paseo");
  assert.equal(codexChat.provenance.length, 2);
  assert.ok(codexChat.provenance.some((p) => p.sourceKind === "paseo" && p.role === "primary_writer"));
  assert.ok(codexChat.provenance.some((p) => p.sourceKind === "codex" && p.role === "transcript_backfill"));
  assert.ok(codexChat.prRefs.includes("acme/payments-api#42"));

  // Overlapping user message from Paseo RPC + Codex JSONL must appear only ONCE!
  const { events } = store.readEvents(codexChatId);
  assert.equal(events.filter((e) => e.role === "user").length, 1);
  assert.equal(events.filter((e) => e.role === "assistant").length, 1);

  // Antigravity alias resolves directly to Paseo's canonical chatId.
  const agyChatId = store.resolveProvenance("antigravity", "node_mac_01", "conv-agy-77");
  assert.ok(agyChatId);

  // Repeat import is 100% idempotent (0 new chats, 0 duplicate events).
  const job2 = await runImport({
    store,
    hostNodeId: "node_mac_01",
    roots: { paseoHome, codexHome, claudeHome }
  });
  assert.equal(job2.counts.newChats, 0);
  assert.equal(job2.counts.eventsAppended, 0);
});

test("AT-03: resumable chunked remote import survives mid-stream abort and appends new turns without duplicates", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at03-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "hub-data");
  const remoteCodexHome = path.join(root, "remote-codex");
  const remoteRepo = path.join(root, "remote-repo");
  fs.mkdirSync(path.join(remoteCodexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.mkdirSync(remoteRepo, { recursive: true });

  const sessionId = "019a0000-0000-7000-8000-000000000303";
  const rolloutFile = path.join(remoteCodexHome, "sessions", "2026", "12", "01", `rollout-2026-12-01T00-00-00-${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({ type: "session_meta", timestamp: "2026-12-01T00:00:00Z", payload: { cwd: remoteRepo, originator: "codex_cli_rs" } })
  ];
  for (let i = 1; i <= 120; i += 1) {
    lines.push(JSON.stringify({
      type: "response_item",
      timestamp: new Date(Date.parse("2026-12-01T00:00:00Z") + i * 6000).toISOString(),
      payload: { role: i % 2 === 1 ? "user" : "assistant", content: `Synthetic turn message #${i} with padding ${"x".repeat(40)}` }
    }));
  }
  fs.writeFileSync(rolloutFile, `${lines.join("\n")}\n`);

  const remoteCap = createCodingImportCapability({
    hostNodeId: "node_remote_01",
    roots: { paseoHome: path.join(root, "none-paseo"), codexHome: remoteCodexHome, claudeHome: path.join(root, "none-claude") }
  });
  const dispatch = async (_nodeId, _cap, op, payload) => remoteCap.invoke(op, payload);

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  // Abort after 1 chunk (simulating disconnect / crash mid-import).
  const paused = await pullRemoteImport({
    store,
    dispatch,
    hostNodeId: "node_remote_01",
    sources: ["codex"],
    maxChunkBytes: 4096,
    abortAfterChunks: 1
  });
  assert.equal(paused.status, "paused");
  assert.equal(paused.chunksPulled, 1);

  // Append 10 new turns while paused!
  const extraLines = [];
  for (let i = 121; i <= 130; i += 1) {
    extraLines.push(JSON.stringify({
      type: "response_item",
      timestamp: new Date(Date.parse("2026-12-01T00:00:00Z") + i * 6000).toISOString(),
      payload: { role: i % 2 === 1 ? "user" : "assistant", content: `Synthetic turn message #${i} appended` }
    }));
  }
  fs.appendFileSync(rolloutFile, `${extraLines.join("\n")}\n`);

  // Resume to completion.
  const completed = await pullRemoteImport({
    store,
    dispatch,
    hostNodeId: "node_remote_01",
    sources: ["codex"],
    maxChunkBytes: 4096
  });
  assert.equal(completed.status, "completed");

  const chatId = store.resolveProvenance("codex", "node_remote_01", sessionId);
  const { events } = store.readEvents(chatId, { limit: 500 });
  assert.equal(events.length, 130, "must have exact 130 events with 0 duplicates after crash + append + resume");
});

test("AT-04: classifies history_only vs verified_resumable vs linked_live accurately", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at04-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const paseoHome = path.join(root, "paseo");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  const validCwd = path.join(root, "valid-repo");
  const missingCwd = path.join(root, "deleted-repo");
  const conductorCwd = path.join(root, ".conductor", "ws1");
  fs.mkdirSync(path.join(paseoHome, "agents", "repo"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-repo"), { recursive: true });
  fs.mkdirSync(validCwd, { recursive: true });
  fs.mkdirSync(conductorCwd, { recursive: true });

  // (a) Codex app-owned -> history_only
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019a0000-0000-7000-8000-000000000401.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { cwd: validCwd, originator: "Codex Desktop", source: "vscode" } }) + "\n");
  // (b) Codex CLI-owned idle with valid cwd -> verified_resumable
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019a0000-0000-7000-8000-000000000402.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { cwd: validCwd, originator: "codex_cli_rs", source: "cli" } }) + "\n");
  // (c) Codex missing cwd -> history_only
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019a0000-0000-7000-8000-000000000403.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { cwd: missingCwd, originator: "codex_cli_rs", source: "cli" } }) + "\n");
  // (c2) Codex unverified CLI ownership (no source) -> fail-closed history_only
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019a0000-0000-7000-8000-000000000404.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { cwd: validCwd, originator: "codex_cli_rs" } }) + "\n");
  // (d) Conductor-hosted Claude -> history_only
  fs.writeFileSync(path.join(claudeHome, "projects", "-tmp-repo", "44444444-4444-4444-8444-444444444444.jsonl"),
    JSON.stringify({ type: "user", uuid: "u1", cwd: conductorCwd, message: { role: "user", content: "Conductor task" } }) + "\n");
  // (e) Archived Paseo agent -> history_only
  fs.writeFileSync(path.join(paseoHome, "agents", "repo", "ag_arch.json"), JSON.stringify({
    id: "ag_arch", provider: "claude", cwd: validCwd, title: "Archived Paseo", archivedAt: "2026-11-20T00:00:00Z",
    createdAt: "2026-11-19T00:00:00Z", updatedAt: "2026-11-20T00:00:00Z"
  }));

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  await runImport({ store, hostNodeId: "local", roots: { paseoHome, codexHome, claudeHome }, codexBinaryAvailable: true, claudeBinaryAvailable: true });

  const cApp = store.getChat(store.resolveProvenance("codex", "local", "019a0000-0000-7000-8000-000000000401"));
  const cCli = store.getChat(store.resolveProvenance("codex", "local", "019a0000-0000-7000-8000-000000000402"));
  const cMissing = store.getChat(store.resolveProvenance("codex", "local", "019a0000-0000-7000-8000-000000000403"));
  const cUnverified = store.getChat(store.resolveProvenance("codex", "local", "019a0000-0000-7000-8000-000000000404"));
  const cCond = store.getChat(store.resolveProvenance("claude", "local", "44444444-4444-4444-8444-444444444444"));
  const pArch = store.getChat(store.resolveProvenance("paseo", "local", "local.ag_arch"));

  assert.equal(cApp.executionState, "history_only");
  assert.equal(cCli.executionState, "verified_resumable");
  assert.equal(cMissing.executionState, "history_only");
  assert.equal(cMissing.historyOnlyReason, "cwd_missing_on_host");
  assert.equal(cUnverified.executionState, "history_only");
  assert.equal(cUnverified.historyOnlyReason, "codex_cli_ownership_unverified");
  assert.equal(cCond.executionState, "history_only");
  assert.equal(cCond.historyOnlyReason, "conductor_hosted");
  assert.equal(pArch.executionState, "history_only");
  assert.equal(pArch.historyOnlyReason, "paseo_archived");

  // Unarchiving + verifying transitions Paseo cleanly to linked_live.
  store.updateChat(pArch.chatId, { archivedAt: null });
  const verified = verifyChatResumable({ store, chatId: pArch.chatId });
  assert.equal(verified.executionState, "linked_live");
});
