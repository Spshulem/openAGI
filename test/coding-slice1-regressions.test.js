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
import { parseCodexRolloutChunk } from "../src/coding/importers/codex.js";
import { runImport, verifyChatResumable } from "../src/coding/importers/index.js";
import { createCodingImportCapability, pullRemoteImport } from "../src/coding/remote-import.js";
import { CodingStore } from "../src/coding/store.js";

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
    roots: { codexHome, claudeHome }
  });
  const importedCodex = store.listAllChats().find((c) => c.provider === "codex");
  assert.equal(importedCodex.executionState, "verified_resumable");
  const reVerifiedCodex = verifyChatResumable({ store, chatId: importedCodex.chatId });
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
