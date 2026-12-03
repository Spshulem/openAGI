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
import { previewImport, runImport } from "../src/coding/importers/index.js";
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
  const remoteCap = createCodingImportCapability({
    hostNodeId: "node_mac_remote",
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
