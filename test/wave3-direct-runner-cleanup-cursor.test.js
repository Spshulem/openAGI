import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  DirectRunnerManager,
  parseDirectRunnerAllowlist
} from "../src/coding/direct-runner/index.js";
import {
  batchNativeTakeover,
  batchPaseoTakeover
} from "../src/coding/takeover.js";
import {
  IMPORTERS,
  SUPPORTED_SOURCES,
  importCursorSessions,
  previewImport,
  runImport,
  verifyChatResumable
} from "../src/coding/importers/index.js";
import { CodingStore } from "../src/coding/store.js";
import { FleetStore } from "../src/fleet/store.js";
import {
  archiveSessions,
  listCleanupCandidates,
  requestSessionCloseout,
  summarizeCleanupForStatus
} from "../src/fleet/cleanup.js";

function tmpDir(prefix = "openagi-wave3b-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function createVscdb(filePath, itemEntries = {}, diskKvEntries = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT);");
    db.exec("CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
    const insItem = db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(itemEntries)) {
      insItem.run(k, typeof v === "string" ? v : JSON.stringify(v));
    }
    const insKv = db.prepare("INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(diskKvEntries)) {
      insKv.run(k, typeof v === "string" ? v : JSON.stringify(v));
    }
  } finally {
    db.close();
  }
}

test("DirectRunnerManager allows local host by default on fresh install while keeping remote nodes and explicit env overrides fail-closed", (t) => {
  const dir = tmpDir("openagi-wave3b-direct-");
  const prevEnv = process.env.OPENAGI_DIRECT_RUNNER_NODES;
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, "OPENAGI_DIRECT_RUNNER_NODES");
  t.after(() => {
    if (hadEnv) process.env.OPENAGI_DIRECT_RUNNER_NODES = prevEnv;
    else delete process.env.OPENAGI_DIRECT_RUNNER_NODES;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const store = new CodingStore({ dataDir: dir });
  t.after(() => store.close());

  // 1. Fresh install: OPENAGI_DIRECT_RUNNER_NODES unset
  delete process.env.OPENAGI_DIRECT_RUNNER_NODES;
  const freshMgr = new DirectRunnerManager({
    store,
    dataDir: dir,
    localHostNodeId: () => "node_fresh_mac_01"
  });
  assert.equal(freshMgr.isNodeAllowed("local"), true, "fresh install must allow 'local'");
  assert.equal(freshMgr.isNodeAllowed("node_fresh_mac_01"), true, "fresh install must allow resolved localHostNodeId");
  assert.doesNotThrow(() => freshMgr.assertNodeAllowed("local"));
  assert.doesNotThrow(() => freshMgr.assertNodeAllowed("node_fresh_mac_01"));
  assert.equal(freshMgr.isNodeAllowed("remote_node_99"), false, "remote nodes must remain fail-closed");
  assert.throws(
    () => freshMgr.assertNodeAllowed("remote_node_99"),
    (err) => err?.code === "direct_runner_not_allowed" && err?.status === 403
  );

  // 2. Explicit deny via OPENAGI_DIRECT_RUNNER_NODES=none overrides fresh default AND persisted allowlist
  freshMgr.enableNode("local");
  process.env.OPENAGI_DIRECT_RUNNER_NODES = "none";
  assert.deepEqual([...parseDirectRunnerAllowlist("none")], []);
  assert.equal(freshMgr.isNodeAllowed("local"), false, "OPENAGI_DIRECT_RUNNER_NODES=none must deny local");
  assert.equal(freshMgr.isNodeAllowed("node_fresh_mac_01"), false);
  assert.throws(
    () => freshMgr.assertNodeAllowed("local"),
    (err) => err?.code === "direct_runner_not_allowed" && err?.status === 403
  );

  // 3. Explicit host list via OPENAGI_DIRECT_RUNNER_NODES only allows listed hosts (plus persisted when non-deny)
  const dir2 = tmpDir("openagi-wave3b-direct-explicit-");
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const store2 = new CodingStore({ dataDir: dir2 });
  t.after(() => store2.close());
  process.env.OPENAGI_DIRECT_RUNNER_NODES = "node_remote_allow";
  const explicitMgr = new DirectRunnerManager({
    store: store2,
    dataDir: dir2,
    localHostNodeId: () => "node_fresh_mac_02"
  });
  assert.equal(explicitMgr.isNodeAllowed("node_remote_allow"), true);
  assert.equal(explicitMgr.isNodeAllowed("local"), false, "explicit host list must not implicitly allow local");
  assert.equal(explicitMgr.isNodeAllowed("node_fresh_mac_02"), false);

  // 4. Custom getAllowedNodes callback stays strictly fail-closed
  delete process.env.OPENAGI_DIRECT_RUNNER_NODES;
  const customMgr = new DirectRunnerManager({
    store: store2,
    dataDir: dir2,
    getAllowedNodes: () => new Set(["only_this_node"])
  });
  assert.equal(customMgr.isNodeAllowed("only_this_node"), true);
  assert.equal(customMgr.isNodeAllowed("local"), false);
});

test("batchPaseoTakeover keeps Paseo-only default while includeStandalone / batchNativeTakeover promotes all verified_resumable Claude, Codex & Antigravity sessions", (t) => {
  const dir = tmpDir("openagi-wave3b-takeover-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());
  const directRunner = new DirectRunnerManager({ store, dataDir, localHostNodeId: () => "local" });

  const proj = store.upsertProject({ name: "demo", repoSlug: "acme/demo", rootPath: repoDir, hostNodeId: "local" });
  const ws = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir, branch: "main" });

  // 1. Paseo-originated linked_live Claude chat
  const paseoChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Paseo Claude",
    provider: "claude",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", provider: "claude", externalRef: "local.ag_1", nativeSessionId: "claude-paseo-1", cwd: repoDir },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "local.ag_1", role: "primary_writer" }]
  });

  // 2. Standalone verified_resumable Claude, Codex, Antigravity chats
  const standaloneClaude = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Standalone Claude",
    provider: "claude",
    executionState: "verified_resumable",
    executionBinding: { mode: "verified_resumable", runner: "claude", hostNodeId: "local", provider: "claude", externalRef: "claude-solo-1", cwd: repoDir },
    provenance: [{ sourceKind: "claude", hostNodeId: "local", externalId: "claude-solo-1", role: "primary_writer" }]
  });
  const standaloneCodex = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Standalone Codex",
    provider: "codex",
    executionState: "verified_resumable",
    executionBinding: { mode: "verified_resumable", runner: "codex", hostNodeId: "local", provider: "codex", externalRef: "codex-solo-1", cwd: repoDir },
    provenance: [{ sourceKind: "codex", hostNodeId: "local", externalId: "codex-solo-1", role: "primary_writer" }]
  });
  const standaloneAgy = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Standalone Antigravity",
    provider: "antigravity",
    executionState: "verified_resumable",
    executionBinding: { mode: "verified_resumable", runner: "antigravity", hostNodeId: "local", provider: "antigravity", externalRef: "agy-solo-1", cwd: repoDir },
    provenance: [{ sourceKind: "antigravity", hostNodeId: "local", externalId: "agy-solo-1", role: "primary_writer" }]
  });

  // 3. Standalone history_only Cursor chat (must NOT be promoted or counted as skipped)
  const cursorChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Cursor History",
    provider: "cursor",
    executionState: "history_only",
    historyOnlyReason: "cursor_hosted",
    executionBinding: { mode: "history_only", runner: "cursor", hostNodeId: "local", externalRef: "composer:c1" },
    provenance: [{ sourceKind: "cursor", hostNodeId: "local", externalId: "composer:c1", role: "primary_writer" }]
  });

  // 4. Standalone live Claude peer (must NOT be hijacked out from under active CLI process)
  const livePeerClaude = store.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Live Peer Claude",
    provider: "claude",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "claude", hostNodeId: "local", provider: "claude", externalRef: "claude-live-peer", cwd: repoDir },
    provenance: [{ sourceKind: "claude", hostNodeId: "local", externalId: "claude-live-peer", role: "primary_writer" }]
  });

  // Default batchPaseoTakeover promotes ONLY Paseo chats
  const paseoOnlyRes = batchPaseoTakeover({ store, directRunner, includeSchedules: false });
  assert.equal(paseoOnlyRes.ok, true);
  assert.equal(paseoOnlyRes.promoted, 1);
  assert.deepEqual(paseoOnlyRes.promotedChatIds, [paseoChat.chatId]);
  assert.equal(store.getChat(standaloneClaude.chatId).executionState, "verified_resumable");
  assert.equal(store.getChat(standaloneCodex.chatId).executionState, "verified_resumable");
  assert.equal(store.getChat(standaloneAgy.chatId).executionState, "verified_resumable");

  // batchNativeTakeover promotes all 3 standalone verified_resumable chats
  const nativeRes = batchNativeTakeover({ store, directRunner, includeSchedules: false });
  assert.equal(nativeRes.ok, true);
  assert.equal(nativeRes.promoted, 3);
  assert.equal(nativeRes.promotedStandalone, 3);
  assert.equal(nativeRes.alreadyDirect, 1);
  assert.equal(nativeRes.skipped, 0);

  const cAfter = store.getChat(standaloneClaude.chatId);
  const xAfter = store.getChat(standaloneCodex.chatId);
  const aAfter = store.getChat(standaloneAgy.chatId);
  assert.equal(cAfter.executionState, "direct_owned");
  assert.equal(cAfter.executionBinding.resumeCommand, "claude --resume claude-solo-1");
  assert.equal(xAfter.executionState, "direct_owned");
  assert.equal(xAfter.executionBinding.resumeCommand, "codex resume codex-solo-1");
  assert.equal(aAfter.executionState, "direct_owned");
  assert.equal(aAfter.executionBinding.resumeCommand, "agy --conversation agy-solo-1");

  // Cursor & live peer remain untouched
  assert.equal(store.getChat(cursorChat.chatId).executionState, "history_only");
  assert.equal(store.getChat(livePeerClaude.chatId).executionState, "linked_live");
});

test("fleet/cleanup.js inspects, verifies close-out, archives, and unarchives native coding:* sessions with codingStore", async (t) => {
  const dir = tmpDir("openagi-wave3b-cleanup-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fleetDir = path.join(dir, "fleet");
  const codingDir = path.join(dir, "coding");
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");

  const fleetStore = new FleetStore({ dir: fleetDir });
  const codingStore = new CodingStore({ dataDir: codingDir });
  t.after(() => codingStore.close());

  const proj = codingStore.upsertProject({ name: "openAGI", repoSlug: "Spshulem/openAGI", rootPath: dir, hostNodeId: "local" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: dir, branch: "feat/cleanup" });

  // Idle native coding chat with merged PR
  const idleChat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Native Cleanup Candidate",
    provider: "claude",
    status: "idle",
    prRefs: ["Spshulem/openAGI#701"],
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", provider: "claude", hostNodeId: "local", cwd: dir },
    createdAt: new Date(nowMs - 120 * 60_000).toISOString(),
    updatedAt: new Date(nowMs - 90 * 60_000).toISOString()
  });
  await codingStore.appendEvent(idleChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Merged PR Spshulem/openAGI#701 and verified tests.",
    ts: new Date(nowMs - 90 * 60_000).toISOString()
  });

  // Running native coding chat (must be excluded/blocked)
  const runningChat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Native Running Chat",
    provider: "codex",
    status: "running",
    executionState: "direct_owned",
    executionBinding: { mode: "direct_owned", runner: "direct", provider: "codex", hostNodeId: "local", cwd: dir },
    createdAt: new Date(nowMs - 30 * 60_000).toISOString(),
    updatedAt: new Date(nowMs - 1 * 60_000).toISOString()
  });

  const idleKey = `coding:${idleChat.chatId}`;
  const runningKey = `coding:${runningChat.chatId}`;

  fleetStore.recordSnapshot({
    at: new Date(nowMs).toISOString(),
    threads: [],
    prs: [
      { ref: "Spshulem/openAGI#701", state: "MERGED", mergedAt: new Date(nowMs - 95 * 60_000).toISOString(), title: "Wave 3B" }
    ]
  });

  let activeWorkSaves = 0;
  const activeWorkItem = { id: "aw_1", title: "Track Wave 3B", state: "done", owner: { threadKey: idleKey }, archivedAt: null };
  const sentMessages = [];
  const supervisor = {
    store: fleetStore,
    config: { enabled: true, selfSessionIds: [] },
    knownThreads: new Map(),
    lastThreads: new Map(),
    activeWork: { state: { items: [activeWorkItem] }, _save: () => { activeWorkSaves += 1; } },
    now: () => nowMs,
    emitFleet() {},
    async sendOwnerMessage(key, message, opts) {
      sentMessages.push({ key, message, opts });
      return { ok: true, delivery: { status: "sent", route: "coding-send", detail: "queued on coding chat" } };
    }
  };

  // 1. Candidate listing & status summary discover the idle coding:* chat and ignore the running one
  const listed = await listCleanupCandidates(supervisor, { codingStore });
  assert.equal(listed.candidates.length, 1);
  assert.equal(listed.candidates[0].key, idleKey);
  assert.equal(listed.candidates[0].allPrsClosedOrMerged, true);

  const summary = summarizeCleanupForStatus(supervisor, { codingStore });
  assert.equal(summary.candidates, 1);

  // 2. Without codingStore, coding:* is cleanly unsupported; non-coding/non-paseo is always unsupported
  const unsupportedNoStore = await requestSessionCloseout(supervisor, { keys: [idleKey, "codex:raw_1"] });
  assert.equal(unsupportedNoStore.ok, false);
  assert.equal(unsupportedNoStore.results[0].status, "unsupported");
  assert.equal(unsupportedNoStore.results[1].status, "unsupported");

  // 3. Request close-out on idle coding:* succeeds and running coding:* is skipped
  const reqRes = await requestSessionCloseout(supervisor, { keys: [idleKey, runningKey], codingStore });
  assert.equal(reqRes.ok, true);
  assert.equal(reqRes.requestedCount, 1);
  assert.equal(reqRes.results[0].status, "closeout_requested");
  assert.equal(reqRes.results[1].status, "skipped_running");
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].key, idleKey);

  // 4. Archiving before reply is blocked fail-closed
  const blockedRes = await archiveSessions(supervisor, { keys: [idleKey], confirmed: true, codingStore });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.results[0].status, "blocked_awaiting_closeout_reply");

  // 5. Agent replies READY_TO_ARCHIVE in CodingStore -> hydrated & ready
  await codingStore.appendEvent(idleChat.chatId, {
    type: "message",
    role: "assistant",
    text: "All items verified and PR #701 merged.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE",
    ts: new Date(nowMs + 30_000).toISOString()
  });
  const afterReply = await listCleanupCandidates(supervisor, { codingStore });
  assert.equal(afterReply.candidates[0].closeout.status, "ready_to_archive");

  // 6. Archive native coding:* session with confirmation -> CodingStore & ActiveWork updated
  const archRes = await archiveSessions(supervisor, { keys: [idleKey], confirmed: true, codingStore });
  assert.equal(archRes.ok, true);
  assert.equal(archRes.results[0].status, "archived_session");
  assert.ok(codingStore.getChat(idleChat.chatId).archivedAt, "CodingStore chat must have archivedAt set");
  assert.equal(codingStore.getChat(idleChat.chatId).status, "archived");
  assert.ok(activeWorkItem.archivedAt, "Owned Active Work item must be archived");
  assert.ok(activeWorkSaves >= 1);

  // 7. Unarchive restores chat in CodingStore & clears ActiveWork archivedAt
  const unarchRes = await archiveSessions(supervisor, { keys: [idleKey], action: "unarchive", confirmed: true, codingStore });
  assert.equal(unarchRes.ok, true);
  assert.equal(unarchRes.results[0].status, "unarchived_session");
  assert.equal(codingStore.getChat(idleChat.chatId).archivedAt, null);
  assert.equal(codingStore.getChat(idleChat.chatId).status, "idle");
  assert.equal(activeWorkItem.archivedAt, null);
});

test("Cursor importer reads workspaceStorage state.vscdb + globalStorage cursorDiskKV + CLI chats, skips corrupt DBs & secrets, and integrates with SUPPORTED_SOURCES & runImport", async (t) => {
  const dir = tmpDir("openagi-wave3b-cursor-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dataDir = path.join(dir, "hub-data");
  const repoDir = path.join(dir, "my-cursor-app");
  const cursorAppSupportDir = path.join(dir, "AppSupport", "Cursor");
  const cursorDir = path.join(dir, ".cursor");
  fs.mkdirSync(repoDir, { recursive: true });

  // Workspace 1: Composer + AI Chat tab + split-bubble globalStorage composer + secret .env file
  const ws1 = path.join(cursorAppSupportDir, "User", "workspaceStorage", "ws_hash_valid");
  writeJson(path.join(ws1, "workspace.json"), { folder: `file://${repoDir}` });
  fs.writeFileSync(path.join(ws1, ".env"), "OPENAI_API_KEY=sk-proj-NEVER_OPEN_THIS_SECRET_1234567890\n", "utf8");
  createVscdb(path.join(ws1, "state.vscdb"), {
    "composer.composerData": {
      allComposers: [
        {
          composerId: "comp_1",
          name: "Fix checkout race condition",
          createdAt: 1733800000000,
          lastUpdatedAt: 1733800600000,
          apiKey: "should-be-stripped",
          conversation: [
            { bubbleId: "b1", type: 1, text: "Investigate checkout lock using sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890", timestamp: 1733800000000 },
            { bubbleId: "b2", type: 2, text: "Fixed in https://github.com/acme/checkout/pull/42", modelType: "claude-3.7-sonnet", timestamp: 1733800600000 }
          ]
        },
        {
          composerId: "comp_global_split",
          name: "Global split composer",
          createdAt: 1733801000000,
          lastUpdatedAt: 1733801200000
        }
      ]
    },
    "workbench.panel.aichat.view.aichat.chatdata": {
      tabs: [
        {
          tabId: "tab_1",
          chatTitle: "SQLite indexing question",
          lastSendTime: 1733802000000,
          bubbles: [
            { id: "tb1", type: "user", text: "How do I optimize FTS5?", timestamp: 1733801900000 },
            { id: "tb2", type: "ai", text: "Use a single transaction for batch inserts.", timestamp: 1733802000000 }
          ]
        }
      ]
    }
  });

  // GlobalStorage DB hydrating comp_global_split
  createVscdb(
    path.join(cursorAppSupportDir, "User", "globalStorage", "state.vscdb"),
    {},
    {
      "composerData:comp_global_split": {
        composerId: "comp_global_split",
        fullConversationHeadersOnly: [{ bubbleId: "gb1" }, { bubbleId: "gb2" }]
      },
      "bubbleId:comp_global_split:gb1": { bubbleId: "gb1", type: 1, text: "Refactor billing webhook", timestamp: 1733801000000 },
      "bubbleId:comp_global_split:gb2": { bubbleId: "gb2", type: 2, text: "Billing webhook refactored cleanly.", timestamp: 1733801200000 }
    }
  );

  // Workspace 2: Corrupt state.vscdb (must be skipped gracefully!)
  const wsCorrupt = path.join(cursorAppSupportDir, "User", "workspaceStorage", "ws_hash_corrupt");
  writeJson(path.join(wsCorrupt, "workspace.json"), { folder: `file://${repoDir}` });
  fs.writeFileSync(path.join(wsCorrupt, "state.vscdb"), "NOT_A_VALID_SQLITE_DB_HEADER!!!", "utf8");

  // ~/.cursor/chats/cli_chat.json + secret file
  writeJson(path.join(cursorDir, "chats", "cli_chat.json"), {
    id: "cli_1",
    title: "Cursor CLI session",
    cwd: repoDir,
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:05:00.000Z",
    messages: [
      { id: "m1", role: "user", text: "Run unit tests" },
      { id: "m2", role: "assistant", text: "All tests pass." }
    ]
  });
  fs.writeFileSync(path.join(cursorDir, "auth.json"), JSON.stringify({ token: "SECRET_CURSOR_TOKEN" }), "utf8");

  // 1. Registry exports
  assert.ok(SUPPORTED_SOURCES.includes("cursor"), "SUPPORTED_SOURCES must include 'cursor'");
  assert.equal(typeof IMPORTERS.cursor, "function", "IMPORTERS.cursor must be registered");

  // 2. Direct importCursorSessions helper
  const directStore = new CodingStore({ dataDir: path.join(dir, "direct-store") });
  t.after(() => directStore.close());
  const directRes = await importCursorSessions({
    store: directStore,
    cursorDir,
    cursorAppSupportDir,
    hostNodeId: "local"
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.source, "cursor");
  assert.equal(directRes.available, true);
  assert.equal(directRes.counts.newChats, 4);
  assert.equal(directRes.counts.eventsAppended, 8);
  assert.ok(directRes.privacy.skippedSecretFiles.includes(".env"));
  assert.ok(directRes.privacy.droppedFields.includes("apiKey"));

  for (const cid of directRes.chatIds) {
    const chat = directStore.getChat(cid);
    assert.equal(chat.executionState, "history_only");
    assert.equal(chat.provider, "cursor");
    assert.equal(chat.metadata.source, "cursor");
    const events = directStore.readEvents(cid).events;
    assert.equal(events.length, 2);
    for (const ev of events) {
      assert.ok(!ev.text.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"), "Secrets must be redacted");
    }
  }
  const compChat = directStore.listAllChats().find((c) => c.title.includes("Fix checkout race condition"));
  assert.ok(compChat);
  assert.ok(compChat.prRefs.includes("acme/checkout#42"));

  // Re-running importCursorSessions is idempotent
  const rerunRes = await importCursorSessions({
    store: directStore,
    cursorDir,
    cursorAppSupportDir,
    hostNodeId: "local"
  });
  assert.equal(rerunRes.counts.newChats, 0);
  assert.equal(rerunRes.counts.updatedChats, 4);
  assert.equal(rerunRes.counts.eventsAppended, 0);
  assert.equal(rerunRes.counts.eventsDeduped, 8);

  // 3. Unified Migration Wizard flow: previewImport + runImport + verifyChatResumable
  const hubStore = new CodingStore({ dataDir });
  t.after(() => hubStore.close());
  const roots = { cursorDir, cursorAppSupportDir };
  const preview = await previewImport({ store: hubStore, hostNodeId: "local", sources: ["cursor"], roots });
  assert.equal(preview.sources.cursor.available, true);
  assert.equal(preview.counts.newChats, 4);
  assert.equal(preview.counts.historyOnly, 4);

  const job = await runImport({ store: hubStore, hostNodeId: "local", sources: ["cursor"], roots });
  assert.equal(job.status, "completed");
  assert.equal(job.counts.newChats, 4);
  assert.equal(job.counts.eventsAppended, 8);

  const verified = verifyChatResumable({ store: hubStore, chatId: job.chatIds[0] });
  assert.equal(verified.executionState, "history_only");
  assert.equal(verified.historyOnlyReason, "cursor_hosted");
});
