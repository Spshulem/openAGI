// Regression tests covering PR #426 round-3 review findings:
// 1. Remote verify-resumable dispatches to owning node instead of checking hub FS
// 2. Oversized remote artifacts split across chunks and reassemble losslessly (valid JSON)
// 3. Paseo `remote:github.com/acme/repo` projectKey normalizes to `acme/repo` (same projectId as Codex)
// 4. PASEO_HOME, CODEX_HOME, and CLAUDE_CONFIG_DIR env vars are honored for default discovery/import
// 5. Local `hostNodeId: "local"` alias normalizes to localHostNodeId so provenance never duplicates
// 6. Store recovers stale lastSeq/eventCount from events.jsonl after interrupted meta write

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { exportCodingBundle } from "../src/coding/export.js";
import { parseCodexRolloutChunk, scanCodexSource } from "../src/coding/importers/codex.js";
import { previewImport, runImport, verifyChatResumable } from "../src/coding/importers/index.js";
import { scanPaseoSource } from "../src/coding/importers/paseo.js";
import { CODING_IMPORT_CAPABILITY_ID, createCodingImportCapability, pullRemoteImport } from "../src/coding/remote-import.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { CodingStore } from "../src/coding/store.js";

test("PR #426 round-3 regressions: remote verify-resumable, lossless chunked artifacts, Paseo remote projectKey normalization, provider env roots, local host alias dedup, and sequence log recovery", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice1-r3-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Remote verify-resumable dispatches to owning node (not hub filesystem)
  const remoteWorkdir = "/remote-only/workspace/repo-xyz";
  const remCodexHome = path.join(tmp, "rem-codex-verify");
  fs.mkdirSync(path.join(remCodexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.writeFileSync(
    path.join(remCodexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-codex_rem_1.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "codex_rem_1", cwd: remoteWorkdir, originator: "codex_cli_rs", source: "cli" } }) + "\n",
    "utf8"
  );
  const remoteCap = createCodingImportCapability({
    hostNodeId: "node_mac_remote",
    roots: { codexHome: remCodexHome },
    isDirectory: (dir) => dir === remoteWorkdir,
    codexBinaryAvailable: true
  });
  const proj = store.upsertProject({ name: "xyz", repoSlug: "acme/xyz", hostNodeId: "node_mac_remote" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "node_mac_remote", cwd: remoteWorkdir });
  const remoteChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "node_mac_remote",
    title: "Remote Codex",
    provider: "codex",
    executionState: "history_only",
    historyOnlyReason: "unverified",
    executionBinding: { mode: "history_only", runner: "codex", hostNodeId: "node_mac_remote", externalRef: "codex_rem_1" },
    metadata: { originator: "codex_cli_rs", source: "cli" }
  });
  let dispatchedVerifyNode = null;
  const route = createCodingRoute({
    store,
    dataDir,
    localHostNodeId: () => "node_hub_main",
    nodeDispatch: async (nodeId, capId, op, payload) => {
      if (op === "verify_resumable") dispatchedVerifyNode = nodeId;
      assert.equal(capId, CODING_IMPORT_CAPABILITY_ID);
      return remoteCap.invoke(op, payload);
    }
  });
  const verifyRes = await route(
    "POST",
    `/coding/api/chats/${remoteChat.chatId}/verify-resumable`,
    new URL(`http://x/coding/api/chats/${remoteChat.chatId}/verify-resumable`),
    async () => ({})
  );
  assert.equal(verifyRes.status, 200);
  assert.equal(dispatchedVerifyNode, "node_mac_remote");
  assert.equal(verifyRes.body.chat.executionState, "verified_resumable");
  assert.equal(verifyRes.body.chat.historyOnlyReason, null);

  // 2. Oversized Claude subagent artifact splits & reassembles losslessly as valid JSON
  const claudeHome = path.join(tmp, "claude-big-art");
  const claudeProj = path.join(claudeHome, "projects", "p-art");
  const workDir = path.join(tmp, "repo-art");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(claudeProj, "sess-art", "subagents"), { recursive: true });
  fs.writeFileSync(path.join(claudeProj, "sess-art.jsonl"), JSON.stringify({
    type: "user",
    uuid: "u_main",
    cwd: workDir,
    timestamp: "2026-12-01T12:00:00Z",
    message: { content: [{ type: "text", text: "Run big subagent" }] }
  }) + "\n", "utf8");
  const subLines = [];
  for (let i = 0; i < 45; i++) {
    subLines.push(JSON.stringify({
      type: "assistant",
      uuid: `u_sub_${i}`,
      cwd: workDir,
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      message: { content: [{ type: "text", text: `Subagent message #${i}: ${"Z".repeat(120)}` }] }
    }));
  }
  fs.writeFileSync(path.join(claudeProj, "sess-art", "subagents", "agent-big.jsonl"), subLines.join("\n") + "\n", "utf8");

  const artCap = createCodingImportCapability({ hostNodeId: "node_art", roots: { claudeHome } });
  const artStore = new CodingStore({ dataDir: path.join(tmp, "art-hub") });
  t.after(() => artStore.close());
  const artJob = await pullRemoteImport({
    store: artStore,
    hostNodeId: "node_art",
    sources: ["claude"],
    maxChunkBytes: 4096,
    dispatch: async (_nodeId, _capId, op, payload) => artCap.invoke(op, payload)
  });
  assert.equal(artJob.status, "completed");
  const importedArtChat = artStore.listAllChats()[0];
  const artPath = path.join(artStore.chatsDir, importedArtChat.chatId, "artifacts", "subagent-agent-big.json");
  assert.equal(fs.existsSync(artPath), true);
  const parsedArt = JSON.parse(fs.readFileSync(artPath, "utf8"));
  assert.equal(parsedArt.eventCount, 45);
  assert.equal(parsedArt.events.length, 45);

  // 3. Paseo `remote:github.com/acme/shared` normalizes to `acme/shared` and merges with Codex project
  const paseoHome = path.join(tmp, "paseo-norm");
  const codexHome = path.join(tmp, "codex-norm");
  fs.mkdirSync(path.join(paseoHome, "projects"), { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, "projects", "projects.json"), JSON.stringify([{
    projectId: "prj_rem",
    displayName: "Shared Repo",
    projectKey: "remote:github.com/acme/shared"
  }]), "utf8");
  fs.writeFileSync(path.join(paseoHome, "projects", "workspaces.json"), JSON.stringify([{
    workspaceId: "ws_rem",
    projectId: "prj_rem",
    cwd: workDir
  }]), "utf8");
  fs.writeFileSync(path.join(paseoHome, "agents", "ag_norm.json"), JSON.stringify({
    id: "ag_norm",
    workspaceId: "ws_rem",
    title: "Paseo Shared",
    provider: "codex",
    cwd: workDir
  }), "utf8");
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019c5555-5555-7000-8000-000000000005.jsonl"), [
    JSON.stringify({ type: "session_meta", payload: { cwd: workDir, originator: "codex_cli_rs", source: "cli", git: { branch: "main", repository_url: "https://github.com/acme/shared.git" } } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-01T12:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex Shared" }] } })
  ].join("\n") + "\n", "utf8");

  const paseoNormScan = await scanPaseoSource({ paseoHome, hostNodeId: "local" });
  assert.equal(paseoNormScan.candidates[0].project.repoSlug, "acme/shared");

  const normStore = new CodingStore({ dataDir: path.join(tmp, "norm-hub") });
  t.after(() => normStore.close());
  await runImport({
    store: normStore,
    hostNodeId: "local",
    sources: ["paseo", "codex"],
    selection: { projects: ["acme/shared"] },
    roots: { paseoHome, codexHome }
  });
  const sharedProjects = normStore.listProjects({ includeArchived: true }).filter((p) => p.repoSlug === "acme/shared");
  assert.equal(sharedProjects.length, 1);
  assert.equal(normStore.listAllChats().length, 2);
  assert.equal(normStore.listAllChats().every((c) => c.projectId === sharedProjects[0].projectId), true);

  // 4. PASEO_HOME, CODEX_HOME, and CLAUDE_CONFIG_DIR env vars are honored when roots are omitted
  const savedEnv = {
    PASEO_HOME: process.env.PASEO_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR
  };
  process.env.PASEO_HOME = paseoHome;
  process.env.CODEX_HOME = codexHome;
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const envPreview = await previewImport({ store: normStore, hostNodeId: "local", sources: ["paseo", "codex", "claude"] });
  assert.ok(envPreview.items.length >= 3, `expected >=3 candidates from env homes, got ${envPreview.items.length}`);

  // 5. Importing once without hostNodeId and once with hostNodeId: "local" deduplicates cleanly
  const aliasStore = new CodingStore({ dataDir: path.join(tmp, "alias-hub") });
  t.after(() => aliasStore.close());
  const aliasRoute = createCodingRoute({
    store: aliasStore,
    dataDir: path.join(tmp, "alias-hub"),
    localHostNodeId: () => "node_real_uuid_123",
    importerOptions: () => ({ roots: { claudeHome } })
  });
  const imp1 = await aliasRoute("POST", "/coding/api/import/run", new URL("http://x/coding/api/import/run"), async () => ({
    sources: ["claude"]
  }));
  const imp2 = await aliasRoute("POST", "/coding/api/import/run", new URL("http://x/coding/api/import/run"), async () => ({
    hostNodeId: "local",
    sources: ["claude"]
  }));
  assert.equal(imp1.status, 200);
  assert.equal(imp2.status, 200);
  assert.equal(aliasStore.listAllChats().length, 1, "local alias must normalize to real localHostNodeId");
  assert.equal(imp2.body.job.counts.newChats, 0);

  // 6. Store recovers stale lastSeq/eventCount from events.jsonl after interrupted meta write
  const recDir = path.join(tmp, "recover-hub");
  const recStore1 = new CodingStore({ dataDir: recDir });
  const recProj = recStore1.upsertProject({ name: "rec", repoSlug: "acme/rec", hostNodeId: "local" });
  const recChat = recStore1.createChat({ projectId: recProj.projectId, title: "Recover seq" });
  await recStore1.appendEvent(recChat.chatId, { type: "message", role: "user", text: "First", sourceEventKey: "k1" });
  // Simulate crash between appendJsonLine() and _writeChatMeta(): revert meta.json lastSeq back to 0!
  const metaPath = path.join(recStore1.chatsDir, recChat.chatId, "meta.json");
  const staleMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  staleMeta.lastSeq = 0;
  staleMeta.eventCount = 0;
  fs.writeFileSync(metaPath, JSON.stringify(staleMeta, null, 2), "utf8");
  recStore1.close();

  const recStore2 = new CodingStore({ dataDir: recDir });
  t.after(() => recStore2.close());
  // Retrying interrupted event dedupes cleanly and next event gets seq = 2 (NOT duplicate seq 1!)
  const retry = await recStore2.appendEvent(recChat.chatId, { type: "message", role: "user", text: "First", sourceEventKey: "k1" });
  assert.equal(retry.deduped, true);
  const second = await recStore2.appendEvent(recChat.chatId, { type: "message", role: "assistant", text: "Second", sourceEventKey: "k2" });
  assert.equal(second.appended, true);
  assert.equal(second.event.seq, 2);
  const after1 = recStore2.readEvents(recChat.chatId, { afterSeq: 1 });
  assert.deepEqual(after1.events.map((e) => e.seq), [2]);
});

test("PR #426 round-4 regressions: inode reset, archive search sync, custom_tool_call input, --no-archived CLI flag, epoch-second catalog ts, remote lifecycle refresh, event fragment reassembly, real writer locks, non-empty export rejection, and O(1) dedup cache", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice1-r4-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Replaced transcript file with larger size & different inode resets byteOffset to 0
  const claudeHome = path.join(tmp, "claude-inode");
  const workDir = path.join(tmp, "repo-r4");
  fs.mkdirSync(path.join(claudeHome, "projects", "p1"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const claudePath = path.join(claudeHome, "projects", "p1", "sess-replace.jsonl");
  fs.writeFileSync(claudePath, JSON.stringify({
    type: "user", uuid: "u1", cwd: workDir, timestamp: "2026-12-01T12:00:00Z",
    message: { content: [{ type: "text", text: "Old message" }] }
  }) + "\n", "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome } });
  const replacedChat = store.listAllChats().find((c) => c.provider === "claude");
  assert.equal(store.readAllEvents(replacedChat.chatId).length, 1);
  // Atomically replace via rename to a new inode with a LARGER file
  const replacementTmp = path.join(tmp, "replacement.jsonl");
  fs.writeFileSync(replacementTmp, JSON.stringify({
    type: "user", uuid: "u_new_1", cwd: workDir, timestamp: "2026-12-01T12:01:00Z",
    message: { content: [{ type: "text", text: "Brand new much longer replacement message ".repeat(10) }] }
  }) + "\n", "utf8");
  fs.renameSync(replacementTmp, claudePath);
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome } });
  assert.equal(store.readAllEvents(replacedChat.chatId).some((e) => e.text.includes("Brand new much longer")), true);

  // 2. Updating archivedAt refreshes search index (archived excluded when includeArchived: false, restored when unarchived)
  await store.appendEvent(replacedChat.chatId, { type: "message", role: "assistant", text: "unique_archive_flip_needle", sourceEventKey: "k_arch_1" });
  assert.equal((await store.search("unique_archive_flip_needle", { includeArchived: false })).length, 1);
  store.updateChat(replacedChat.chatId, { archivedAt: "2026-12-02T00:00:00Z", status: "archived" });
  assert.equal((await store.search("unique_archive_flip_needle", { includeArchived: false })).length, 0);
  assert.equal((await store.search("unique_archive_flip_needle", { includeArchived: true })).length, 1);
  store.updateChat(replacedChat.chatId, { archivedAt: null, status: "idle" });
  assert.equal((await store.search("unique_archive_flip_needle", { includeArchived: false })).length, 1);

  // 3. Codex custom_tool_call reads payload.input (preserving preview & PR link)
  const customFile = path.join(tmp, "rollout-custom.jsonl");
  fs.writeFileSync(customFile, JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-01T12:00:00Z",
    payload: { type: "custom_tool_call", name: "exec", input: "attach_artifact https://github.com/acme/demo/pull/777" }
  }) + "\n", "utf8");
  const customParsed = parseCodexRolloutChunk(customFile, { startByteOffset: 0, sessionId: "s_cust" });
  assert.equal(customParsed.events.length, 1);
  assert.match(customParsed.events[0].toolCalls[0].argumentsPreview, /attach_artifact/);
  assert.ok(customParsed.prRefs.includes("acme/demo#777"));

  // 4. Codex catalog integer epoch-seconds `updated_at` converts to ms properly & real writer-lock file classifies history_only
  const codexHome = path.join(tmp, "codex-r4");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "thread-writer-locks"), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, updated_at INTEGER, cwd TEXT, title TEXT, archived INTEGER, source TEXT, originator TEXT);`);
  // Jan 1 2020 in epoch seconds = 1577836800
  db.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run("old_2020", null, 1577836800, workDir, "Old 2020 thread", 0, "cli", "codex_cli_rs");
  const lockedRollout = path.join(codexHome, "sessions", "2026", "12", "01", "rollout-2026-12-01T00-00-00-019c7777-7777-7000-8000-000000000007.jsonl");
  fs.writeFileSync(lockedRollout, JSON.stringify({ type: "session_meta", payload: { cwd: workDir, originator: "codex_cli_rs", source: "cli" } }) + "\n", "utf8");
  db.close();
  // Hold an open fd on the lock file in this process so lsof detects our live PID holding it
  const lockFile = path.join(codexHome, "thread-writer-locks", "019c7777-7777-7000-8000-000000000007.lock");
  const lockFd = fs.openSync(lockFile, "w");
  t.after(() => { try { fs.closeSync(lockFd); } catch {} });

  const codexScan = await scanCodexSource({ codexHome, hostNodeId: "local", sinceMs: Date.parse("2025-01-01T00:00:00Z") });
  assert.equal(codexScan.candidates.some((c) => c.externalId === "old_2020"), false, "2020 epoch-seconds thread must be excluded by 2025 sinceMs");
  const lockedCand = codexScan.candidates.find((c) => c.externalId === "019c7777-7777-7000-8000-000000000007");
  assert.equal(lockedCand.executionState, "history_only");
  assert.equal(lockedCand.historyOnlyReason, "writer_locked");

  // 5. Remote reimport refreshes lifecycle state AND reassembles oversized events as ONE canonical event
  const paseoHome = path.join(tmp, "paseo-rem-r4");
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, "agents", "ag_rem.json"), JSON.stringify({
    id: "ag_rem", title: "Remote Paseo", provider: "codex", status: "idle", cwd: workDir
  }), "utf8");
  const bigClaudeHome = path.join(tmp, "claude-big-ev");
  fs.mkdirSync(path.join(bigClaudeHome, "projects", "p1"), { recursive: true });
  fs.writeFileSync(path.join(bigClaudeHome, "projects", "p1", "sess-huge.jsonl"), JSON.stringify({
    type: "assistant", uuid: "u_huge", cwd: workDir, timestamp: "2026-12-01T12:00:00Z",
    message: {
      content: [
        { type: "text", text: "HUGE_EVENT_BODY_" + "M".repeat(12_000) },
        { type: "tool_use", id: "tu_1", name: "Read", input: { file: "a.js" } }
      ]
    }
  }) + "\n", "utf8");

  const remStore = new CodingStore({ dataDir: path.join(tmp, "rem-hub-r4") });
  t.after(() => remStore.close());
  const remCap1 = createCodingImportCapability({ hostNodeId: "node_r4", roots: { paseoHome, claudeHome: bigClaudeHome } });
  await pullRemoteImport({
    store: remStore,
    hostNodeId: "node_r4",
    sources: ["paseo", "claude"],
    maxChunkBytes: 4096,
    dispatch: async (_n, _c, op, payload) => remCap1.invoke(op, payload)
  });
  const hugeChat = remStore.listAllChats().find((c) => c.provider === "claude");
  const hugeEvents = remStore.readAllEvents(hugeChat.chatId);
  assert.equal(hugeEvents.length, 1, "oversized remote event must reassemble into ONE canonical event");
  assert.ok(hugeEvents[0].text.length > 12_000);
  assert.equal(hugeEvents[0].toolCalls?.length, 1);

  const remPaseoChat = remStore.listAllChats().find((c) => c.title === "Remote Paseo");
  assert.equal(remPaseoChat.executionState, "linked_live");
  // Now archive at remote source and re-import
  fs.writeFileSync(path.join(paseoHome, "agents", "ag_rem.json"), JSON.stringify({
    id: "ag_rem", title: "Remote Paseo", provider: "codex", status: "archived", archivedAt: "2026-12-03T00:00:00.000Z", cwd: workDir
  }), "utf8");
  const remCap2 = createCodingImportCapability({ hostNodeId: "node_r4", roots: { paseoHome } });
  await pullRemoteImport({
    store: remStore,
    hostNodeId: "node_r4",
    sources: ["paseo"],
    dispatch: async (_n, _c, op, payload) => remCap2.invoke(op, payload)
  });
  const updatedRemPaseo = remStore.getChat(remPaseoChat.chatId);
  assert.equal(updatedRemPaseo.archivedAt, "2026-12-03T00:00:00.000Z");
  assert.equal(updatedRemPaseo.executionState, "history_only");

  // 6. Export refuses reused non-empty destination directory
  const exportDir = path.join(tmp, "export-once");
  exportCodingBundle({ store: remStore, outDir: exportDir });
  assert.throws(
    () => exportCodingBundle({ store: remStore, outDir: exportDir }),
    /export_dir_not_empty/
  );

  // 7. bin/openagi.js parses --no-archived boolean flag
  const binSrc = fs.readFileSync(new URL("../bin/openagi.js", import.meta.url), "utf8");
  assert.match(binSrc, /a === "--no-archived".*flags\["no-archived"\] = true/);
});

test("PR #426 round-5 regressions: live Claude peer recheck on verify, PATH binary resolution, root-scoped local project matching, preserved updatedAt on repeat import, and bounded watermark upload batches", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice1-r5-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Live Claude peer stays linked_live on verifyChatResumable (both local and remote)
  const claudeHome = path.join(tmp, "claude-live");
  const dirOne = path.join(tmp, "clients", "one", "api");
  const dirTwo = path.join(tmp, "clients", "two", "api");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-one"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "p-two"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "sessions"), { recursive: true });
  fs.mkdirSync(dirOne, { recursive: true });
  fs.mkdirSync(dirTwo, { recursive: true });
  const liveSessPath = path.join(claudeHome, "projects", "p-one", "sess-live-peer.jsonl");
  const oldTs = "2020-01-15T10:00:00.000Z";
  fs.writeFileSync(liveSessPath, JSON.stringify({
    type: "user", uuid: "u1", cwd: dirOne, timestamp: oldTs,
    message: { content: [{ type: "text", text: "Client one API" }] }
  }) + "\n", "utf8");
  fs.utimesSync(liveSessPath, new Date(oldTs), new Date(oldTs));
  const twoSessPath = path.join(claudeHome, "projects", "p-two", "sess-client-two.jsonl");
  fs.writeFileSync(twoSessPath, JSON.stringify({
    type: "user", uuid: "u2", cwd: dirTwo, timestamp: oldTs,
    message: { content: [{ type: "text", text: "Client two API" }] }
  }) + "\n", "utf8");
  fs.utimesSync(twoSessPath, new Date(oldTs), new Date(oldTs));
  fs.writeFileSync(path.join(claudeHome, "sessions", `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: "sess-live-peer", status: "running", cwd: dirOne
  }), "utf8");

  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const liveChat = store.getChat(store.resolveProvenance("claude", "local", "sess-live-peer"));
  const twoChat = store.getChat(store.resolveProvenance("claude", "local", "sess-client-two"));
  assert.equal(liveChat.executionState, "linked_live");
  // 3. Distinct roots sharing basename `api` get distinct canonical project IDs!
  assert.notEqual(liveChat.projectId, twoChat.projectId, "distinct local roots with same basename must not collapse into one project");

  // Local verifyChatResumable rechecks live Claude peer -> stays linked_live!
  const verifiedLocal = verifyChatResumable({ store, chatId: liveChat.chatId, claudeHome, claudeBinaryAvailable: true });
  assert.equal(verifiedLocal.executionState, "linked_live");

  // Remote verify_resumable ALSO rechecks live Claude peer -> stays linked_live!
  const remCap = createCodingImportCapability({ hostNodeId: "node_peer", roots: { claudeHome }, claudeBinaryAvailable: true });
  const remVerdict = await remCap.invoke("verify_resumable", {
    chat: { runner: "claude", externalRef: "sess-live-peer", cwd: dirOne, archived: false, metadata: { conductorHosted: false } }
  });
  assert.equal(remVerdict.executionState, "linked_live");

  // 2. Empty PATH resolves missing provider binary to history_only (claude_binary_missing)
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const noBinVerdict = verifyChatResumable({ store, chatId: twoChat.chatId, claudeHome });
    assert.equal(noBinVerdict.executionState, "history_only");
    assert.equal(noBinVerdict.historyOnlyReason, "claude_binary_missing");
  } finally {
    process.env.PATH = savedPath;
  }

  // 4. Repeat import of unchanged 2020 transcript preserves historical updatedAt (never bumps to now)
  const beforeUpdatedAt = store.getChat(twoChat.chatId).updatedAt;
  assert.equal(beforeUpdatedAt.startsWith("2020-01-15"), true, `expected 2020 updatedAt, got ${beforeUpdatedAt}`);
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const afterUpdatedAt = store.getChat(twoChat.chatId).updatedAt;
  assert.equal(afterUpdatedAt, beforeUpdatedAt, "repeat import with no new activity must preserve updatedAt");

  // 5. 1,400+ watermarks stay strictly beneath 256 KiB per outbound dispatch (and filter to requested source)
  const wmStore = new CodingStore({ dataDir: path.join(tmp, "wm-hub") });
  t.after(() => wmStore.close());
  for (let i = 0; i < 1500; i++) {
    const extId = `019c0000-0000-7000-8000-${String(i).padStart(12, "0")}`;
    wmStore.watermarks.set(`codex|node_wm|${extId}`, {
      hostNodeId: "node_wm",
      sourceKind: "codex",
      externalId: extId,
      filePath: `/Users/dev/.codex/sessions/2026/12/01/rollout-2026-12-01T00-00-00-${extId}.jsonl`,
      inode: 100000 + i,
      byteOffset: 4096 + i
    });
  }
  const wmCap = createCodingImportCapability({ hostNodeId: "node_wm", roots: { claudeHome } });
  const outboundSizes = [];
  const opsSeen = [];
  const job = await pullRemoteImport({
    store: wmStore,
    hostNodeId: "node_wm",
    sources: ["codex", "claude"],
    dispatch: async (_n, _c, op, payload) => {
      const sz = Buffer.byteLength(JSON.stringify(payload), "utf8");
      outboundSizes.push(sz);
      opsSeen.push(op);
      assert.ok(sz < 200_000, `outbound ${op} command exceeded transport cap: ${sz} bytes`);
      return wmCap.invoke(op, payload);
    }
  });
  assert.equal(job.status, "completed");
  assert.ok(opsSeen.includes("set_watermarks"), "large watermark set must be uploaded in bounded set_watermarks batches");
});

test("PR #426 round-6 regressions: offset-independent sourceEventKey, remote late alias registration, partial-tail log repair, provenance-based FTS sourceKind, and Claude session existence check", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r6-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "hub") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Offset-independent sourceEventKey: incremental import then full reread produces zero duplicates
  const codexHome = path.join(tmp, "codex-r6");
  const claudeHome = path.join(tmp, "claude-r6");
  const workDir = path.join(tmp, "work-r6");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "03"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "proj-r6"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const sid = "019c0000-0000-7000-8000-000000000601";
  const rolloutPath = path.join(codexHome, "sessions", "2026", "12", "03", `rollout-2026-12-03T10-00-00-${sid}.jsonl`);
  const line1 = JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: workDir } }) + "\n";
  const line2 = JSON.stringify({
    type: "response_item", timestamp: "2026-12-03T10:00:01.000Z",
    payload: { role: "user", content: [{ type: "input_text", text: "First message" }] }
  }) + "\n";
  const line3 = JSON.stringify({
    type: "response_item", timestamp: "2026-12-03T10:00:02.000Z",
    payload: { role: "assistant", content: [{ type: "output_text", text: "Second message" }] }
  }) + "\n";
  fs.writeFileSync(rolloutPath, line1 + line2, "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  fs.appendFileSync(rolloutPath, line3, "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  // Replace rollout file with an identical copy (new inode forces full reread from byte 0)
  const copyPath = `${rolloutPath}.copy`;
  fs.writeFileSync(copyPath, line1 + line2 + line3, "utf8");
  fs.renameSync(copyPath, rolloutPath);
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const codexChatId = store.resolveProvenance("codex", "local", sid);
  assert.equal(store.readAllEvents(codexChatId).length, 2, "full reread after incremental import must not duplicate messages");

  // Same check for Claude fallback key (without uuid)
  const claudeSessPath = path.join(claudeHome, "projects", "proj-r6", "claude-r6-nouuid.jsonl");
  const c1 = JSON.stringify({ type: "user", cwd: workDir, timestamp: "2026-12-03T10:01:00.000Z", message: { content: [{ type: "text", text: "Claude msg 1" }] } }) + "\n";
  const c2 = JSON.stringify({ type: "assistant", cwd: workDir, timestamp: "2026-12-03T10:01:05.000Z", message: { content: [{ type: "text", text: "Claude msg 2" }] } }) + "\n";
  fs.writeFileSync(claudeSessPath, c1, "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  fs.appendFileSync(claudeSessPath, c2, "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  fs.writeFileSync(`${claudeSessPath}.copy`, c1 + c2, "utf8");
  fs.renameSync(`${claudeSessPath}.copy`, claudeSessPath);
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const claudeChatId = store.resolveProvenance("claude", "local", "claude-r6-nouuid");
  assert.equal(store.readAllEvents(claudeChatId).length, 2, "Claude full reread without uuid must not duplicate messages");

  // 2. Remote Paseo chat acquiring provider sessionId later registers newly discovered aliases before standalone Codex import
  const remotePaseo = path.join(tmp, "rem-paseo");
  const remoteCodex = path.join(tmp, "rem-codex");
  fs.mkdirSync(path.join(remotePaseo, "agents"), { recursive: true });
  fs.mkdirSync(path.join(remoteCodex, "sessions", "2026", "12", "03"), { recursive: true });
  const lateSid = "019c0000-0000-7000-8000-000000000602";
  const agentFile = path.join(remotePaseo, "agents", "agent-late.json");
  fs.writeFileSync(agentFile, JSON.stringify({
    id: "agent-late",
    title: "Late Alias Agent",
    cwd: workDir,
    provider: "codex",
    status: "running",
    createdAt: "2026-12-03T10:05:00.000Z",
    updatedAt: "2026-12-03T10:05:01.000Z"
  }), "utf8");
  const remCap = createCodingImportCapability({
    hostNodeId: "node_alias",
    roots: { paseoHome: remotePaseo, codexHome: remoteCodex, claudeHome },
    codexBinaryAvailable: true,
    claudeBinaryAvailable: true
  });
  await pullRemoteImport({
    store,
    hostNodeId: "node_alias",
    sources: ["paseo"],
    dispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  // Now Paseo agent acquires persistence.sessionId and Codex rollout appears
  fs.writeFileSync(agentFile, JSON.stringify({
    id: "agent-late",
    title: "Late Alias Agent",
    cwd: workDir,
    provider: "codex",
    status: "running",
    persistence: { provider: "codex", sessionId: lateSid },
    createdAt: "2026-12-03T10:05:00.000Z",
    updatedAt: "2026-12-03T10:06:00.000Z"
  }), "utf8");
  fs.writeFileSync(
    path.join(remoteCodex, "sessions", "2026", "12", "03", `rollout-2026-12-03T10-05-00-${lateSid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: lateSid, cwd: workDir } }) + "\n"
      + JSON.stringify({ type: "response_item", timestamp: "2026-12-03T10:05:30.000Z", payload: { role: "user", content: [{ type: "input_text", text: "Merged codex prompt zzzunique602" }] } }) + "\n",
    "utf8"
  );
  await pullRemoteImport({
    store,
    hostNodeId: "node_alias",
    sources: ["paseo", "codex"],
    dispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  const aliasChats = store.listChats({ hostNodeId: "node_alias", includeArchived: true });
  assert.equal(aliasChats.length, 1, "late Paseo persistence.sessionId must dedupe into existing canonical chat instead of creating a duplicate");
  assert.equal(store.resolveProvenance("codex", "node_alias", lateSid), aliasChats[0].chatId);

  // 4. Provenance-based FTS sourceKind: Codex event merged into Paseo-owned chat matches sourceKind=codex
  // both initially, after rebuildIndexFromEvents(), and after archive/unarchive sync!
  const codexHits = await store.search("zzzunique602", { sourceKind: "codex" });
  assert.equal(codexHits.length, 1, "merged Codex event in Paseo chat must be searchable under sourceKind=codex");
  await store.rebuildIndexFromEvents();
  const rebuiltHits = await store.search("zzzunique602", { sourceKind: "codex" });
  assert.equal(rebuiltHits.length, 1, "rebuilt FTS index must preserve per-event provenance sourceKind");
  store.updateChat(aliasChats[0].chatId, { archivedAt: "2026-12-03T11:00:00.000Z" });
  const archivedHits = await store.search("zzzunique602", { sourceKind: "codex", includeArchived: true });
  assert.equal(archivedHits.length, 1, "archive sync must preserve per-event provenance sourceKind");

  // 3. Partial final JSON record in events.jsonl is repaired before appendEvent
  const tailDir = path.join(tmp, "tail-hub");
  const storeA = new CodingStore({ dataDir: tailDir });
  await storeA.ready;
  const projT = storeA.upsertProject({ name: "TailProj", rootPath: workDir, hostNodeId: "local" });
  const chatT = storeA.createChat({ projectId: projT.projectId, title: "Tail Crash Test" });
  const eventsFile = path.join(tailDir, "coding", "chats", chatT.chatId, "events.jsonl");
  fs.writeFileSync(eventsFile, '{"eventId":"evt_partial","text":"truncated without newline', "utf8");
  await storeA.close();

  const storeB = new CodingStore({ dataDir: tailDir });
  await storeB.ready;
  t.after(() => storeB.close());
  const retryRes = await storeB.appendEvent(chatT.chatId, { role: "user", text: "Recovered event after crash" });
  assert.equal(retryRes.appended, true);
  const recoveredEvents = storeB.readAllEvents(chatT.chatId);
  assert.equal(recoveredEvents.length, 1, "retried event after partial tail must be cleanly readable");
  assert.equal(recoveredEvents[0].text, "Recovered event after crash");

  // 5. Deleting an imported Claude transcript causes both local & remote verify to report history_only (session_file_missing)
  const beforeDel = verifyChatResumable({ store, chatId: claudeChatId, claudeHome, claudeBinaryAvailable: true });
  assert.equal(beforeDel.executionState, "verified_resumable");
  fs.unlinkSync(claudeSessPath);
  const afterDelLocal = verifyChatResumable({ store, chatId: claudeChatId, claudeHome, claudeBinaryAvailable: true });
  assert.equal(afterDelLocal.executionState, "history_only");
  assert.equal(afterDelLocal.historyOnlyReason, "session_file_missing");
  const afterDelRemote = await remCap.invoke("verify_resumable", {
    chat: { runner: "claude", externalRef: "claude-r6-nouuid", cwd: workDir, archived: false, metadata: { conductorHosted: false } }
  });
  assert.equal(afterDelRemote.executionState, "history_only");
  assert.equal(afterDelRemote.historyOnlyReason, "session_file_missing");
});

test("PR #426 round-7 regressions: incremental Codex mirror dedup, automatic FTS backfill on missing index, and structured secret stripping before tool argument serialization", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r7-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Incremental Codex mirror dedup across separate imports
  const codexHome = path.join(tmp, "codex-r7");
  const claudeHome = path.join(tmp, "claude-r7");
  const workDir = path.join(tmp, "work-r7");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "03"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "proj-r7"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const sid = "019c0000-0000-7000-8000-000000000701";
  const rollout = path.join(codexHome, "sessions", "2026", "12", "03", `rollout-2026-12-03T12-00-00-${sid}.jsonl`);
  const ts = "2026-12-03T12:00:01.000Z";
  fs.writeFileSync(
    rollout,
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: workDir } }) + "\n"
      + JSON.stringify({ type: "event_msg", timestamp: ts, payload: { type: "user_message", message: "Incremental mirror prompt zzz701" } }) + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  // Append mirrored response_item + tool call with structured password field
  fs.appendFileSync(
    rollout,
    JSON.stringify({ type: "response_item", timestamp: ts, payload: { role: "user", content: [{ type: "input_text", text: "Incremental mirror prompt zzz701" }] } }) + "\n"
      + JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-03T12:00:02.000Z",
          payload: {
            type: "function_call",
            name: "http_request",
            arguments: JSON.stringify({ url: "https://api.example.com", password: "opaque_internal_password_codex_987" })
          }
        }) + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const codexChatId = store.resolveProvenance("codex", "local", sid);
  const codexEvents = store.readAllEvents(codexChatId);
  assert.equal(codexEvents.filter((e) => e.type === "message").length, 1, "mirrored response_item in next incremental import must not duplicate event_msg");
  const codexToolEv = codexEvents.find((e) => e.type === "tool_call");
  assert.ok(codexToolEv, "expected Codex tool_call event");
  assert.ok(!JSON.stringify(codexToolEv).includes("opaque_internal_password_codex_987"), "Codex tool arguments must strip structured password field before serialization");

  // 3. Claude tool_use structured secret stripping in both canonical store and remote pull_chunk
  const claudeFile = path.join(claudeHome, "projects", "proj-r7", "claude-r7-sec.jsonl");
  fs.writeFileSync(
    claudeFile,
    JSON.stringify({
      type: "assistant",
      uuid: "a-sec-1",
      cwd: workDir,
      timestamp: "2026-12-03T12:05:00.000Z",
      message: {
        content: [
          { type: "tool_use", id: "tu_1", name: "http_request", input: { url: "https://api.example.com", password: "opaque_internal_password_123456789" } }
        ]
      }
    }) + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const claudeChatId = store.resolveProvenance("claude", "local", "claude-r7-sec");
  const claudeEvents = store.readAllEvents(claudeChatId);
  assert.ok(!JSON.stringify(claudeEvents).includes("opaque_internal_password_123456789"), "Claude canonical event must strip structured password field before serialization");
  const remCap = createCodingImportCapability({ hostNodeId: "node_sec", roots: { claudeHome, codexHome } });
  const chunk = await remCap.invoke("pull_chunk", { sources: ["claude", "codex"], cursor: 0 });
  assert.ok(!JSON.stringify(chunk).includes("opaque_internal_password_123456789"), "remote pull_chunk must not leak Claude structured password");
  assert.ok(!JSON.stringify(chunk).includes("opaque_internal_password_codex_987"), "remote pull_chunk must not leak Codex structured password");

  // 2. Deleting derived coding-fts.db and reopening automatically backfills search index from canonical events
  await store.close();
  fs.rmSync(path.join(dataDir, "coding", "indexes", "coding-fts.db"), { force: true });
  const reopened = new CodingStore({ dataDir });
  await reopened.ready;
  t.after(() => reopened.close());
  const backfilledHits = await reopened.search("zzz701");
  assert.equal(backfilledHits.length, 1, "reopening with missing coding-fts.db must automatically backfill FTS index from canonical events");
});

test("PR #426 round-8 regressions: primary-source workspace/project refresh, bounded expiring remote snapshots, and previewImport persisted alias consultation", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r8-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "hub") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Primary-source workspace/project update refreshes chat.workspaceId & chat.projectId (local + remote)
  const paseoHome = path.join(tmp, "paseo");
  const codexHome = path.join(tmp, "codex");
  const dirA = path.join(tmp, "repo-alpha");
  const dirB = path.join(tmp, "repo-beta");
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "03"), { recursive: true });
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const sid = "019c0000-0000-7000-8000-000000000801";
  const agentPath = path.join(paseoHome, "agents", "ag_move.json");
  fs.writeFileSync(agentPath, JSON.stringify({
    id: "ag_move",
    title: "Movable Agent",
    cwd: dirA,
    workspaceId: "ws_a",
    provider: "codex",
    status: "running",
    persistence: { provider: "codex", sessionId: sid },
    createdAt: "2026-12-03T13:00:00.000Z",
    updatedAt: "2026-12-03T13:00:01.000Z"
  }), "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome } });
  const chatBefore = store.getChat(store.resolveProvenance("paseo", "local", "local.ag_move"));
  const wksBefore = store.listWorkspaces().find((w) => w.workspaceId === chatBefore.workspaceId);
  assert.equal(wksBefore.cwd, dirA);

  // 3. Previewing matching standalone Codex rollout consults persisted store.provenanceMap -> newChats: 0!
  fs.writeFileSync(
    path.join(codexHome, "sessions", "2026", "12", "03", `rollout-2026-12-03T13-00-00-${sid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: dirA } }) + "\n"
      + JSON.stringify({ type: "response_item", timestamp: "2026-12-03T13:00:05.000Z", payload: { role: "user", content: [{ type: "input_text", text: "Preview alias match" }] } }) + "\n",
    "utf8"
  );
  const preview = await previewImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(preview.counts.newChats, 0, "previewImport must consult persisted provenanceMap aliases and not report newChats: 1");
  assert.equal(preview.counts.updatedChats, 1);

  // Move Paseo agent to dirB + ws_b and re-import -> chat workspaceId & projectId refresh!
  fs.writeFileSync(agentPath, JSON.stringify({
    id: "ag_move",
    title: "Movable Agent",
    cwd: dirB,
    workspaceId: "ws_b",
    provider: "codex",
    status: "running",
    persistence: { provider: "codex", sessionId: sid },
    createdAt: "2026-12-03T13:00:00.000Z",
    updatedAt: "2026-12-03T13:05:00.000Z"
  }), "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome } });
  const chatAfter = store.getChat(chatBefore.chatId);
  const wksAfter = store.listWorkspaces().find((w) => w.workspaceId === chatAfter.workspaceId);
  assert.equal(wksAfter.cwd, dirB, "re-importing primary source after workspace move must refresh chat.workspaceId");
  assert.notEqual(chatAfter.projectId, chatBefore.projectId, "moving to a distinct repo root must refresh chat.projectId");

  // 2. Remote import capability bounds retained snapshots and expires abandoned sessions
  let fakeClock = 1_770_000_000_000;
  // Create a multi-chunk Codex rollout so pull_chunk(cursor:0) leaves hasMore: true
  const bigRollout = path.join(codexHome, "sessions", "2026", "12", "03", `rollout-2026-12-03T13-10-00-019c0000-0000-7000-8000-000000000802.jsonl`);
  let bigLines = JSON.stringify({ type: "session_meta", payload: { id: "019c0000-0000-7000-8000-000000000802", cwd: dirA } }) + "\n";
  for (let i = 0; i < 40; i++) {
    bigLines += JSON.stringify({
      type: "response_item",
      timestamp: `2026-12-03T13:10:${String(i).padStart(2, "0")}.000Z`,
      payload: { role: "user", content: [{ type: "input_text", text: `Line ${i} ${"x".repeat(400)}` }] }
    }) + "\n";
  }
  fs.writeFileSync(bigRollout, bigLines, "utf8");
  const boundedCap = createCodingImportCapability({
    hostNodeId: "node_bound",
    roots: { codexHome },
    maxSessions: 2,
    sessionTtlMs: 5000,
    now: () => fakeClock
  });
  for (let i = 0; i < 5; i++) {
    const ch = await boundedCap.invoke("pull_chunk", { sources: ["codex"], cursor: 0, maxBytes: 4096 });
    assert.equal(ch.hasMore, true);
  }
  assert.ok(boundedCap.activeSessionCount <= 2, `abandoned remote sessions must be capped at 2, got ${boundedCap.activeSessionCount}`);
  fakeClock += 10_000;
  assert.equal(boundedCap.activeSessionCount, 0, "idle abandoned remote sessions must expire after sessionTtlMs");
});

test("PR #426 round-9 regressions: rewritten Codex rollout at same byte offset appends new message, and missing Codex rollout classifies history_only", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r9-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "hub") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const codexHome = path.join(tmp, "codex-r9");
  const workDir = path.join(tmp, "work-r9");
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "03"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const sid = "019c0000-0000-7000-8000-000000000901";
  const rollout = path.join(codexHome, "sessions", "2026", "12", "03", `rollout-2026-12-03T14-00-00-${sid}.jsonl`);
  const metaLine = JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: workDir, source: "cli" } }) + "\n";
  const origMsg = JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-03T14:00:01.000Z",
    payload: { role: "user", content: [{ type: "input_text", text: "Original message AAAA" }] }
  }) + "\n";
  fs.writeFileSync(rollout, metaLine + origMsg, "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const chatId = store.resolveProvenance("codex", "local", sid);
  assert.equal(store.readAllEvents(chatId).length, 1);

  // Replace rollout with a new inode containing a DIFFERENT message at the exact same byte offset!
  const rewrittenMsg = JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-03T14:00:02.000Z",
    payload: { role: "user", content: [{ type: "input_text", text: "Rewritten message BBBB" }] }
  }) + "\n";
  const rewrittenTmp = `${rollout}.new`;
  fs.writeFileSync(rewrittenTmp, metaLine + rewrittenMsg, "utf8");
  fs.renameSync(rewrittenTmp, rollout);
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const eventsAfterRewrite = store.readAllEvents(chatId);
  assert.equal(eventsAfterRewrite.length, 2, "rewritten Codex message at same byte offset must NOT be dropped");
  assert.ok(eventsAfterRewrite.some((e) => e.text === "Rewritten message BBBB"));

  // Re-importing identical replaced file again must NOT duplicate
  const copyTmp = `${rollout}.copy`;
  fs.writeFileSync(copyTmp, metaLine + rewrittenMsg, "utf8");
  fs.renameSync(copyTmp, rollout);
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(store.readAllEvents(chatId).length, 2, "identical reread must still dedupe");

  // 2. Deleting Codex rollout file causes local & remote verify to report history_only (session_file_missing)
  const beforeDel = verifyChatResumable({ store, chatId, codexHome, codexBinaryAvailable: true });
  assert.equal(beforeDel.executionState, "verified_resumable");
  fs.unlinkSync(rollout);
  const afterDelLocal = verifyChatResumable({ store, chatId, codexHome, codexBinaryAvailable: true });
  assert.equal(afterDelLocal.executionState, "history_only");
  assert.equal(afterDelLocal.historyOnlyReason, "session_file_missing");
  const remCap = createCodingImportCapability({ hostNodeId: "node_r9", roots: { codexHome }, codexBinaryAvailable: true });
  const afterDelRemote = await remCap.invoke("verify_resumable", {
    chat: { runner: "codex", externalRef: sid, cwd: workDir, archived: false, metadata: { source: "cli" } }
  });
  assert.equal(afterDelRemote.executionState, "history_only");
  assert.equal(afterDelRemote.historyOnlyReason, "session_file_missing");
});

test("PR #426 round-10 regressions: remote import preview reconciles against hub provenance, and partial FTS index repairs missing rows on retry and reopen", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r10-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Remote import preview reconciles against hub's provenance store (newChats: 0 after prior import)
  const remClaudeHome = path.join(tmp, "rem-claude-r10");
  const remWorkDir = path.join(tmp, "rem-work-r10");
  fs.mkdirSync(path.join(remClaudeHome, "projects", "proj-r10"), { recursive: true });
  fs.mkdirSync(remWorkDir, { recursive: true });
  fs.writeFileSync(
    path.join(remClaudeHome, "projects", "proj-r10", "claude-rem-r10.jsonl"),
    JSON.stringify({
      type: "user",
      uuid: "u-r10-1",
      cwd: remWorkDir,
      timestamp: "2026-12-03T15:00:00.000Z",
      message: { content: [{ type: "text", text: "Remote preview reconcile test" }] }
    }) + "\n",
    "utf8"
  );
  const remCap = createCodingImportCapability({
    hostNodeId: "node_prev_10",
    roots: { claudeHome: remClaudeHome },
    claudeBinaryAvailable: true
  });
  await pullRemoteImport({
    store,
    hostNodeId: "node_prev_10",
    sources: ["claude"],
    dispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  const route = createCodingRoute({
    store,
    dataDir,
    localHostNodeId: () => "node_hub_main",
    nodeDispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  const prevRes = await route(
    "POST",
    "/coding/api/import/preview",
    new URL("http://x/coding/api/import/preview"),
    async () => ({ hostNodeId: "node_prev_10", sources: ["claude"] })
  );
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.body.preview.counts.newChats, 0, "already-imported remote chat must not be previewed as newChats: 1");
  assert.equal(prevRes.body.preview.counts.updatedChats, 1);

  // 2. Partial FTS index missing a persisted event repairs on dedup retry AND on store reopen
  const partialDir = path.join(tmp, "partial-fts");
  const s1 = new CodingStore({ dataDir: partialDir });
  await s1.ready;
  const p = s1.upsertProject({ name: "PartialFts", rootPath: remWorkDir, hostNodeId: "local" });
  const c = s1.createChat({ projectId: p.projectId, title: "Partial FTS Chat" });
  await s1.appendEvent(c.chatId, { role: "user", text: "First indexed alpha10", sourceEventKey: "k:1" });
  // Simulate an indexing failure after events.jsonl append for event 2
  const origIndexRow = s1._indexEventRow.bind(s1);
  s1._indexEventRow = async () => { throw new Error("simulated_fts_write_error"); };
  await assert.rejects(
    () => s1.appendEvent(c.chatId, { role: "assistant", text: "Second missing beta10", sourceEventKey: "k:2" }),
    /simulated_fts_write_error/
  );
  s1._indexEventRow = origIndexRow;
  // The chat preview may match before the canonical event has an FTS row.
  // Check for the persisted event itself so a metadata hit cannot mask failed repair.
  const eventMatches = async (store, term) => (await store.search(term))
    .filter((hit) => hit.chatId === c.chatId && !hit.eventId.startsWith("meta:"));
  assert.equal((await eventMatches(s1, "beta10")).length, 0, "beta10 event row missing before repair");
  // Retrying the persisted event repairs its missing search row even though it deduplicates!
  const retry = await s1.appendEvent(c.chatId, { role: "assistant", text: "Second missing beta10", sourceEventKey: "k:2" });
  assert.equal(retry.deduped, true);
  assert.equal((await eventMatches(s1, "beta10")).length, 1, "retrying persisted event must repair missing FTS row");

  // Also test reopen recovery when DB already has 1 row and another persisted event is missing from FTS
  s1._indexEventRow = async () => { throw new Error("simulated_fts_write_error_2"); };
  await assert.rejects(
    () => s1.appendEvent(c.chatId, { role: "user", text: "Third missing gamma10", sourceEventKey: "k:3" }),
    /simulated_fts_write_error_2/
  );
  await s1.close();
  const s2 = new CodingStore({ dataDir: partialDir });
  await s2.ready;
  t.after(() => s2.close());
  assert.equal((await eventMatches(s2, "gamma10")).length, 1, "reopening store with partially populated FTS DB must backfill missing canonical events");
});

test("PR #426 round-11 regressions: consistent remote Paseo serverId across preview/import, and secondary transcript backfill preserves workspace & project ownership", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r11-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Remote Paseo agent without provider-session alias uses consistent serverId across discover/preview/import
  const remPaseoHome = path.join(tmp, "rem-paseo-r11");
  const remRepoDir = path.join(tmp, "rem-repo-r11");
  fs.mkdirSync(path.join(remPaseoHome, "agents"), { recursive: true });
  fs.mkdirSync(remRepoDir, { recursive: true });
  fs.writeFileSync(
    path.join(remPaseoHome, "agents", "ag_rem_only.json"),
    JSON.stringify({
      id: "ag_rem_only",
      title: "Remote Paseo Only Agent",
      cwd: remRepoDir,
      provider: "codex",
      status: "running",
      createdAt: "2026-12-03T16:00:00.000Z",
      updatedAt: "2026-12-03T16:00:05.000Z"
    }),
    "utf8"
  );
  const remCap = createCodingImportCapability({
    hostNodeId: "node_paseo_11",
    roots: { paseoHome: remPaseoHome }
  });
  await pullRemoteImport({
    store,
    hostNodeId: "node_paseo_11",
    sources: ["paseo"],
    dispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  const route = createCodingRoute({
    store,
    dataDir,
    localHostNodeId: () => "node_hub_main",
    nodeDispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  const prevRes = await route(
    "POST",
    "/coding/api/import/preview",
    new URL("http://x/coding/api/import/preview"),
    async () => ({ hostNodeId: "node_paseo_11", sources: ["paseo"] })
  );
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.body.preview.counts.newChats, 0, "remote Paseo preview must use hostNodeId serverId matching pullRemoteImport");
  assert.equal(prevRes.body.preview.counts.updatedChats, 1);

  // 2. Secondary Claude transcript backfill in a worktree preserves original Paseo project & workspace ownership (local + remote)
  const localPaseo = path.join(tmp, "local-paseo");
  const localClaude = path.join(tmp, "local-claude");
  const repoRoot = path.join(tmp, "canonical-repo");
  const wtDir = path.join(tmp, "worktrees", "wt-feat-11");
  fs.mkdirSync(path.join(localPaseo, "agents"), { recursive: true });
  fs.mkdirSync(path.join(localClaude, "projects", "wt-proj"), { recursive: true });
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  const claudeSid = "claude-wt-r11";
  fs.writeFileSync(
    path.join(localPaseo, "agents", "ag_wt.json"),
    JSON.stringify({
      id: "ag_wt",
      title: "Worktree Paseo Claude",
      cwd: wtDir,
      projectRoot: repoRoot,
      repoSlug: "acme/canonical-repo",
      workspaceId: "ws_wt_11",
      provider: "claude",
      status: "running",
      persistence: { provider: "claude", sessionId: claudeSid },
      createdAt: "2026-12-03T16:10:00.000Z",
      updatedAt: "2026-12-03T16:10:01.000Z"
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(localClaude, "projects", "wt-proj", `${claudeSid}.jsonl`),
    JSON.stringify({
      type: "user",
      uuid: "u-wt-1",
      cwd: wtDir,
      timestamp: "2026-12-03T16:10:02.000Z",
      message: { content: [{ type: "text", text: "Backfill from standalone Claude transcript" }] }
    }) + "\n",
    "utf8"
  );

  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome: localPaseo } });
  const origChat = store.getChat(store.resolveProvenance("paseo", "local", "local.ag_wt"));
  const origProjectCount = store.listProjects().length;
  const origWs = store.listWorkspaces().find((w) => w.workspaceId === origChat.workspaceId);
  assert.equal(origWs.projectId, origChat.projectId);

  // Local secondary backfill
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome: localClaude }, claudeBinaryAvailable: true });
  const afterLocalChat = store.getChat(origChat.chatId);
  const afterLocalWs = store.listWorkspaces().find((w) => w.workspaceId === origChat.workspaceId);
  assert.equal(store.listProjects().length, origProjectCount, "secondary Claude backfill must not create a stray worktree project");
  assert.equal(afterLocalWs.projectId, origChat.projectId, "secondary Claude backfill must not reparent existing workspace");
  assert.equal(afterLocalChat.projectId, origChat.projectId);
  assert.equal(store.readAllEvents(origChat.chatId).length, 1, "backfill events must still append");

  // Remote secondary backfill
  const remWtCap = createCodingImportCapability({
    hostNodeId: "node_wt_11",
    roots: { paseoHome: localPaseo, claudeHome: localClaude },
    claudeBinaryAvailable: true
  });
  await pullRemoteImport({
    store,
    hostNodeId: "node_wt_11",
    sources: ["paseo"],
    dispatch: async (_n, _c, op, payload) => remWtCap.invoke(op, payload)
  });
  const remChat = store.getChat(store.resolveProvenance("paseo", "node_wt_11", "node_wt_11.ag_wt"));
  const remProjectCountBefore = store.listProjects().length;
  await pullRemoteImport({
    store,
    hostNodeId: "node_wt_11",
    sources: ["claude"],
    dispatch: async (_n, _c, op, payload) => remWtCap.invoke(op, payload)
  });
  const remWsAfter = store.listWorkspaces().find((w) => w.workspaceId === remChat.workspaceId);
  assert.equal(store.listProjects().length, remProjectCountBefore, "remote secondary backfill must not create a stray worktree project");
  assert.equal(remWsAfter.projectId, remChat.projectId, "remote secondary backfill must not reparent existing workspace");
});

test("PR #426 round-12 regressions: fail-closed depth limit in redaction, O(1) dedup without quadratic rescans, main-data forwarding for owner export, and sdk-ts Claude ownership guard", async (t) => {
  const { stripSecretFields, redactCodingEvent } = await import("../src/coding/redact.js");
  const { isMainDataRoute } = await import("../src/main-data-router.js");
  const { isMobileRouteAllowed } = await import("../src/mobile-node.js");

  // 1. Deeply nested (>12 levels) secrets fail closed in stripSecretFields & redactCodingEvent
  let deepObj = { password: "deep_nested_secret_password_999" };
  for (let i = 0; i < 15; i += 1) deepObj = { nested: deepObj };
  const stripped = stripSecretFields(deepObj);
  assert.ok(!JSON.stringify(stripped.value).includes("deep_nested_secret_password_999"), "stripSecretFields must fail closed at depth limit");
  assert.ok(stripped.redactedCount >= 1);
  const redEv = redactCodingEvent({ role: "assistant", text: "ok", metadata: deepObj });
  assert.ok(!JSON.stringify(redEv.event).includes("deep_nested_secret_password_999"), "redactCodingEvent must fail closed at depth limit");
  assert.ok(redEv.redactedCount >= 1);

  // 2. Duplicate replays do NOT rescan the canonical log unless reconciliation is actually needed
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r12-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "hub") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const proj = store.upsertProject({ name: "NoRescan", rootPath: tmp, hostNodeId: "local" });
  const chat = store.createChat({ projectId: proj.projectId, title: "Dedup Perf" });
  for (let i = 0; i < 10; i += 1) {
    await store.appendEvent(chat.chatId, { role: "user", text: `Event ${i}`, sourceEventKey: `perf:${i}` });
  }
  let metaScans = 0;
  let idxScans = 0;
  const origMeta = store._reconcileChatMetaFromLog.bind(store);
  const origIdx = store._reconcileChatIndexRowsSync.bind(store);
  store._reconcileChatMetaFromLog = (...a) => { metaScans += 1; return origMeta(...a); };
  store._reconcileChatIndexRowsSync = (...a) => { idxScans += 1; return origIdx(...a); };
  for (let i = 0; i < 10; i += 1) {
    const r = await store.appendEvent(chat.chatId, { role: "user", text: `Event ${i}`, sourceEventKey: `perf:${i}` });
    assert.equal(r.deduped, true);
  }
  assert.equal(metaScans, 0, "clean duplicate replays must not rescan events.jsonl for meta");
  assert.equal(idxScans, 0, "clean duplicate replays must not rescan events.jsonl for FTS index");

  // 3. Owner export forwards to main canonical store while staying blocked on mobile allowlist
  assert.equal(isMainDataRoute("POST", "/coding/api/export"), true, "POST /coding/api/export must forward to main canonical store");
  assert.equal(isMobileRouteAllowed("POST", "/coding/api/export"), false, "POST /coding/api/export must stay outside mobile allowlist");

  // 4. Claude transcript with entrypoint: "sdk-ts" outside Conductor dir is classified history_only (conductor_hosted)
  const claudeHome = path.join(tmp, "claude-sdk");
  const plainWorkDir = path.join(tmp, "plain-app");
  fs.mkdirSync(path.join(claudeHome, "projects", "plain-app"), { recursive: true });
  fs.mkdirSync(plainWorkDir, { recursive: true });
  const sdkSid = "claude-sdk-ts-r12";
  fs.writeFileSync(
    path.join(claudeHome, "projects", "plain-app", `${sdkSid}.jsonl`),
    JSON.stringify({
      type: "user",
      uuid: "u-sdk-1",
      cwd: plainWorkDir,
      entrypoint: "sdk-ts",
      timestamp: "2026-12-03T17:00:00.000Z",
      message: { content: [{ type: "text", text: "SDK hosted session" }] }
    }) + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const sdkChatId = store.resolveProvenance("claude", "local", sdkSid);
  const sdkChat = store.getChat(sdkChatId);
  assert.equal(sdkChat.executionState, "history_only");
  assert.equal(sdkChat.historyOnlyReason, "conductor_hosted");
  assert.equal(sdkChat.metadata.entrypoint, "sdk-ts");

  const localVerify = verifyChatResumable({ store, chatId: sdkChatId, claudeHome, claudeBinaryAvailable: true });
  assert.equal(localVerify.executionState, "history_only");
  assert.equal(localVerify.historyOnlyReason, "conductor_hosted");

  const remCap = createCodingImportCapability({ hostNodeId: "node_sdk_12", roots: { claudeHome }, claudeBinaryAvailable: true });
  const remVerify = await remCap.invoke("verify_resumable", {
    chat: { runner: "claude", externalRef: sdkSid, cwd: plainWorkDir, metadata: { entrypoint: "sdk-ts", conductorHosted: false } }
  });
  assert.equal(remVerify.executionState, "history_only");
  assert.equal(remVerify.historyOnlyReason, "conductor_hosted");
  const cwdCheck = await remCap.invoke("check_writer_locks", { cwd: plainWorkDir });
  assert.equal(cwdCheck.cwdExists, true);
  const missingCwdCheck = await remCap.invoke("check_writer_locks", { cwd: path.join(tmp, "does-not-exist") });
  assert.equal(missingCwdCheck.cwdExists, false);
});

test("PR #426 round-13 regressions: Claude thinking backfill on option flip, failed import persists terminal status, and malformed JSONL fallback index self-recovers", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r13-"));
  const dataDir = path.join(tmp, "hub");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Local & remote Claude thinking backfill when re-importing with includeThinking: true after default false
  const claudeHome = path.join(tmp, "claude-think");
  const workDir = path.join(tmp, "work-think");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-think"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const sid = "claude-think-r13";
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-think", `${sid}.jsonl`),
    JSON.stringify({
      type: "assistant",
      uuid: "a-think-1",
      cwd: workDir,
      timestamp: "2026-12-03T18:00:00.000Z",
      message: {
        content: [
          { type: "thinking", thinking: "deep reasoning token zzz913" },
          { type: "text", text: "Final visible response" }
        ]
      }
    }) + "\n",
    "utf8"
  );

  // First import: includeThinking: false
  await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: false }, roots: { claudeHome }, claudeBinaryAvailable: true });
  const localChatId = store.resolveProvenance("claude", "local", sid);
  assert.equal(store.readAllEvents(localChatId).length, 1);
  assert.ok(!store.readAllEvents(localChatId).some((e) => e.text.includes("zzz913")));

  // Second import: includeThinking: true -> backfills thinking block without duplicating visible message!
  const backfillJob = await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: true }, roots: { claudeHome }, claudeBinaryAvailable: true });
  assert.equal(backfillJob.counts.eventsAppended, 1);
  assert.ok(store.readAllEvents(localChatId).some((e) => e.text.includes("[thinking] deep reasoning token zzz913")));
  // Third import with includeThinking: true -> 0 duplicates
  const repeatJob = await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: true }, roots: { claudeHome }, claudeBinaryAvailable: true });
  assert.equal(repeatJob.counts.eventsAppended, 0);

  // Remote equivalent
  const remCap = createCodingImportCapability({ hostNodeId: "node_think_13", roots: { claudeHome }, claudeBinaryAvailable: true });
  await pullRemoteImport({
    store,
    hostNodeId: "node_think_13",
    sources: ["claude"],
    selection: { includeThinking: false },
    dispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  const remChatId = store.resolveProvenance("claude", "node_think_13", sid);
  assert.ok(!store.readAllEvents(remChatId).some((e) => e.text.includes("zzz913")));
  await pullRemoteImport({
    store,
    hostNodeId: "node_think_13",
    sources: ["claude"],
    selection: { includeThinking: true },
    dispatch: async (_n, _c, op, payload) => remCap.invoke(op, payload)
  });
  assert.ok(store.readAllEvents(remChatId).some((e) => e.text.includes("[thinking] deep reasoning token zzz913")));

  // 2. Failed local & remote imports persist status: "failed" instead of leaving job stuck in "running"
  const paseoHome = path.join(tmp, "paseo-fail");
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, "agents", "ag_fail.json"), JSON.stringify({
    id: "ag_fail", title: "Failing Agent", cwd: workDir, provider: "codex", status: "running"
  }), "utf8");
  await assert.rejects(
    () => runImport({
      store,
      hostNodeId: "local",
      sources: ["paseo"],
      roots: { paseoHome },
      jobId: "imp_local_fail_13",
      timelineFetcher: async () => { throw new Error("RPC disconnected"); }
    }),
    /RPC disconnected/
  );
  const failedLocalJob = store.listImportJobs().find((j) => j.jobId === "imp_local_fail_13");
  assert.equal(failedLocalJob.status, "failed", "failed local import must persist terminal status: failed");
  assert.match(failedLocalJob.error ?? "", /RPC disconnected/);

  await assert.rejects(
    () => pullRemoteImport({
      store,
      hostNodeId: "node_fail_13",
      sources: ["claude"],
      jobId: "imp_rem_fail_13",
      dispatch: async () => { throw new Error("node_offline_mid_pull"); }
    }),
    /node_offline_mid_pull/
  );
  const failedRemJob = store.listImportJobs().find((j) => j.jobId === "imp_rem_fail_13");
  assert.equal(failedRemJob.status, "failed", "failed remote import must persist terminal status: failed");

  // 3. Fallback JSONL search index recovers malformed truncated record without disabling search
  const fbDir = path.join(tmp, "fallback-corrupt");
  const fbStore = new CodingStore({ dataDir: fbDir });
  await fbStore.ready;
  t.after(() => fbStore.close());
  fbStore.fallback = true;
  if (fbStore.db) { try { fbStore.db.close(); } catch {} fbStore.db = null; }
  const fp = fbStore.upsertProject({ name: "Fallback", rootPath: workDir, hostNodeId: "local" });
  const fc = fbStore.createChat({ projectId: fp.projectId, title: "Fallback Chat" });
  await fbStore.appendEvent(fc.chatId, { role: "user", text: "First valid fallback alpha913", sourceEventKey: "fb:1" });
  await fbStore.appendEvent(fc.chatId, { role: "assistant", text: "Second valid fallback beta913", sourceEventKey: "fb:2" });
  // Corrupt the second line of coding-fts.jsonl by truncating it mid-JSON!
  const lines = fs.readFileSync(fbStore.fallbackIndexPath, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 2);
  fs.writeFileSync(fbStore.fallbackIndexPath, `${lines[0]}\n${lines[1].slice(0, 25)}`, "utf8");
  // Even BEFORE reconciliation, search must still return the valid first record (not [])!
  const beforeRec = await fbStore.search("alpha913");
  assert.equal(beforeRec.length, 1, "malformed line in fallback index must not disable search for valid lines");
  // Reconciliation must repair the truncated tail and restore the missing second record!
  fbStore._reconcileMissingFallbackIndexRowsSync();
  const afterRecAlpha = await fbStore.search("alpha913");
  const afterRecBeta = await fbStore.search("beta913");
  assert.equal(afterRecAlpha.length, 1);
  assert.equal(afterRecBeta.length, 1, "reconciled fallback index must restore truncated record cleanly");
});

test("PR #426 round-14 regressions: thinking coverage across true->append->false->true, primary-source title refresh, and expired snapshot cursor rejection & recovery", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r14-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "hub") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Thinking coverage tracks covered offset across true -> append -> false -> true (local & remote)
  const claudeHome = path.join(tmp, "claude-cov");
  const workDir = path.join(tmp, "work-cov");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-cov"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const covFile = path.join(claudeHome, "projects", "p-cov", "claude-cov-14.jsonl");
  const line1 = JSON.stringify({
    type: "assistant",
    uuid: "a-cov-1",
    cwd: workDir,
    timestamp: "2026-12-03T19:00:00.000Z",
    message: { content: [{ type: "thinking", thinking: "first thought z1" }, { type: "text", text: "Reply 1" }] }
  }) + "\n";
  const line2 = JSON.stringify({
    type: "assistant",
    uuid: "a-cov-2",
    cwd: workDir,
    timestamp: "2026-12-03T19:01:00.000Z",
    message: { content: [{ type: "thinking", thinking: "second thought z2" }, { type: "text", text: "Reply 2" }] }
  }) + "\n";
  fs.writeFileSync(covFile, line1, "utf8");

  await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: true }, roots: { claudeHome }, claudeBinaryAvailable: true });
  fs.appendFileSync(covFile, line2, "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: false }, roots: { claudeHome }, claudeBinaryAvailable: true });
  const covChatId = store.resolveProvenance("claude", "local", "claude-cov-14");
  assert.ok(!store.readAllEvents(covChatId).some((e) => e.text.includes("second thought z2")));
  const reEnabled = await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: true }, roots: { claudeHome }, claudeBinaryAvailable: true });
  assert.equal(reEnabled.counts.eventsAppended, 1, "re-enabling includeThinking must backfill the newly appended thinking block");
  assert.ok(store.readAllEvents(covChatId).some((e) => e.text.includes("second thought z2")));

  // Remote equivalent of true -> append -> false -> true
  fs.writeFileSync(covFile, line1, "utf8");
  const remCovCap = createCodingImportCapability({ hostNodeId: "node_cov_14", roots: { claudeHome }, claudeBinaryAvailable: true });
  await pullRemoteImport({ store, hostNodeId: "node_cov_14", sources: ["claude"], selection: { includeThinking: true }, dispatch: async (_n, _c, op, p) => remCovCap.invoke(op, p) });
  fs.appendFileSync(covFile, line2, "utf8");
  await pullRemoteImport({ store, hostNodeId: "node_cov_14", sources: ["claude"], selection: { includeThinking: false }, dispatch: async (_n, _c, op, p) => remCovCap.invoke(op, p) });
  await pullRemoteImport({ store, hostNodeId: "node_cov_14", sources: ["claude"], selection: { includeThinking: true }, dispatch: async (_n, _c, op, p) => remCovCap.invoke(op, p) });
  const remCovChatId = store.resolveProvenance("claude", "node_cov_14", "claude-cov-14");
  assert.ok(store.readAllEvents(remCovChatId).some((e) => e.text.includes("second thought z2")), "remote true->append->false->true must backfill second thinking block");

  // 2. Primary-source updates refresh placeholder / renamed titles without letting secondary backfills overwrite them
  const titleClaudeHome = path.join(tmp, "claude-title");
  fs.mkdirSync(path.join(titleClaudeHome, "projects", "p-title"), { recursive: true });
  const titleFile = path.join(titleClaudeHome, "projects", "p-title", "session1.jsonl");
  fs.writeFileSync(titleFile, JSON.stringify({ type: "system", uuid: "s1", cwd: workDir, timestamp: "2026-12-03T19:05:00.000Z" }) + "\n", "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome: titleClaudeHome }, claudeBinaryAvailable: true });
  const titleChatId = store.resolveProvenance("claude", "local", "session1");
  assert.match(store.getChat(titleChatId).title, /^Claude session1/i);
  fs.appendFileSync(titleFile, JSON.stringify({
    type: "user", uuid: "u1", cwd: workDir, timestamp: "2026-12-03T19:05:05.000Z",
    message: { content: [{ type: "text", text: "Fix customer checkout timeout" }] }
  }) + "\n", "utf8");
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome: titleClaudeHome }, claudeBinaryAvailable: true });
  assert.equal(store.getChat(titleChatId).title, "Fix customer checkout timeout", "primary-source reimport must refresh placeholder title once user prompt appears");

  // 3. Expired remote snapshot rejects nonzero cursor AND pullRemoteImport recovers cleanly without skipping newly appended messages!
  const expClaudeHome = path.join(tmp, "claude-exp");
  fs.mkdirSync(path.join(expClaudeHome, "projects", "p-exp"), { recursive: true });
  const f1 = path.join(expClaudeHome, "projects", "p-exp", "sess-a.jsonl");
  const f2 = path.join(expClaudeHome, "projects", "p-exp", "sess-b.jsonl");
  let f1Lines = "";
  for (let i = 1; i <= 20; i += 1) {
    f1Lines += JSON.stringify({
      type: "user", uuid: `fa-${i}`, cwd: workDir, timestamp: `2026-12-03T19:10:${String(i).padStart(2, "0")}.000Z`,
      message: { content: [{ type: "text", text: `Session A msg ${i} ${"x".repeat(250)}` }] }
    }) + "\n";
  }
  fs.writeFileSync(f1, f1Lines, "utf8");
  fs.writeFileSync(f2, JSON.stringify({
    type: "user", uuid: "fb-1", cwd: workDir, timestamp: "2026-12-03T19:11:00.000Z",
    message: { content: [{ type: "text", text: `Session B msg 1 ${"y".repeat(250)}` }] }
  }) + "\n", "utf8");

  let fakeNow = 1_770_000_000_000;
  const expCap = createCodingImportCapability({
    hostNodeId: "node_exp_14",
    roots: { claudeHome: expClaudeHome },
    sessionTtlMs: 2000,
    now: () => fakeNow
  });
  // Direct call with stale cursor against expired snapshot rejects with import_snapshot_expired!
  const ch0 = await expCap.invoke("pull_chunk", { jobId: "j_exp_direct", sources: ["claude"], cursor: 0, maxBytes: 4096 });
  assert.equal(ch0.hasMore, true);
  fakeNow += 5000;
  await assert.rejects(
    () => expCap.invoke("pull_chunk", { jobId: "j_exp_direct", sources: ["claude"], cursor: ch0.nextCursor, maxBytes: 4096 }),
    (err) => err.code === "import_snapshot_expired" && err.status === 409
  );

  // End-to-end pullRemoteImport: expire snapshot + append message #21 to sess-a after chunk 1 -> ALL 21 messages arrive!
  let pullCount = 0;
  await pullRemoteImport({
    store,
    hostNodeId: "node_exp_14",
    sources: ["claude"],
    maxChunkBytes: 4096,
    dispatch: async (_n, _c, op, payload) => {
      if (op === "pull_chunk") {
        pullCount += 1;
        if (pullCount === 2) {
          // Expire the snapshot AND append message #21 to sess-a right before chunk 2!
          fakeNow += 5000;
          fs.appendFileSync(f1, JSON.stringify({
            type: "user", uuid: "fa-21", cwd: workDir, timestamp: "2026-12-03T19:10:59.000Z",
            message: { content: [{ type: "text", text: "Session A appended msg 21" }] }
          }) + "\n", "utf8");
        }
      }
      return expCap.invoke(op, payload);
    }
  });
  const expChatA = store.resolveProvenance("claude", "node_exp_14", "sess-a");
  const expEventsA = store.readAllEvents(expChatA);
  assert.equal(expEventsA.length, 21, `expected all 21 messages after snapshot expiry recovery, got ${expEventsA.length}`);
  assert.ok(expEventsA.some((e) => e.text === "Session A appended msg 21"));

  // 4. Paseo-only import (without timelineFetcher) resolves aliased local & remote Claude/Codex transcripts automatically
  const paseoOnlyHome = path.join(tmp, "paseo-only-r14");
  const paseoOnlyClaude = path.join(tmp, "paseo-only-claude-r14");
  fs.mkdirSync(path.join(paseoOnlyHome, "agents"), { recursive: true });
  fs.mkdirSync(path.join(paseoOnlyClaude, "projects", "p-po"), { recursive: true });
  const poSid = "claude-paseo-only-14";
  fs.writeFileSync(
    path.join(paseoOnlyHome, "agents", "ag_po_14.json"),
    JSON.stringify({
      id: "ag_po_14",
      title: "Paseo Only Agent",
      cwd: workDir,
      provider: "claude",
      status: "running",
      persistence: { provider: "claude", sessionId: poSid },
      createdAt: "2026-12-03T19:20:00.000Z",
      updatedAt: "2026-12-03T19:20:01.000Z"
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(paseoOnlyClaude, "projects", "p-po", `${poSid}.jsonl`),
    JSON.stringify({
      type: "user",
      uuid: "po-u1",
      cwd: workDir,
      timestamp: "2026-12-03T19:20:02.000Z",
      message: { content: [{ type: "text", text: "Loaded via Paseo-only fallback!" }] }
    }) + "\n",
    "utf8"
  );
  const poJob = await runImport({
    store,
    hostNodeId: "local",
    sources: ["paseo"],
    roots: { paseoHome: paseoOnlyHome, claudeHome: paseoOnlyClaude }
  });
  assert.equal(poJob.counts.eventsAppended, 1, "Paseo-only import must load aliased Claude transcript events when no timelineFetcher is supplied");
  const poChatId = store.resolveProvenance("paseo", "local", "local.ag_po_14");
  assert.equal(store.readAllEvents(poChatId)[0].text, "Loaded via Paseo-only fallback!");
  // Subsequent Claude import deduplicates cleanly with 0 duplicates!
  const poDedup = await runImport({
    store,
    hostNodeId: "local",
    sources: ["claude"],
    roots: { claudeHome: paseoOnlyClaude },
    claudeBinaryAvailable: true
  });
  assert.equal(poDedup.counts.eventsAppended, 0);
  assert.equal(store.readAllEvents(poChatId).length, 1);
});

test("PR #426 round-15 regressions: subagent artifacts retain previously imported thinking across true->false imports, and escaped-heavy event fragments obey maxBytes", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r15-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "hub") });
  await store.ready;
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Subagent artifact preserves previously imported thinking when re-imported with includeThinking: false
  const claudeHome = path.join(tmp, "claude-sub-r15");
  const workDir = path.join(tmp, "work-sub-r15");
  const projDir = path.join(claudeHome, "projects", "p-sub-15");
  fs.mkdirSync(path.join(projDir, "sess-sub-15", "subagents"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, "sess-sub-15.jsonl"),
    JSON.stringify({ type: "user", uuid: "u-main-15", cwd: workDir, timestamp: "2026-12-03T20:00:00.000Z", message: { content: [{ type: "text", text: "Parent task" }] } }) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(projDir, "sess-sub-15", "subagents", "worker-1.jsonl"),
    JSON.stringify({
      type: "assistant",
      uuid: "u-sub-15",
      cwd: workDir,
      timestamp: "2026-12-03T20:00:02.000Z",
      message: { content: [{ type: "thinking", thinking: "retained subagent reasoning r15" }, { type: "text", text: "Subagent done" }] }
    }) + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: true }, roots: { claudeHome }, claudeBinaryAvailable: true });
  await runImport({ store, hostNodeId: "local", sources: ["claude"], selection: { includeThinking: false }, roots: { claudeHome }, claudeBinaryAvailable: true });
  const subChatId = store.resolveProvenance("claude", "local", "sess-sub-15");
  const artPath = path.join(store._chatArtifactsDir(subChatId), "subagent-worker-1.json");
  const artJson = JSON.parse(fs.readFileSync(artPath, "utf8"));
  assert.ok(artJson.events.some((e) => e.text.includes("retained subagent reasoning r15")), "re-importing with includeThinking: false must preserve previously imported subagent thinking");
  assert.ok(artJson.events.some((e) => e.text.includes("Subagent done")));

  // 2. Oversized Claude message full of quotes, backslashes & newlines stays strictly within maxBytes!
  const escHome = path.join(tmp, "claude-esc-r15");
  fs.mkdirSync(path.join(escHome, "projects", "p-esc"), { recursive: true });
  const heavyText = 'line "\\\\" \\n "quote"\n'.repeat(1200);
  fs.writeFileSync(
    path.join(escHome, "projects", "p-esc", "sess-esc-15.jsonl"),
    JSON.stringify({
      type: "assistant",
      uuid: "u-esc-15",
      cwd: workDir,
      timestamp: "2026-12-03T20:05:00.000Z",
      message: { content: [{ type: "text", text: heavyText }] }
    }) + "\n",
    "utf8"
  );
  const escCap = createCodingImportCapability({ hostNodeId: "node_esc_15", roots: { claudeHome: escHome } });
  const maxBytes = 16_384;
  let cursor = 0;
  let chunks = 0;
  while (true) {
    const ch = await escCap.invoke("pull_chunk", { jobId: "j_esc_15", sources: ["claude"], cursor, maxBytes });
    const itemsBytes = Buffer.byteLength(JSON.stringify(ch.items), "utf8");
    assert.ok(itemsBytes <= maxBytes, `chunk ${chunks} items (${itemsBytes} B) exceeded maxBytes (${maxBytes} B)`);
    chunks += 1;
    if (!ch.hasMore) break;
    cursor = ch.nextCursor;
  }
  assert.ok(chunks >= 2, "expected multi-chunk transfer for heavy escaped message");
});

test("PR #426 round-16 regressions: Codex tool outputs preserved, Claude uses latest workspace cwd/branch, and store recovers missing provenance map on startup", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r16-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Codex function_call_output & custom_tool_call_output are preserved with redaction and searchable!
  const codexHome = path.join(tmp, "codex-r16");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const repoDir = path.join(tmp, "repo-r16");
  fs.mkdirSync(repoDir, { recursive: true });
  const codexSid = "019b0000-0000-7000-8000-000000000016";
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-03T21-00-00-${codexSid}.jsonl`),
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-03T21:00:00.000Z",
        payload: { id: codexSid, cwd: repoDir }
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-03T21:00:01.000Z",
        payload: { type: "function_call", call_id: "call_1", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test" }) }
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-03T21:00:02.000Z",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: "FAIL: assertion_err_r16 with Bearer sk-ant-api03-1234567890abcdefghijklmnop"
        }
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-03T21:00:03.000Z",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call_2",
          output: JSON.stringify({ diagnostic: "custom_tool_diag_r16", api_key: "super_secret_key_16" })
        }
      })
    ].join("\n") + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const codexChatId = store.resolveProvenance("codex", "local", codexSid);
  assert.ok(codexChatId);
  const codexEvents = store.readAllEvents(codexChatId);
  const toolResults = codexEvents.filter((e) => e.type === "tool_result");
  assert.equal(toolResults.length, 2, "both function_call_output and custom_tool_call_output must be preserved");
  assert.ok(toolResults.some((e) => e.text.includes("assertion_err_r16")));
  assert.ok(toolResults.some((e) => e.text.includes("custom_tool_diag_r16")));
  const serializedCodex = JSON.stringify(toolResults);
  assert.ok(!serializedCodex.includes("sk-ant-api03-1234567890"), "tool output bearer token must be redacted");
  assert.ok(!serializedCodex.includes("super_secret_key_16"), "tool output JSON secret field must be stripped");

  // 2. Claude session moving to a new cwd/branch uses the latest workspace even after original cwd is deleted!
  const oldCwd = path.join(tmp, "claude-old-cwd");
  const newCwd = path.join(tmp, "claude-new-cwd");
  fs.mkdirSync(oldCwd, { recursive: true });
  fs.mkdirSync(newCwd, { recursive: true });
  const claudeHome = path.join(tmp, "claude-r16");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-r16"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-r16", "claude-move-16.jsonl"),
    [
      JSON.stringify({
        type: "user",
        uuid: "u-m1",
        cwd: oldCwd,
        gitBranch: "old-branch",
        timestamp: "2026-12-03T21:05:00.000Z",
        message: { content: "Start in old dir" }
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "u-m2",
        cwd: newCwd,
        gitBranch: "new-branch",
        timestamp: "2026-12-03T21:06:00.000Z",
        message: { content: [{ type: "text", text: "Switched to new dir" }] }
      })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.rmSync(oldCwd, { recursive: true, force: true });
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const movedChatId = store.resolveProvenance("claude", "local", "claude-move-16");
  const movedChat = store.getChat(movedChatId);
  const movedWs = store.listWorkspaces().find((w) => w.workspaceId === movedChat.workspaceId);
  assert.equal(movedWs?.cwd, newCwd, "Claude workspace must reflect latest cwd");
  assert.equal(movedChat.branch, "new-branch", "Claude chat branch must reflect latest gitBranch");
  assert.equal(movedChat.executionState, "verified_resumable", "existing latest cwd must remain verified_resumable after old cwd removal");

  // 3. Recover missing provenance mappings from persisted chat meta.json on store startup!
  const crashDataDir = path.join(tmp, "crash-store-r16");
  const crashStore = new CodingStore({ dataDir: crashDataDir });
  await crashStore.ready;
  const proj = crashStore.upsertProject({ name: "CrashProj", rootPath: newCwd, hostNodeId: "local" });
  const ws = crashStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: newCwd });
  const origSaveProv = crashStore._saveProvenanceMap.bind(crashStore);
  crashStore._saveProvenanceMap = () => { throw new Error("ENOSPC_simulated"); };
  assert.throws(() => crashStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Persisted Meta Without ProvMap",
    executionState: "verified_resumable",
    provenance: [{ sourceKind: "claude", hostNodeId: "local", externalId: "claude-move-16", role: "primary_writer" }]
  }), /ENOSPC_simulated/);
  crashStore._saveProvenanceMap = origSaveProv;
  await crashStore.close();

  const reopened = new CodingStore({ dataDir: crashDataDir });
  await reopened.ready;
  t.after(() => reopened.close());
  const recoveredId = reopened.resolveProvenance("claude", "local", "claude-move-16");
  assert.ok(recoveredId, "startup must recover missing provenance mapping from persisted chat meta.json");
  await runImport({ store: reopened, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  assert.equal(reopened.listChats({ includeArchived: true }).length, 1, "re-import after provenance recovery must not create a duplicate chat");
});

test("PR #426 round-17 regressions: tool arguments/results are searchable, Codex preserves tool callIds, and CLI export honors .env OPENAGI_DATA_DIR", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r17-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Claude tool_use arguments & tool_result outputs are indexed & searchable across append + rebuild!
  const claudeHome = path.join(tmp, "claude-r17");
  const workDir = path.join(tmp, "work-r17");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "p-r17"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-r17", "claude-search-17.jsonl"),
    [
      JSON.stringify({
        type: "assistant",
        uuid: "u-s17-1",
        cwd: workDir,
        timestamp: "2026-12-03T22:00:00.000Z",
        message: {
          content: [{ type: "tool_use", id: "tu_s17", name: "Bash", input: { command: "pytest unique_arg_token_r17" } }]
        }
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-s17-2",
        cwd: workDir,
        timestamp: "2026-12-03T22:00:01.000Z",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu_s17", content: "DIAG_UNIQUE_RESULT_R17 failed on line 42" }]
        }
      })
    ].join("\n") + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const hitsArg = await store.search("unique_arg_token_r17");
  assert.ok(hitsArg.length >= 1, "tool argumentsPreview must be searchable");
  const hitsOut = await store.search("DIAG_UNIQUE_RESULT_R17");
  assert.ok(hitsOut.length >= 1, "tool outputPreview must be searchable");
  await store.rebuildIndexFromEvents();
  const hitsAfterRebuild = await store.search("DIAG_UNIQUE_RESULT_R17");
  assert.ok(hitsAfterRebuild.length >= 1, "tool outputPreview must remain searchable after rebuildIndexFromEvents");

  // 2. Codex preserves callId on both function_call & custom_tool_call matching out-of-order outputs!
  const codexHome = path.join(tmp, "codex-r17");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const codexSid = "019b0000-0000-7000-8000-000000000017";
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-03T22-05-00-${codexSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-03T22:05:00.000Z", payload: { id: codexSid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-03T22:05:01.000Z", payload: { type: "function_call", call_id: "call_first_17", name: "exec_command", arguments: "{\"cmd\":\"echo first\"}" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-03T22:05:02.000Z", payload: { type: "custom_tool_call", call_id: "call_second_17", name: "apply_patch", input: "*** Begin Patch" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-03T22:05:03.000Z", payload: { type: "custom_tool_call_output", call_id: "call_second_17", output: "patch applied" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-03T22:05:04.000Z", payload: { type: "function_call_output", call_id: "call_first_17", output: "first" } })
    ].join("\n") + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const codexChatId = store.resolveProvenance("codex", "local", codexSid);
  const codexEvents = store.readAllEvents(codexChatId);
  const callIds = codexEvents.filter((e) => e.type === "tool_call").map((e) => e.toolCalls?.[0]?.callId);
  assert.deepEqual(callIds, ["call_first_17", "call_second_17"], "Codex tool_call events must preserve callId");
  const resultIds = codexEvents.filter((e) => e.type === "tool_result").map((e) => e.toolCalls?.[0]?.callId);
  assert.deepEqual(resultIds, ["call_second_17", "call_first_17"], "Codex tool_result events must match callId");

  // 3. `openagi coding export` honors OPENAGI_DATA_DIR from cwd `.env` when not exported in shell env!
  const cliCwd = path.join(tmp, "cli-cwd-r17");
  const cliDataDir = path.join(tmp, "env-configured-data-r17");
  const cliExportDir = path.join(tmp, "cli-export-out-r17");
  const fakeHome = path.join(tmp, "empty-home-r17");
  fs.mkdirSync(cliCwd, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const envStore = new CodingStore({ dataDir: cliDataDir });
  await envStore.ready;
  const p = envStore.upsertProject({ name: "EnvExportProj", rootPath: workDir, hostNodeId: "local" });
  envStore.createChat({ projectId: p.projectId, hostNodeId: "local", title: "DotEnv Export Chat", executionState: "history_only" });
  await envStore.close();

  fs.writeFileSync(path.join(cliCwd, ".env"), `OPENAGI_DATA_DIR=${cliDataDir}\n`, "utf8");
  const cleanEnv = { ...process.env, HOME: fakeHome };
  delete cleanEnv.OPENAGI_DATA_DIR;
  const binPath = path.resolve(process.cwd(), "bin/openagi.js");
  const stdout = execFileSync(process.execPath, [binPath, "coding", "export", cliExportDir], {
    cwd: cliCwd,
    env: cleanEnv,
    encoding: "utf8"
  });
  assert.match(stdout, /Exported 1 coding chat\(s\)/, `CLI export must read .env OPENAGI_DATA_DIR, got: ${stdout}`);
});

test("PR #426 round-18 regressions: Codex turn_context updates latest cwd and Claude/Codex branch secrets are redacted before transfer & persistence", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r18-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Codex rollout-only session updates cwd from latest turn_context even when original session_meta cwd is deleted!
  const oldCwd = path.join(tmp, "codex-old-18");
  const newCwd = path.join(tmp, "codex-new-18");
  fs.mkdirSync(oldCwd, { recursive: true });
  fs.mkdirSync(newCwd, { recursive: true });
  const codexHome = path.join(tmp, "codex-r18");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const codexSid = "019b0000-0000-7000-8000-000000000018";
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-03T22-35-00-${codexSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-03T22:35:00.000Z", payload: { id: codexSid, cwd: oldCwd, originator: "codex_cli_rs", source: "cli" } }),
      JSON.stringify({ type: "turn_context", timestamp: "2026-12-03T22:36:00.000Z", payload: { cwd: newCwd } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-03T22:36:01.000Z", payload: { type: "user_message", message: "Resumed in new cwd" } })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.rmSync(oldCwd, { recursive: true, force: true });
  await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  const codexChatId = store.resolveProvenance("codex", "local", codexSid);
  const codexChat = store.getChat(codexChatId);
  const codexWs = store.listWorkspaces().find((w) => w.workspaceId === codexChat.workspaceId);
  assert.equal(codexWs?.cwd, newCwd, "Codex workspace must reflect latest turn_context cwd");
  assert.equal(codexChat.executionState, "verified_resumable", "Codex chat with existing latest turn_context cwd must stay verified_resumable");

  // 2. Claude gitBranch containing a GitHub token is redacted in both remote pull_chunk and local chat meta.json!
  const claudeHome = path.join(tmp, "claude-r18");
  fs.mkdirSync(path.join(claudeHome, "projects", "p-r18"), { recursive: true });
  const secretBranch = "feat/ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-r18", "claude-branch-18.jsonl"),
    JSON.stringify({
      type: "user",
      uuid: "u-br-18",
      cwd: newCwd,
      gitBranch: secretBranch,
      timestamp: "2026-12-03T22:37:00.000Z",
      message: { content: "Check branch redaction" }
    }) + "\n",
    "utf8"
  );
  const remoteCap = createCodingImportCapability({ hostNodeId: "node_br_18", roots: { claudeHome } });
  const chunk = await remoteCap.invoke("pull_chunk", { jobId: "j_br_18", sources: ["claude"], cursor: 0 });
  const serializedChunk = JSON.stringify(chunk);
  assert.ok(!serializedChunk.includes("ghp_1234567890"), "remote pull_chunk must redact secret in gitBranch");

  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const claudeChatId = store.resolveProvenance("claude", "local", "claude-branch-18");
  const rawMeta = fs.readFileSync(store._chatMetaPath(claudeChatId), "utf8");
  assert.ok(!rawMeta.includes("ghp_1234567890"), "persisted chat meta.json must redact secret in branch");
  assert.match(rawMeta, /\[REDACTED:/);
});

test("PR #426 round-19 regressions: JSON-encoded Claude tool_result strings and text blocks strip structured secret fields", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r19-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const claudeHome = path.join(tmp, "claude-r19");
  const workDir = path.join(tmp, "work-r19");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "p-r19"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "p-r19", "claude-json-res-19.jsonl"),
    [
      JSON.stringify({
        type: "user",
        uuid: "u-jr-1",
        cwd: workDir,
        timestamp: "2026-12-03T23:00:00.000Z",
        message: {
          content: [{
            type: "tool_result",
            tool_use_id: "tu_1",
            content: JSON.stringify({ password: "opaque-review-password-92345", result: "ok-direct-json" })
          }]
        }
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-jr-2",
        cwd: workDir,
        timestamp: "2026-12-03T23:00:01.000Z",
        message: {
          content: [{
            type: "tool_result",
            tool_use_id: "tu_2",
            content: [{ type: "text", text: JSON.stringify({ refresh_token: "opaque-refresh-block-92345", status: "ok-block-json" }) }]
          }]
        }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const chatId = store.resolveProvenance("claude", "local", "claude-json-res-19");
  const events = store.readAllEvents(chatId);
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes("opaque-review-password-92345"), "JSON-encoded string tool_result password must be stripped");
  assert.ok(!serialized.includes("opaque-refresh-block-92345"), "JSON-encoded text-block tool_result refresh_token must be stripped");
  assert.match(serialized, /ok-direct-json/);
  assert.match(serialized, /ok-block-json/);
});

test("PR #426 round-20 regressions: distinct standalone sessions preserve shared workspace project ownership, and export preserves complete redacted chat metadata", async (t) => {
  const { exportCodingBundle } = await import("../src/coding/export.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r20-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Paseo chat owns a worktree under repo root; importing a DIFFERENT standalone Claude session in the same worktree preserves Paseo workspace ownership!
  const repoRoot = path.join(tmp, "repo-root-20");
  const wtDir = path.join(tmp, "worktrees", "wt-shared-20");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  const paseoHome = path.join(tmp, "paseo-r20");
  fs.mkdirSync(path.join(paseoHome, "agents", "ag_paseo_20"), { recursive: true });
  fs.writeFileSync(
    path.join(paseoHome, "agents", "ag_paseo_20", "state.json"),
    JSON.stringify({
      id: "ag_paseo_20",
      title: "Paseo Worktree Chat",
      provider: "claude",
      cwd: wtDir,
      worktreeRoot: repoRoot,
      projectSlug: "org/repo-root-20",
      status: "running",
      createdAt: "2026-12-03T23:10:00.000Z",
      updatedAt: "2026-12-03T23:10:05.000Z"
    }),
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome } });
  const paseoChatId = store.resolveProvenance("paseo", "local", "local.ag_paseo_20");
  const paseoChat = store.getChat(paseoChatId);
  assert.equal(store.listWorkspaces({ projectId: paseoChat.projectId }).length, 1);

  const claudeHome = path.join(tmp, "claude-r20");
  fs.mkdirSync(path.join(claudeHome, "projects", "wt-shared-20"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "projects", "wt-shared-20", "unrelated-claude-20.jsonl"),
    JSON.stringify({
      type: "user",
      uuid: "u-unrel-20",
      cwd: wtDir,
      timestamp: "2026-12-03T23:11:00.000Z",
      message: { content: "Unrelated standalone Claude session in same worktree" }
    }) + "\n",
    "utf8"
  );
  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome }, claudeBinaryAvailable: true });
  const claudeChatId = store.resolveProvenance("claude", "local", "unrelated-claude-20");
  const claudeChat = store.getChat(claudeChatId);
  assert.equal(store.listWorkspaces({ projectId: paseoChat.projectId }).length, 1, "shared workspace must stay owned by original Paseo project");
  assert.equal(claudeChat.projectId, paseoChat.projectId, "distinct session in existing worktree must inherit workspace's authoritative project");
  assert.equal(claudeChat.workspaceId, paseoChat.workspaceId);

  // 2. Lossless export preserves complete redacted chat metadata (executionBinding, historyOnlyReason, provider, model, timestamps, metadata)!
  const richChat = store.createChat({
    projectId: paseoChat.projectId,
    workspaceId: paseoChat.workspaceId,
    hostNodeId: "local",
    title: "Rich Metadata Export",
    executionState: "history_only",
    historyOnlyReason: "archived",
    executionBinding: { mode: "history_only", runner: "codex", hostNodeId: "local", externalRef: "ext_20" },
    provider: "codex",
    model: "gpt-5.4-codex",
    branch: "feat/export-meta-20",
    metadata: { failoverSuccessorRef: "local.succ_20", customFlag: "keep-me-20", apiKey: "strip_export_secret_20" }
  });
  const outDir = path.join(tmp, "export-out-20");
  const exp = exportCodingBundle({ store, outDir, includeArchived: true, redact: true });
  const exportedChat = exp.manifest.chats.find((c) => c.chatId === richChat.chatId);
  assert.ok(exportedChat);
  assert.equal(exportedChat.model, "gpt-5.4-codex");
  assert.equal(exportedChat.provider, "codex");
  assert.equal(exportedChat.historyOnlyReason, "archived");
  assert.equal(exportedChat.executionBinding?.externalRef, "ext_20");
  assert.equal(exportedChat.metadata?.failoverSuccessorRef, "local.succ_20");
  assert.equal(exportedChat.metadata?.customFlag, "keep-me-20");
  assert.ok(!JSON.stringify(exportedChat).includes("strip_export_secret_20"), "secret field must be stripped from exported metadata");
  assert.ok(exportedChat.files?.meta, "manifest must reference per-chat meta.json");
  const metaFile = JSON.parse(fs.readFileSync(path.join(outDir, exportedChat.files.meta), "utf8"));
  assert.equal(metaFile.model, "gpt-5.4-codex");
  assert.equal(metaFile.metadata?.customFlag, "keep-me-20");

  // 3. Hosted HTTP POST /coding/api/import/run works end-to-end through the lazy hosted store proxy!
  const { createHostedInterface } = await import("../src/hosted-interface.js");
  const hostedDataDir = path.join(tmp, "hosted-imp-20");
  fs.mkdirSync(hostedDataDir, { recursive: true });
  const hostedRuntime = { tools: { register() {}, unregister() {} } };
  const app = createHostedInterface(hostedRuntime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: hostedDataDir,
    authToken: "tok-s1-20",
    nodeControlEnabled: false,
    codingImporterOptions: { roots: { paseoHome, claudeHome }, claudeBinaryAvailable: true }
  });
  const srv = await app.listen();
  t.after(() => app.close());
  const baseUrl = srv.url ?? `http://127.0.0.1:${srv.port}`;
  const imp1 = await fetch(`${baseUrl}/coding/api/import/run`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok-s1-20" },
    body: JSON.stringify({ sources: ["paseo", "claude"] })
  });
  assert.equal(imp1.status, 200, `hosted import/run must return 200, got ${imp1.status}`);
  const impBody = await imp1.json();
  assert.equal(impBody.job?.status, "completed");
  assert.equal(impBody.job?.counts?.newChats, 2);
});

test("PR #426 round-21 regressions: one-to-one cross-source fingerprint matching and stable Paseo timeline sequence IDs", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r21-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Cross-source fingerprint matching must be one-to-one (and survive restart):
  //    Paseo has 1 "continue" message; aliased Claude has 2 distinct "continue" messages
  //    in the same 5-second bucket -> 1 suppressed, 2nd appended (2 total); replay adds 0.
  const proj = store.upsertProject({ name: "OneToOne21", rootPath: path.join(tmp, "repo"), hostNodeId: "local" });
  const chat = store.createChat({ projectId: proj.projectId, hostNodeId: "local", title: "One-to-one dedup", executionState: "history_only" });
  const ts1 = "2026-12-04T00:10:01.000Z";
  const ts2 = "2026-12-04T00:10:02.000Z";
  const ts3 = "2026-12-04T00:10:03.000Z";

  const p1 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "continue",
    sourceEventKey: "paseo:local.a21:seq:1",
    provenanceId: "paseo|local|local.a21",
    ts: ts1
  });
  assert.equal(p1.appended, true);

  const c1 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "continue",
    sourceEventKey: "claude:sid21:uuid-1",
    provenanceId: "claude|local|sid21",
    ts: ts1
  });
  assert.equal(c1.appended, false, "first aliased Claude 'continue' should match the 1 Paseo event");

  const c2 = await store.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "continue",
    sourceEventKey: "claude:sid21:uuid-2",
    provenanceId: "claude|local|sid21",
    ts: ts2
  });
  assert.equal(c2.appended, true, "second distinct Claude 'continue' must NOT be consumed by the same Paseo event");
  assert.equal(store.readAllEvents(chat.chatId).length, 2);

  // Reopen store from disk: replaying c1 & c2 must add 0, while a genuinely new c3 must append!
  const reopened = new CodingStore({ dataDir });
  await reopened.ready;
  t.after(() => reopened.close());
  const c1Replay = await reopened.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "continue",
    sourceEventKey: "claude:sid21:uuid-1",
    provenanceId: "claude|local|sid21",
    ts: ts1
  });
  const c2Replay = await reopened.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "continue",
    sourceEventKey: "claude:sid21:uuid-2",
    provenanceId: "claude|local|sid21",
    ts: ts2
  });
  assert.equal(c1Replay.appended, false, "replayed already-matched c1 must remain suppressed after reload");
  assert.equal(c2Replay.appended, false, "replayed appended c2 must remain deduped by exact key after reload");
  const c3 = await reopened.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "continue",
    sourceEventKey: "claude:sid21:uuid-3",
    provenanceId: "claude|local|sid21",
    ts: ts3
  });
  assert.equal(c3.appended, true, "brand-new 3rd Claude 'continue' after reload must append");
  assert.equal(reopened.readAllEvents(chat.chatId).length, 3);

  // 2. Moving tail windows in Paseo RPC timeline hydration must derive stable keys from seqStart/seqEnd
  //    (or content hash when no ID/seq exists), never array position!
  const paseoHome = path.join(tmp, "paseo-r21");
  const agentsDir = path.join(paseoHome, "agents", "local");
  fs.mkdirSync(agentsDir, { recursive: true });
  const workDir = path.join(tmp, "paseo-work-r21");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "agt_tail_21.json"),
    JSON.stringify({
      id: "agt_tail_21",
      provider: "codex",
      cwd: workDir,
      title: "Moving Tail Window",
      status: "running",
      updatedAt: "2026-12-04T00:12:00.000Z"
    }),
    "utf8"
  );

  let fetchCount = 0;
  const timelineFetcher = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return [
        { seqStart: 101, seqEnd: 101, timestamp: "2026-12-04T00:11:00.000Z", item: { type: "assistant_message", text: "First window reply at seq 101" } },
        { timestamp: "2026-12-04T00:11:05.000Z", item: { type: "error", message: "Transient warning A" } }
      ];
    }
    return [
      { seqStart: 201, seqEnd: 202, timestamp: "2026-12-04T00:12:00.000Z", item: { type: "assistant_message", text: "Second window reply at seq 201" } },
      { timestamp: "2026-12-04T00:12:05.000Z", item: { type: "error", message: "Transient warning B" } }
    ];
  };

  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome }, timelineFetcher });
  await runImport({ store, hostNodeId: "local", sources: ["paseo"], roots: { paseoHome }, timelineFetcher });
  const paseoChatId = store.resolveProvenance("paseo", "local", "local.agt_tail_21");
  assert.ok(paseoChatId);
  const paseoEvents = store.readAllEvents(paseoChatId);
  assert.equal(paseoEvents.length, 4, `moving tail window must append all 4 distinct entries, got ${paseoEvents.length}`);
  assert.ok(paseoEvents.some((e) => e.sourceEventKey === "paseo:local.agt_tail_21:seq:101"));
  assert.ok(paseoEvents.some((e) => e.sourceEventKey === "paseo:local.agt_tail_21:seq:201-202"));
  assert.ok(paseoEvents.some((e) => e.text === "First window reply at seq 101"));
  assert.ok(paseoEvents.some((e) => e.text === "Second window reply at seq 201"));
  assert.ok(paseoEvents.some((e) => e.text === "Transient warning A"));
  assert.ok(paseoEvents.some((e) => e.text === "Transient warning B"));
});

test("PR #426 round-22 regression: Codex mirrored pairs + incremental event-only message keep consistent 1-to-1 store counts", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r22-"));
  const dataDir = path.join(tmp, "data");
  const store = new CodingStore({ dataDir });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const workDir = path.join(tmp, "repo-r22");
  fs.mkdirSync(workDir, { recursive: true });
  const codexHome = path.join(tmp, "codex-r22");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "04");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const sid = "019b0000-0000-7000-8000-000000000022";
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-04T00-50-00-${sid}.jsonl`);

  // Two identical response_item/event_msg pairs within one 5-second bucket
  fs.writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-04T00:50:00.000Z", payload: { id: sid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-04T00:50:01.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-04T00:50:01.100Z", payload: { type: "agent_message", message: "ok" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-04T00:50:02.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-04T00:50:02.100Z", payload: { type: "agent_message", message: "ok" } })
    ].join("\n") + "\n",
    "utf8"
  );

  const imp1 = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp1.counts.eventsAppended, 2, "two mirrored pairs must retain 2 messages");

  // Incremental import appends a 3rd identical event-only message in the same 5-second bucket
  fs.appendFileSync(
    rolloutPath,
    `${JSON.stringify({ type: "event_msg", timestamp: "2026-12-04T00:50:03.000Z", payload: { type: "agent_message", message: "ok" } })}\n`,
    "utf8"
  );
  const imp2 = await runImport({ store, hostNodeId: "local", sources: ["codex"], roots: { codexHome }, codexBinaryAvailable: true });
  assert.equal(imp2.counts.eventsAppended, 1, "3rd event-only message must append instead of being consumed by an already-paired mirror");
  const chatId = store.resolveProvenance("codex", "local", sid);
  assert.equal(store.readAllEvents(chatId).length, 3);
});

test("PR #426 round-23 regression: migrated Paseo agent hydrates active provider transcript before historical migration alias", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-s1-r23-"));
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  await store.ready;
  t.after(async () => {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const workDir = path.join(tmp, "repo-r23");
  fs.mkdirSync(workDir, { recursive: true });
  const codexHome = path.join(tmp, "codex-r23");
  const claudeHome = path.join(tmp, "claude-r23");
  const paseoHome = path.join(tmp, "paseo-r23");

  // Historical Codex rollout from before migration
  const oldCodexSid = "019b0000-0000-7000-8000-000000000023";
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "03");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-03T10-00-00-${oldCodexSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-03T10:00:00.000Z", payload: { id: oldCodexSid, cwd: workDir } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-03T10:00:01.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Old Codex prompt" }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  // Active Claude session after migration
  const activeClaudeSid = "claude-active-r23";
  const claudeProjDir = path.join(claudeHome, "projects", "-tmp-repo-r23");
  fs.mkdirSync(claudeProjDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeProjDir, `${activeClaudeSid}.jsonl`),
    [
      JSON.stringify({ type: "user", uuid: "u-r23-1", cwd: workDir, timestamp: "2026-12-04T01:00:00.000Z", message: { content: "Current Claude question" } }),
      JSON.stringify({ type: "assistant", uuid: "a-r23-1", cwd: workDir, timestamp: "2026-12-04T01:00:02.000Z", message: { content: [{ type: "text", text: "Current Claude answer" }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  // Migrated Paseo agent record referencing both old Codex migration.source and active Claude persistence.sessionId
  const agentsDir = path.join(paseoHome, "agents", "local");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "agt_mig_23.json"),
    JSON.stringify({
      id: "agt_mig_23",
      provider: "claude",
      cwd: workDir,
      title: "Migrated Claude Agent",
      status: "idle",
      labels: { "migration.source": "codex", "migration.sourceId": oldCodexSid },
      persistence: { provider: "claude", sessionId: activeClaudeSid },
      updatedAt: "2026-12-04T01:00:05.000Z"
    }),
    "utf8"
  );

  const imp = await runImport({
    store,
    hostNodeId: "local",
    sources: ["paseo"],
    roots: { paseoHome, codexHome, claudeHome },
    claudeBinaryAvailable: true
  });
  assert.equal(imp.status, "completed");
  const chatId = store.resolveProvenance("paseo", "local", "local.agt_mig_23");
  assert.ok(chatId);
  const texts = store.readAllEvents(chatId).map((e) => e.text);
  assert.ok(texts.includes("Current Claude answer"), `migrated Paseo import must hydrate active Claude transcript, got: ${JSON.stringify(texts)}`);
  // Historical alias must still remain registered on the canonical chat!
  assert.equal(store.resolveProvenance("codex", "local", oldCodexSid), chatId);
});
