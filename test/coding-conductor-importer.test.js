// Conductor Importer tests:
// - Non-destructive discovery of ~/conductor/workspaces, ~/.conductor JSON metadata, and read-only conductor.db
// - Strict secret-file exclusion (.env*, *.key, *.pem, credentials*, auth.json) & field/token redaction
// - Clean cross-source deduplication against Paseo, Codex, and Claude Code
// - HTTP /coding/api/import/preview & /coding/api/import/run supporting all 4 sources by default
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodingStore } from "../src/coding/store.js";
import { SUPPORTED_SOURCES, previewImport, runImport, verifyChatResumable } from "../src/coding/importers/index.js";
import { scanConductorSource } from "../src/coding/importers/conductor.js";
import { createCodingRoute } from "../src/coding/routes.js";

function createFakeGitWorktree(wsDir, { branch = "feat/demo", remoteUrl = "https://github.com/acme/alpha-app.git" } = {}) {
  const gitDir = path.join(wsDir, ".git");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  fs.writeFileSync(
    path.join(gitDir, "config"),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remoteUrl}\n`,
    "utf8"
  );
}

test("Conductor importer discovers workspaces, metadata, and read-only conductor.db non-destructively with strict secret stripping", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-conductor-imp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const conductorDir = path.join(root, "dot-conductor");
  const workspacesDir = path.join(root, "conductor-workspaces");
  const claudeHome = path.join(root, "claude");
  const codexHome = path.join(root, "codex");

  const wsAlpha = path.join(workspacesDir, "alpha-app", "billing-fix");
  const wsBeta = path.join(workspacesDir, "beta-web", "landing-copy");
  const wsDb = path.join(workspacesDir, "alpha-app", "db-session-ws");
  fs.mkdirSync(path.join(conductorDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(wsAlpha, ".conductor"), { recursive: true });
  fs.mkdirSync(wsBeta, { recursive: true });
  fs.mkdirSync(wsDb, { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-alpha"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });

  createFakeGitWorktree(wsAlpha, { branch: "fix/billing-retry", remoteUrl: "https://ghp_1234567890abcdef1234567890abcdef@github.com/acme/alpha-app.git" });
  createFakeGitWorktree(wsBeta, { branch: "feat/landing", remoteUrl: "git@github.com:acme/beta-web.git" });
  createFakeGitWorktree(wsDb, { branch: "feat/db-sync", remoteUrl: "https://github.com/acme/alpha-app.git" });

  // Plant secret files across conductorDir & workspaces that MUST NEVER be opened!
  const secretFixtures = [
    [path.join(conductorDir, ".env"), "OPENAI_API_KEY=sk-proj-SECRETENVFILE1234567890\n"],
    [path.join(conductorDir, "credentials.json"), JSON.stringify({ token: "ghp_SHOULDNEVERBEREAD1234567890" })],
    [path.join(wsAlpha, ".env.local"), "STRIPE_SECRET=sk-ant-SHOULDNEVERBEREAD12345678\n"],
    [path.join(wsAlpha, "deploy.key"), "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n"],
    [path.join(wsAlpha, ".conductor", "tls.pem"), "-----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY-----\n"],
    [path.join(wsBeta, "auth.json"), JSON.stringify({ accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop" })]
  ];
  for (const [filePath, content] of secretFixtures) {
    fs.writeFileSync(filePath, content, "utf8");
  }

  // Workspace metadata JSON containing secret fields & inline secret tokens.
  const wsMetaPath = path.join(wsAlpha, ".conductor", "workspace.json");
  const wsMetaContent = JSON.stringify({
    workspaceId: "wks_cond_alpha",
    displayName: "Billing Fix",
    launchEnv: { OPENAI_API_KEY: "sk-proj-DROPPEDLAUNCHENV1234567890" },
    apiKey: "sk-ant-DROPPEDAPIKEY1234567890",
    mcpServers: {
      stripe: { command: "npx", env: { STRIPE_KEY: "sk-proj-DROPPEDMCPENV1234567890" }, headers: { Authorization: "Bearer secret-header-1234567890" } }
    }
  });
  fs.writeFileSync(wsMetaPath, wsMetaContent, "utf8");

  // Linked Claude transcript matching wsAlpha by cwd (with an inline Anthropic key to verify redaction).
  const linkedClaudeId = "cccccccc-1111-4111-8111-111111111111";
  fs.writeFileSync(path.join(claudeHome, "projects", "-tmp-alpha", `${linkedClaudeId}.jsonl`), [
    JSON.stringify({
      type: "user",
      uuid: "u-cond-1",
      timestamp: "2026-12-01T10:00:00Z",
      cwd: wsAlpha,
      gitBranch: "fix/billing-retry",
      message: { role: "user", content: "Fix billing retries using key sk-ant-INLINECLAUDEKEY1234567890" }
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-cond-1",
      timestamp: "2026-12-01T10:01:00Z",
      cwd: wsAlpha,
      message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Opened https://github.com/acme/alpha-app/pull/88" }] }
    })
  ].join("\n") + "\n", "utf8");

  // Build a read-only conductor.db SQLite catalog with one session + messages (containing secrets).
  const conductorDbPath = path.join(conductorDir, "conductor.db");
  const db = new DatabaseSync(conductorDbPath);
  db.exec(`
    CREATE TABLE repos (id TEXT PRIMARY KEY, name TEXT, remote_url TEXT, root_path TEXT);
    CREATE TABLE workspaces (local_id TEXT PRIMARY KEY, repository_id TEXT, directory_name TEXT, branch TEXT, base_branch TEXT, workspace_path TEXT, state TEXT, pr_title TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, status TEXT, claude_session_id TEXT, title TEXT, model TEXT, created_at TEXT, updated_at TEXT, is_hidden INTEGER DEFAULT 0);
    CREATE TABLE session_messages (session_id TEXT, role TEXT, content TEXT, created_at TEXT, sent_at TEXT, cancelled_at TEXT);
  `);
  db.prepare("INSERT INTO repos VALUES (?, ?, ?, ?)").run("repo_1", "alpha-app", "https://github.com/acme/alpha-app.git", wsDb);
  db.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("wks_db_1", "repo_1", "db-session-ws", "feat/db-sync", "main", wsDb, "active", "Sync DB");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)").run(
    "cond_sess_db_1", "wks_db_1", "idle", null, "DB sync with ghp_ABCDEF1234567890abcdef", "claude-opus-4", "2026-12-01 09:00:00", "2026-12-01 09:30:00"
  );
  db.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?, NULL)").run(
    "cond_sess_db_1", "user", "Check token Authorization: Bearer supersecretbearertoken999", "2026-12-01 09:01:00", "2026-12-01 09:01:00"
  );
  db.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?, NULL)").run(
    "cond_sess_db_1", "assistant",
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Sanitized and pushed https://github.com/acme/alpha-app/pull/91" }] } }),
    "2026-12-01 09:02:00", "2026-12-01 09:02:00"
  );
  db.close();

  const dbStatBefore = fs.statSync(conductorDbPath);

  // Scan Conductor source directly.
  const scan = await scanConductorSource({
    conductorDir,
    conductorWorkspacesDir: workspacesDir,
    claudeHome,
    codexHome,
    hostNodeId: "node_mac_01"
  });
  assert.equal(scan.available, true);
  assert.equal(scan.candidates.length, 3, "1 DB session + 1 Claude-linked workspace + 1 metadata-only workspace");

  // Verify every denylisted secret file was skipped without opening.
  for (const name of [".env", ".env.local", "auth.json", "credentials.json", "deploy.key", "tls.pem"]) {
    assert.ok(scan.skippedSecretFiles.includes(name), `expected ${name} in skippedSecretFiles, got ${JSON.stringify(scan.skippedSecretFiles)}`);
  }
  assert.ok(scan.droppedFields.includes("launchEnv"));
  assert.ok(scan.droppedFields.includes("apiKey"));
  assert.ok(scan.droppedFields.includes("mcpServers.stripe.env"));

  // Run full import into CodingStore.
  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const job = await runImport({
    store,
    hostNodeId: "node_mac_01",
    sources: ["conductor"],
    roots: { conductorDir, conductorWorkspacesDir: workspacesDir, claudeHome, codexHome }
  });
  assert.equal(job.status, "completed");
  assert.equal(job.counts.newChats, 3);
  assert.ok(job.privacy.redactedTokens >= 2);

  // Verify non-destructive behavior: source files and conductor.db were NOT modified.
  assert.equal(fs.readFileSync(wsMetaPath, "utf8"), wsMetaContent);
  assert.equal(fs.statSync(conductorDbPath).mtimeMs, dbStatBefore.mtimeMs);
  assert.equal(fs.statSync(conductorDbPath).size, dbStatBefore.size);

  // Verify zero secret leaks anywhere in persisted CodingStore files.
  const serializedStore = JSON.stringify({
    chats: store.listChats({ includeArchived: true }),
    projects: store.listProjects({ includeArchived: true }),
    workspaces: store.listWorkspaces(),
    events: store.listChats({ includeArchived: true }).flatMap((c) => store.readEvents(c.chatId).events)
  });
  for (const leaked of [
    "SECRETENVFILE", "SHOULDNEVERBEREAD", "DROPPEDLAUNCHENV", "DROPPEDAPIKEY",
    "DROPPEDMCPENV", "secret-header-1234567890", "INLINECLAUDEKEY", "ghp_ABCDEF1234567890",
    "supersecretbearertoken999", "ghp_1234567890abcdef1234567890abcdef"
  ]) {
    assert.ok(!serializedStore.includes(leaked), `secret leaked into CodingStore: ${leaked}`);
  }
  assert.ok(serializedStore.includes("[REDACTED:"), "redaction markers must be present");

  // Verify Conductor DB session events & PR refs imported cleanly.
  const dbChatId = store.resolveProvenance("conductor", "node_mac_01", "cond_sess_db_1");
  assert.ok(dbChatId);
  const dbChat = store.getChat(dbChatId);
  assert.equal(dbChat.executionState, "history_only");
  assert.equal(dbChat.historyOnlyReason, "conductor_hosted");
  assert.ok(dbChat.prRefs.includes("acme/alpha-app#91"));
  assert.equal(store.readEvents(dbChatId).events.length, 2);

  // verifyChatResumable keeps Conductor chats fail-closed history_only.
  const verified = verifyChatResumable({ store, chatId: dbChatId });
  assert.equal(verified.executionState, "history_only");
  assert.equal(verified.historyOnlyReason, "conductor_hosted");

  // Verify Claude-linked Conductor workspace hydrated events and resolved Claude alias.
  const alphaChatId = store.resolveProvenance("claude", "node_mac_01", linkedClaudeId);
  assert.ok(alphaChatId);
  assert.equal(store.readEvents(alphaChatId).events.length, 2);
  assert.ok(store.getChat(alphaChatId).prRefs.includes("acme/alpha-app#88"));
});

test("Conductor importer deduplicates cleanly against Paseo, Codex, and Claude Code across combined and sequential imports", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-conductor-dedup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const paseoHome = path.join(root, "paseo");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  const conductorDir = path.join(root, "conductor");
  const workspacesDir = path.join(conductorDir, "workspaces");

  const wsClaude = path.join(workspacesDir, "openagi", "ws-claude");
  const wsCodex = path.join(workspacesDir, "openagi", "ws-codex");
  const wsMigrated = path.join(workspacesDir, "openagi", "ws-migrated");
  fs.mkdirSync(path.join(paseoHome, "agents", "openagi"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-openagi"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "02"), { recursive: true });
  fs.mkdirSync(path.join(conductorDir, "sessions"), { recursive: true });
  fs.mkdirSync(wsClaude, { recursive: true });
  fs.mkdirSync(wsCodex, { recursive: true });
  fs.mkdirSync(wsMigrated, { recursive: true });

  createFakeGitWorktree(wsClaude, { branch: "feat/claude-ws", remoteUrl: "https://github.com/acme/openagi.git" });
  createFakeGitWorktree(wsCodex, { branch: "feat/codex-ws", remoteUrl: "https://github.com/acme/openagi.git" });
  createFakeGitWorktree(wsMigrated, { branch: "feat/migrated-ws", remoteUrl: "https://github.com/acme/openagi.git" });

  const sharedClaudeId = "dddddddd-1111-4111-8111-111111111111";
  const sharedCodexId = "019b0000-0000-7000-8000-000000000501";
  const migratedConductorId = "cond_migrated_42";

  // 1. Claude transcript living in wsClaude (seen by BOTH claude and conductor).
  fs.writeFileSync(path.join(claudeHome, "projects", "-tmp-openagi", `${sharedClaudeId}.jsonl`), [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-02T10:00:00Z", cwd: wsClaude, gitBranch: "feat/claude-ws", message: { role: "user", content: "Refactor sidebar pinning" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-02T10:01:00Z", cwd: wsClaude, message: { role: "assistant", content: [{ type: "text", text: "Pinned sessions uncapped." }] } })
  ].join("\n") + "\n", "utf8");

  // 2. Codex rollout living in wsCodex (seen by BOTH codex and conductor).
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "02", `rollout-2026-12-02T10-00-00-${sharedCodexId}.jsonl`), [
    JSON.stringify({ type: "session_meta", timestamp: "2026-12-02T11:00:00Z", payload: { cwd: wsCodex, git: { branch: "feat/codex-ws", repository_url: "https://github.com/acme/openagi.git" }, originator: "conductor_codex" } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-02T11:01:00Z", payload: { role: "user", content: "Implement Conductor importer" } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-02T11:02:00Z", payload: { role: "assistant", content: "Conductor importer ready." } })
  ].join("\n") + "\n", "utf8");

  // 3. Paseo agent migrated from Conductor session `cond_migrated_42` (seen by BOTH paseo and conductor).
  fs.writeFileSync(path.join(paseoHome, "agents", "openagi", "ag_from_cond.json"), JSON.stringify({
    id: "ag_from_cond",
    provider: "claude",
    cwd: wsMigrated,
    title: "Migrated from Conductor",
    labels: { "migration.source": "conductor", "migration.sourceId": migratedConductorId },
    createdAt: "2026-12-02T12:00:00Z",
    updatedAt: "2026-12-02T12:10:00Z"
  }), "utf8");
  fs.writeFileSync(path.join(conductorDir, "sessions", `${migratedConductorId}.json`), JSON.stringify({
    id: migratedConductorId,
    cwd: wsMigrated,
    title: "Original Conductor title",
    createdAt: "2026-12-02T12:00:00Z",
    updatedAt: "2026-12-02T12:05:00Z",
    messages: [{ id: "m1", role: "user", text: "Start migration check", timestamp: "2026-12-02T12:01:00Z" }]
  }), "utf8");

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const roots = { paseoHome, codexHome, claudeHome, conductorDir };
  assert.deepEqual([...SUPPORTED_SOURCES], ["paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor"]);

  // Preview with omitted sources defaults to all 4 and collapses all 3 pairs (3 new chats, 3 deduped aliases)!
  const preview = await previewImport({ store, hostNodeId: "local", roots });
  assert.equal(preview.sources.conductor.available, true);
  assert.equal(preview.counts.newChats, 3);
  assert.equal(preview.counts.dedupedAliases, 3);

  // Run combined import across all 4 default sources.
  const job = await runImport({ store, hostNodeId: "local", roots });
  assert.equal(job.counts.newChats, 3);
  assert.equal(job.counts.dedupedAliases, 3);
  assert.equal(store.listChats({ includeArchived: true }).length, 3);

  // Paseo keeps primary_writer authority for the migrated Conductor session.
  const migratedChatId = store.resolveProvenance("conductor", "local", migratedConductorId);
  const migratedChat = store.getChat(migratedChatId);
  assert.equal(migratedChat.executionBinding.runner, "paseo");
  assert.equal(migratedChat.executionState, "linked_live");
  assert.ok(migratedChat.provenance.some((p) => p.sourceKind === "paseo"));
  assert.ok(migratedChat.provenance.some((p) => p.sourceKind === "conductor"));

  // Claude & Codex Conductor workspaces collapse into 1 chat each with 0 duplicate events!
  const claudeChatId = store.resolveProvenance("claude", "local", sharedClaudeId);
  const codexChatId = store.resolveProvenance("codex", "local", sharedCodexId);
  assert.equal(store.readEvents(claudeChatId).events.length, 2);
  assert.equal(store.readEvents(codexChatId).events.length, 2);

  // Re-running import is 100% idempotent.
  const job2 = await runImport({ store, hostNodeId: "local", roots });
  assert.equal(job2.counts.newChats, 0);
  assert.equal(job2.counts.eventsAppended, 0);
});

test("coding HTTP routes /import/preview and /import/run default to all 4 sources including conductor", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-conductor-route-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const conductorDir = path.join(root, "conductor");
  const wsDir = path.join(conductorDir, "workspaces", "payments", "fix-retries");
  fs.mkdirSync(wsDir, { recursive: true });
  createFakeGitWorktree(wsDir, { branch: "fix/retries", remoteUrl: "https://github.com/acme/payments.git" });

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const route = createCodingRoute({
    store,
    dataDir,
    localHostNodeId: () => "local",
    importerOptions: () => ({
      roots: {
        paseoHome: path.join(root, "none-paseo"),
        codexHome: path.join(root, "none-codex"),
        claudeHome: path.join(root, "none-claude"),
        conductorDir
      }
    })
  });

  // Omitting `sources` defaults to all 7 supported sources!
  const prevRes = await route("POST", "/coding/api/import/preview", new URL("http://localhost/coding/api/import/preview"), async () => ({}));
  assert.equal(prevRes.status, 200);
  assert.deepEqual(Object.keys(prevRes.body.preview.sources).sort(), ["antigravity", "claude", "codex", "conductor", "cursor", "opencode", "paseo"]);
  assert.equal(prevRes.body.preview.sources.conductor.available, true);
  assert.equal(prevRes.body.preview.counts.newChats, 1);

  const runRes = await route("POST", "/coding/api/import/run", new URL("http://localhost/coding/api/import/run"), async () => ({}));
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.job.status, "completed");
  assert.deepEqual(runRes.body.job.sources, ["paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor"]);
  assert.equal(runRes.body.job.counts.newChats, 1);

  // Imported Conductor chat is fail-closed history_only on /reply.
  const chatsRes = await route("GET", "/coding/api/chats", new URL("http://localhost/coding/api/chats?sourceKind=conductor"));
  assert.equal(chatsRes.status, 200);
  assert.equal(chatsRes.body.chats.length, 1);
  const chat = chatsRes.body.chats[0];
  assert.equal(chat.executionState, "history_only");
  assert.equal(chat.historyOnlyReason, "conductor_hosted");

  const replyRes = await route("POST", `/coding/api/chats/${chat.chatId}/reply`, new URL(`http://localhost/coding/api/chats/${chat.chatId}/reply`), async () => ({ text: "hi" }));
  assert.equal(replyRes.status, 409);
  assert.equal(replyRes.body.error, "history_only");
});
