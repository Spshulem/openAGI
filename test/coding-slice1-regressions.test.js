// Regression tests covering all PR #426 review findings:
// 1. Lossless export paginates >500 events without silent truncation
// 2. Remote import applies selection.projects before loading candidates
// 3. Codex & Claude parsers hold watermarks before incomplete JSONL tails
// 4. Ownership metadata (originator/source & conductorHosted) survives into verifyChatResumable
// 5. Codex & Claude redact complete multi-KB PEM keys BEFORE truncating previews
// 6. Remote pull_chunk strictly enforces maxBytes by splitting oversized records/events
// 7. Store preserves distinct same-source events (same text / distinct tool calls)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { exportCodingBundle } from "../src/coding/export.js";
import { parseClaudeTranscriptChunk } from "../src/coding/importers/claude.js";
import { parseCodexRolloutChunk, scanCodexSource } from "../src/coding/importers/codex.js";
import { runImport, verifyChatResumable } from "../src/coding/importers/index.js";
import { scanPaseoSource } from "../src/coding/importers/paseo.js";
import { CODING_IMPORT_CAPABILITY_ID, createCodingImportCapability, pullRemoteImport } from "../src/coding/remote-import.js";
import { CodingStore } from "../src/coding/store.js";
import { createHostedInterface } from "../src/hosted-interface.js";

test("PR #426 regressions: export pagination, remote selection & chunk cap, partial JSONL tail, PEM pre-truncation redaction, ownership metadata, and same-source dedup", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice1-reg-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Export paginates >500 events losslessly
  const proj = store.upsertProject({ name: "big", repoSlug: "acme/big", hostNodeId: "local" });
  const bigChat = store.createChat({ projectId: proj.projectId, title: "505 events" });
  for (let i = 1; i <= 505; i++) {
    await store.appendEvent(bigChat.chatId, {
      type: "message",
      role: i % 2 === 0 ? "assistant" : "user",
      text: `Event #${i}`,
      sourceEventKey: `local:big:${i}`,
      ts: new Date(1_700_000_000_000 + i * 1000).toISOString()
    }, { dedupe: false });
  }
  const exp = exportCodingBundle({ store, outDir: path.join(tmp, "export-big"), chatIds: [bigChat.chatId] });
  assert.equal(exp.manifest.counts.events, 505);
  const exportedLines = fs.readFileSync(path.join(exp.outDir, exp.manifest.chats[0].files.jsonl), "utf8").trim().split("\n");
  assert.equal(exportedLines.length, 505);

  // 7. Store preserves distinct same-source events & distinct toolCalls in same 5s bucket
  const sameSrcChat = store.createChat({ projectId: proj.projectId, title: "Same source distinct" });
  const tsSame = "2026-12-01T12:00:01.000Z";
  const r1 = await store.appendEvent(sameSrcChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Let me inspect that file.",
    toolCalls: [{ name: "Read", argumentsPreview: '{"path":"a.js"}' }],
    provenanceId: "claude|local|sess_1",
    sourceEventKey: "claude:sess_1:uuid_1",
    ts: tsSame
  });
  const r2 = await store.appendEvent(sameSrcChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Let me inspect that file.",
    toolCalls: [{ name: "Read", argumentsPreview: '{"path":"b.js"}' }],
    provenanceId: "claude|local|sess_1",
    sourceEventKey: "claude:sess_1:uuid_2",
    ts: tsSame
  });
  assert.equal(r1.appended, true);
  assert.equal(r2.appended, true);
  assert.equal(store.readAllEvents(sameSrcChat.chatId).length, 2);

  // 3. Incomplete JSONL tail holds watermark before partial record (Codex + Claude)
  const partialCodex = path.join(tmp, "rollout-partial.jsonl");
  const fullCodexLine = JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-01T12:00:00Z",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Hello partial" }] }
  });
  fs.writeFileSync(partialCodex, fullCodexLine.slice(0, 40), "utf8");
  const firstRead = parseCodexRolloutChunk(partialCodex, { startByteOffset: 0, sessionId: "s_part" });
  assert.equal(firstRead.events.length, 0);
  assert.equal(firstRead.nextByteOffset, 0);
  fs.appendFileSync(partialCodex, fullCodexLine.slice(40) + "\n", "utf8");
  const secondRead = parseCodexRolloutChunk(partialCodex, { startByteOffset: firstRead.nextByteOffset, sessionId: "s_part" });
  assert.equal(secondRead.events.length, 1);
  assert.equal(secondRead.events[0].text, "Hello partial");

  const partialClaude = path.join(tmp, "claude-partial.jsonl");
  const fullClaudeLine = JSON.stringify({
    type: "user",
    uuid: "u_1",
    timestamp: "2026-12-01T12:00:00Z",
    message: { content: [{ type: "text", text: "Claude partial complete" }] }
  });
  fs.writeFileSync(partialClaude, fullClaudeLine.slice(0, 35), "utf8");
  const claudeFirst = parseClaudeTranscriptChunk(partialClaude, { startByteOffset: 0, sessionId: "c_part" });
  assert.equal(claudeFirst.events.length, 0);
  assert.equal(claudeFirst.nextByteOffset, 0);
  fs.appendFileSync(partialClaude, fullClaudeLine.slice(35) + "\n", "utf8");
  const claudeSecond = parseClaudeTranscriptChunk(partialClaude, { startByteOffset: claudeFirst.nextByteOffset, sessionId: "c_part" });
  assert.equal(claudeSecond.events.length, 1);

  // 5. Multi-KB PEM private key redacted BEFORE truncating tool previews (Codex + Claude)
  const bigPem = `-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(2800)}\n-----END RSA PRIVATE KEY-----`;
  const pemCodex = path.join(tmp, "rollout-pem.jsonl");
  fs.writeFileSync(pemCodex, JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-01T12:00:00Z",
    payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ cmd: bigPem }) }
  }) + "\n", "utf8");
  const codexPemParsed = parseCodexRolloutChunk(pemCodex, { startByteOffset: 0, sessionId: "s_pem" });
  assert.ok(codexPemParsed.redactedTokens >= 1);
  assert.doesNotMatch(codexPemParsed.events[0].toolCalls[0].argumentsPreview, /BEGIN RSA PRIVATE KEY/);

  const pemClaude = path.join(tmp, "claude-pem.jsonl");
  fs.writeFileSync(pemClaude, JSON.stringify({
    type: "assistant",
    uuid: "u_pem",
    timestamp: "2026-12-01T12:00:00Z",
    message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { key: bigPem } }] }
  }) + "\n", "utf8");
  const claudePemParsed = parseClaudeTranscriptChunk(pemClaude, { startByteOffset: 0, sessionId: "c_pem" });
  assert.ok(claudePemParsed.redactedTokens >= 1);
  assert.doesNotMatch(claudePemParsed.events[0].toolCalls[0].argumentsPreview, /BEGIN RSA PRIVATE KEY/);

  // 4. Ownership metadata preserved into verifyChatResumable (CLI Codex stays verified_resumable; Conductor Claude stays history_only)
  const codexHome = path.join(tmp, "codex-home");
  const claudeHome = path.join(tmp, "claude-home");
  const workDir = path.join(tmp, "repo-alpha");
  const conductorDir = path.join(tmp, ".conductor", "ws-1");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "proj-cond"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(conductorDir, { recursive: true });

  const codexRollout = path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019c1111-1111-7000-8000-000000000001.jsonl");
  fs.writeFileSync(codexRollout, [
    JSON.stringify({ type: "session_meta", payload: { cwd: workDir, originator: "codex_cli_rs", source: "cli", git: { branch: "main", repository_url: "https://github.com/acme/alpha.git" } } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-01T12:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix alpha bug" }] } })
  ].join("\n") + "\n", "utf8");

  const claudeCond = path.join(claudeHome, "projects", "proj-cond", "sess-cond.jsonl");
  fs.writeFileSync(claudeCond, JSON.stringify({
    type: "user",
    uuid: "u_c1",
    cwd: conductorDir,
    timestamp: "2026-12-01T12:00:00Z",
    message: { content: [{ type: "text", text: "Conductor session" }] }
  }) + "\n", "utf8");

  await runImport({
    store,
    hostNodeId: "local",
    sources: ["codex", "claude"],
    roots: { codexHome, claudeHome },
    codexBinaryAvailable: true,
    claudeBinaryAvailable: true
  });
  const importedCodex = store.listAllChats().find((c) => c.provider === "codex");
  assert.equal(importedCodex.executionState, "verified_resumable");
  const reVerifiedCodex = verifyChatResumable({ store, chatId: importedCodex.chatId, codexBinaryAvailable: true });
  assert.equal(reVerifiedCodex.executionState, "verified_resumable");

  const importedClaude = store.listAllChats().find((c) => c.provider === "claude");
  assert.equal(importedClaude.executionState, "history_only");
  const reVerifiedClaude = verifyChatResumable({ store, chatId: importedClaude.chatId });
  assert.equal(reVerifiedClaude.executionState, "history_only");
  assert.equal(reVerifiedClaude.historyOnlyReason, "conductor_hosted");

  // 2 & 6. Remote import applies selection.projects AND splits oversized events strictly within maxBytes
  const oversizedRollout = path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-01-00-019c2222-2222-7000-8000-000000000002.jsonl");
  const hugeLines = [
    JSON.stringify({ type: "session_meta", payload: { cwd: workDir, originator: "codex_cli_rs", source: "cli", git: { branch: "main", repository_url: "https://github.com/acme/alpha.git" } } })
  ];
  for (let i = 0; i < 6; i++) {
    hugeLines.push(JSON.stringify({
      type: "response_item",
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Chunk ${i}: ` + "X".repeat(25_000) }] }
    }));
  }
  fs.writeFileSync(oversizedRollout, hugeLines.join("\n") + "\n", "utf8");

  const cap = createCodingImportCapability({
    hostNodeId: "node_remote_test",
    roots: { codexHome, claudeHome }
  });

  // Nonexistent project selection must return zero items
  const emptyChunk = await cap.invoke("pull_chunk", {
    sources: ["codex", "claude"],
    selection: { projects: ["nonexistent/project"] },
    maxBytes: 16_384
  });
  assert.equal(emptyChunk.items.length, 0);

  // Oversized chat must stay strictly within requested maxBytes on every chunk
  const remoteStore = new CodingStore({ dataDir: path.join(tmp, "remote-hub") });
  t.after(() => remoteStore.close());
  const chunkSizes = [];
  const job = await pullRemoteImport({
    store: remoteStore,
    hostNodeId: "node_remote_test",
    sources: ["codex"],
    selection: { projects: ["acme/alpha"] },
    maxChunkBytes: 16_384,
    dispatch: async (_nodeId, _capId, op, payload) => {
      const res = await cap.invoke(op, payload);
      if (op === "pull_chunk") {
        chunkSizes.push(Buffer.byteLength(JSON.stringify(res.items), "utf8"));
      }
      return res;
    }
  });
  assert.equal(job.status, "completed");
  assert.ok(chunkSizes.length >= 4, `expected multi-chunk split, got ${chunkSizes.length}`);
  for (const sz of chunkSizes) {
    assert.ok(sz <= 16_384, `chunk size ${sz} exceeded maxBytes 16384`);
  }
});

test("PR #426 round-2 regressions: rebuildIndex >500, async Codex state_5.sqlite, mirrored Codex dedup, remote Claude flags, Paseo metadata redaction, primary lifecycle refresh, and cached import capability", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice1-r2-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. rebuildIndexFromEvents indexes beyond 500 events
  const proj = store.upsertProject({ name: "idx", repoSlug: "acme/idx", hostNodeId: "local" });
  const bigChat = store.createChat({ projectId: proj.projectId, title: "Rebuild >500" });
  for (let i = 1; i <= 510; i++) {
    await store.appendEvent(bigChat.chatId, {
      type: "message",
      role: "assistant",
      text: i === 509 ? "needle_event_five_hundred_nine_unique" : `Filler line ${i}`,
      sourceEventKey: `local:idx:${i}`,
      ts: new Date(1_700_000_000_000 + i * 1000).toISOString()
    }, { dedupe: false });
  }
  await store.rebuildIndexFromEvents();
  const hits = await store.search("needle_event_five_hundred_nine_unique");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].chatId, bigChat.chatId);

  // 2. Codex mirrored response_item + event_msg collapses cleanly in CodingStore while distinct same-kind stays
  const mirrorFile = path.join(tmp, "rollout-mirror.jsonl");
  fs.writeFileSync(mirrorFile, [
    JSON.stringify({ type: "response_item", timestamp: "2026-12-01T12:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Deploy now" }] } }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-12-01T12:00:00Z", payload: { type: "user_message", message: "Deploy now" } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-01T12:00:01Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Deployed ok" }] } }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-12-01T12:00:01Z", payload: { type: "agent_message", message: "Deployed ok" } }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-12-01T12:00:02Z", payload: { type: "agent_message", message: "Second distinct update" } })
  ].join("\n") + "\n", "utf8");
  const mirrorParsed = parseCodexRolloutChunk(mirrorFile, { startByteOffset: 0, sessionId: "s_mir" });
  const mirrorChat = store.createChat({ projectId: proj.projectId, hostNodeId: "local", title: "Mirror Dedup", executionState: "history_only" });
  for (const ev of mirrorParsed.events) await store.appendEvent(mirrorChat.chatId, ev);
  const mirrorEvents = store.readAllEvents(mirrorChat.chatId);
  assert.equal(mirrorEvents.length, 3);
  assert.deepEqual(mirrorEvents.map((e) => e.text), ["Deploy now", "Deployed ok", "Second distinct update"]);

  // 3. Async readStateCatalog reads real SQLite state_5.sqlite catalog
  const codexHome = path.join(tmp, "codex-sql");
  const workDir = path.join(tmp, "repo-sql");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const sqlDb = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  sqlDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, rollout_path TEXT, updated_at_ms INTEGER, source TEXT,
      cwd TEXT, title TEXT, archived INTEGER, git_branch TEXT, git_origin_url TEXT,
      model TEXT, thread_source TEXT, originator TEXT
    );
  `);
  const sqlRollout = path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019c3333-3333-7000-8000-000000000003.jsonl");
  fs.writeFileSync(sqlRollout, JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-01T12:00:00Z",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "From sqlite" }] }
  }) + "\n", "utf8");
  sqlDb.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "019c3333-3333-7000-8000-000000000003",
    sqlRollout,
    Date.now(),
    "vscode",
    workDir,
    "Catalog Title From SQLite",
    1,
    "feat/sql",
    "https://github.com/acme/sqlrepo.git",
    "gpt-5-codex",
    "vscode",
    "Codex Desktop"
  );
  sqlDb.close();
  const codexScan = await scanCodexSource({ codexHome, hostNodeId: "local", includeArchived: true });
  assert.equal(codexScan.candidates.length, 1);
  assert.equal(codexScan.candidates[0].title, "Catalog Title From SQLite");
  assert.equal(codexScan.candidates[0].executionState, "history_only");
  assert.equal(codexScan.candidates[0].historyOnlyReason, "archived");
  assert.equal(codexScan.candidates[0].workspace.branch, "feat/sql");

  // 4. Remote import forwards includeSubagents & includeThinking to Claude scanner
  const claudeHome = path.join(tmp, "claude-flags");
  const claudeProj = path.join(claudeHome, "projects", "p1");
  fs.mkdirSync(path.join(claudeProj, "sess-main", "subagents"), { recursive: true });
  fs.writeFileSync(path.join(claudeProj, "sess-main.jsonl"), JSON.stringify({
    type: "assistant",
    uuid: "u_think",
    cwd: workDir,
    timestamp: "2026-12-01T12:00:00Z",
    message: { content: [{ type: "thinking", thinking: "secret chain of thought" }, { type: "text", text: "Visible answer" }] }
  }) + "\n", "utf8");
  fs.writeFileSync(path.join(claudeProj, "sess-main", "subagents", "agent-sub1.jsonl"), JSON.stringify({
    type: "user",
    uuid: "u_sub",
    cwd: workDir,
    timestamp: "2026-12-01T12:00:01Z",
    message: { content: [{ type: "text", text: "Subagent task" }] }
  }) + "\n", "utf8");
  const remoteCap = createCodingImportCapability({ hostNodeId: "remote-1", roots: { claudeHome, codexHome } });
  const noSub = await remoteCap.invoke("pull_chunk", {
    jobId: "job_nosub",
    sources: ["claude"],
    selection: { includeSubagents: false, includeThinking: true },
    maxBytes: 64_000
  });
  const withSub = await remoteCap.invoke("pull_chunk", {
    jobId: "job_withsub",
    sources: ["claude"],
    selection: { includeSubagents: true, includeThinking: false },
    maxBytes: 64_000
  });
  const extIds = new Set(noSub.items.map((it) => it.metadata?.externalId));
  assert.equal(extIds.has("sess-main"), true);
  assert.equal(noSub.items.flatMap((it) => it.artifacts ?? []).length, 0);
  assert.equal(withSub.items.flatMap((it) => it.artifacts ?? []).length, 1);
  assert.match(noSub.items.flatMap((it) => it.events ?? []).map((e) => e.text).join("\n"), /\[thinking\] secret chain of thought/);
  assert.doesNotMatch(withSub.items.flatMap((it) => it.events ?? []).map((e) => e.text).join("\n"), /\[thinking\]/);

  // 5. Paseo workspace/project metadata redaction + CodingStore defense-in-depth
  const paseoHome = path.join(tmp, "paseo-secret");
  fs.mkdirSync(path.join(paseoHome, "projects"), { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  const fakeToken = "ghp_" + "A".repeat(36);
  fs.writeFileSync(path.join(paseoHome, "projects", "projects.json"), JSON.stringify([{
    projectId: "prj_sec",
    displayName: `Proj ${fakeToken}`,
    repoSlug: `acme/${fakeToken}`
  }]), "utf8");
  fs.writeFileSync(path.join(paseoHome, "projects", "workspaces.json"), JSON.stringify([{
    workspaceId: "ws_sec",
    projectId: "prj_sec",
    title: `Release ${fakeToken}`,
    branch: `fix/${fakeToken}`,
    baseBranch: `base/${fakeToken}`,
    cwd: workDir
  }]), "utf8");
  fs.writeFileSync(path.join(paseoHome, "agents", "ag_sec.json"), JSON.stringify({
    id: "ag_sec",
    workspaceId: "ws_sec",
    title: "Live agent",
    provider: "codex",
    status: "idle",
    cwd: workDir
  }), "utf8");
  const paseoScan = await scanPaseoSource({ paseoHome, hostNodeId: "local" });
  assert.equal(paseoScan.candidates.length, 1);
  assert.doesNotMatch(paseoScan.candidates[0].workspace.displayName, /ghp_/);
  assert.doesNotMatch(paseoScan.candidates[0].workspace.branch, /ghp_/);
  assert.doesNotMatch(paseoScan.candidates[0].project.name, /ghp_/);

  // 6. Primary source re-import refreshes archivedAt/status/executionState
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome } });
  const liveChat = store.listAllChats().find((c) => c.title === "Live agent");
  assert.equal(liveChat.executionState, "linked_live");
  assert.equal(liveChat.archivedAt, null);

  fs.writeFileSync(path.join(paseoHome, "agents", "ag_sec.json"), JSON.stringify({
    id: "ag_sec",
    workspaceId: "ws_sec",
    title: "Live agent",
    provider: "codex",
    status: "archived",
    archivedAt: "2026-12-02T00:00:00.000Z",
    cwd: workDir
  }), "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome } });
  const updatedChat = store.getChat(liveChat.chatId);
  assert.equal(updatedChat.archivedAt, "2026-12-02T00:00:00.000Z");
  assert.equal(updatedChat.status, "archived");
  assert.equal(updatedChat.executionState, "history_only");
  assert.equal(updatedChat.historyOnlyReason, "paseo_archived");

  // 7. Hosted interface caches CODING_IMPORT_CAPABILITY_ID across pull_chunk calls
  const hostedDir = path.join(tmp, "hosted");
  const cacheClaudeHome = path.join(tmp, "claude-cache-cap");
  fs.mkdirSync(path.join(cacheClaudeHome, "projects", "p1"), { recursive: true });
  fs.mkdirSync(hostedDir, { recursive: true });
  fs.writeFileSync(path.join(cacheClaudeHome, "projects", "p1", "big-sess.jsonl"), [
    JSON.stringify({ type: "assistant", uuid: "u1", cwd: workDir, timestamp: "2026-12-01T12:00:00Z", message: { content: [{ type: "text", text: "A".repeat(3000) }] } }),
    JSON.stringify({ type: "assistant", uuid: "u2", cwd: workDir, timestamp: "2026-12-01T12:00:01Z", message: { content: [{ type: "text", text: "B".repeat(3000) }] } })
  ].join("\n") + "\n", "utf8");
  const hostedRuntime = { tools: { register() {}, unregister() {} } };
  const app = createHostedInterface(hostedRuntime, {
    host: "127.0.0.1",
    port: 0,
    dataDir: hostedDir,
    tickerMs: 0,
    codingNodeEnabled: true,
    codingImporterOptions: { roots: { claudeHome: cacheClaudeHome } }
  });
  await app.listen();
  t.after(async () => { await app.close?.(); });
  const refreshed = await hostedRuntime.nodeCapabilities.refresh();
  const localNodeId = refreshed[0]?.nodeId;
  assert.ok(localNodeId, "expected local nodeId from refreshed capabilities");
  const chunk1 = await hostedRuntime.nodeCapabilities.dispatch(localNodeId, CODING_IMPORT_CAPABILITY_ID, "pull_chunk", {
    jobId: "job_cached_cap",
    sources: ["claude"],
    maxBytes: 2500
  });
  assert.ok(chunk1.items.length >= 1);
  assert.equal(chunk1.hasMore, true, "expected multi-chunk pull");
  // Remove source directory between chunks: chunk2 can only return remaining items
  // if the hosted interface cached the stateful coding-import capability instance.
  fs.rmSync(cacheClaudeHome, { recursive: true, force: true });
  const chunk2 = await hostedRuntime.nodeCapabilities.dispatch(localNodeId, CODING_IMPORT_CAPABILITY_ID, "pull_chunk", {
    jobId: "job_cached_cap",
    cursor: chunk1.nextCursor,
    sources: ["claude"],
    maxBytes: 2500
  });
  assert.equal(chunk2.cursor, chunk1.nextCursor);
  assert.ok(chunk2.items.length >= 1, "expected chunk2 from cached capability session");
  assert.notDeepEqual(chunk2.items, chunk1.items);
});

test("metadata search finds a chat by its project name or repository even without matching messages", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-search-project-"));
  const store = new CodingStore({ dataDir });
  t.after(() => { store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const project = store.upsertProject({ name: "Orchid", repoSlug: "example/iris" });
  const chat = store.createChat({ projectId: project.projectId, title: "General discussion" });
  const other = store.upsertProject({ name: "Other" });
  store.createChat({ projectId: other.projectId, title: "General discussion" });
  for (const fallback of [false, true]) {
    if (fallback) store.fallback = true;
    for (const query of ["orchid discussion", "iris"]) {
      assert.deepEqual((await store.search(query)).map(({ eventId }) => eventId), [`meta:${chat.chatId}`]);
      assert.deepEqual(await store.search(query, { projectId: other.projectId }), []);
    }
  }
  await store.appendEvent(chat.chatId, { role: "user", text: "iris", sourceEventKey: "iris:1" });
  const hits = await store.search("iris");
  assert.equal(hits.length, 1);
  assert.ok(!hits[0].eventId.startsWith("meta:"));
});
