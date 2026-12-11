// Antigravity + OpenCode importers, secret exclusion, cross-source dedup,
// fast harness auto-discovery (GET /coding/api/discover), enhanced deep search
// (GET /coding/api/search), remote import, and 6 SUPPORTED_SOURCES tests.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import { SUPPORTED_SOURCES, discoverCodingHarnesses, previewImport, runImport, verifyChatResumable } from "../src/coding/importers/index.js";
import { createCodingImportCapability, pullRemoteImport } from "../src/coding/remote-import.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { NodeRegistry } from "../src/node-registry.js";

async function loadSqlite() {
  return import("node:sqlite");
}

function createAntigravitySummaryDb(dbPath, rows) {
  return loadSqlite().then(({ DatabaseSync }) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          preview TEXT NOT NULL DEFAULT '',
          step_count INTEGER NOT NULL DEFAULT 0,
          last_modified_time DATETIME NOT NULL,
          workspace_uris TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '',
          project_id TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          killed NUMERIC NOT NULL DEFAULT 0
        );
      `);
      const ins = db.prepare(`
        INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, parent_conversation_id, killed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of rows) {
        ins.run(
          r.conversation_id,
          r.title ?? "",
          r.preview ?? "",
          r.step_count ?? 0,
          r.last_modified_time ?? "2026-12-07T10:00:00Z",
          r.workspace_uris ?? "",
          r.status ?? "DONE",
          r.source ?? "CLI",
          r.project_id ?? "",
          r.parent_conversation_id ?? "",
          r.killed ?? 0
        );
      }
    } finally {
      db.close();
    }
  });
}

function createOpencodeDb(dbPath, { projects = [], sessions = [], messages = [], parts = [] } = {}) {
  return loadSqlite().then(({ DatabaseSync }) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          parent_id TEXT,
          directory TEXT,
          title TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          time_archived INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          time_created INTEGER,
          data TEXT
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT,
          session_id TEXT,
          time_created INTEGER,
          data TEXT
        );
      `);
      const insProj = db.prepare("INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)");
      for (const p of projects) insProj.run(p.id, p.worktree ?? null, p.name ?? null);
      const insSes = db.prepare("INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const s of sessions) {
        insSes.run(s.id, s.project_id ?? null, s.parent_id ?? null, s.directory ?? null, s.title ?? null, s.time_created ?? Date.now(), s.time_updated ?? Date.now(), s.time_archived ?? null);
      }
      const insMsg = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)");
      for (const m of messages) insMsg.run(m.id, m.session_id, m.time_created ?? Date.now(), JSON.stringify(m.data));
      const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)");
      for (const pt of parts) insPart.run(pt.id, pt.message_id, pt.session_id, pt.time_created ?? Date.now(), JSON.stringify(pt.data));
    } finally {
      db.close();
    }
  });
}

test("SUPPORTED_SOURCES exposes all 7 harnesses by default", () => {
  assert.deepEqual([...SUPPORTED_SOURCES], ["paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor"]);
  assert.equal(SUPPORTED_SOURCES.length, 7);
});

test("Antigravity importer reads transcript.jsonl + metadata + summary DB, strips secrets, resumes watermarks, and dedups Paseo-hosted Antigravity agents", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-antigravity-imp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const paseoHome = path.join(root, "paseo");
  const antigravityDir = path.join(root, "antigravity");
  const repoDir = path.join(root, "repos", "billing-api");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.mkdirSync(path.join(antigravityDir, "brain"), { recursive: true });

  // Secret files that MUST never be opened or leaked!
  fs.writeFileSync(path.join(antigravityDir, "antigravity-oauth-token"), "AGY_SECRET_OAUTH_TOKEN_99999", "utf8");
  fs.writeFileSync(path.join(antigravityDir, ".env"), "OPENAI_API_KEY=sk-proj-envsecret1234567890abcdef", "utf8");
  fs.writeFileSync(path.join(antigravityDir, "private.key"), "-----BEGIN RSA PRIVATE KEY-----\nTOPSECRET\n-----END RSA PRIVATE KEY-----", "utf8");
  fs.writeFileSync(path.join(antigravityDir, "tls.pem"), "PEM_SECRET_CONTENT", "utf8");
  fs.writeFileSync(path.join(antigravityDir, "credentials.json"), JSON.stringify({ accessToken: "CRED_SECRET_XYZ" }), "utf8");

  // Conversation 1: Standalone Antigravity CLI session with secrets inside metadata + transcript.
  const standaloneConvId = "11111111-1111-4111-8111-111111111111";
  const conv1Logs = path.join(antigravityDir, "brain", standaloneConvId, ".system_generated", "logs");
  fs.mkdirSync(conv1Logs, { recursive: true });
  fs.writeFileSync(path.join(antigravityDir, "brain", standaloneConvId, ".env.local"), "DB_PASS=supersecret_db_pass", "utf8");
  fs.writeFileSync(path.join(antigravityDir, "brain", standaloneConvId, "metadata.json"), JSON.stringify({
    title: "Fix retry backoff in billing-api",
    cwd: repoDir,
    apiKey: "sk-ant-secretfield1234567890abcdef",
    launchEnv: { SECRET_TOKEN: "SHOULD_BE_DROPPED" },
    model: "gemini-3-pro",
    updatedAt: "2026-12-07T11:00:00Z"
  }), "utf8");

  const transcript1 = path.join(conv1Logs, "transcript.jsonl");
  fs.writeFileSync(transcript1, [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-07T10:50:00Z",
      content: "<USER_REQUEST>\nFix retry backoff for https://github.com/acme/billing-api/pull/77 using key sk-ant-inlineleak1234567890abcd\n</USER_REQUEST>"
    }),
    JSON.stringify({
      step_index: 1,
      source: "SYSTEM",
      type: "CONVERSATION_HISTORY",
      status: "DONE",
      created_at: "2026-12-07T10:50:01Z"
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-07T10:51:00Z",
      content: "Updated retry backoff with jitter and token ghp_1234567890abcdef1234567890abcdef.",
      tool_calls: [{ id: "tc1", name: "edit_file", arguments: { path: "retry.js", apiKey: "drop-me" } }]
    })
  ].join("\n") + "\n", "utf8");

  // Conversation 2: Paseo-hosted Antigravity agent (MUST dedup into 1 canonical chat with Paseo as primary_writer!)
  const sharedConvId = "22222222-2222-4222-8222-222222222222";
  const conv2Logs = path.join(antigravityDir, "brain", sharedConvId, ".system_generated", "logs");
  fs.mkdirSync(conv2Logs, { recursive: true });
  fs.writeFileSync(path.join(conv2Logs, "transcript.jsonl"), [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-07T12:00:00Z",
      content: "<USER_REQUEST>\nAudit webhook idempotency keys\n</USER_REQUEST>"
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-07T12:01:00Z",
      content: "Verified idempotency store guards duplicate webhook deliveries."
    })
  ].join("\n") + "\n", "utf8");

  fs.writeFileSync(path.join(paseoHome, "agents", "agy-paseo-1.json"), JSON.stringify({
    id: "agy-paseo-1",
    title: "Paseo Antigravity Webhook Audit",
    provider: "antigravity",
    cwd: repoDir,
    persistence: {
      provider: "antigravity",
      sessionId: `plugin:${JSON.stringify({ data: { conversationId: sharedConvId } })}`
    },
    createdAt: "2026-12-07T12:00:00Z",
    updatedAt: "2026-12-07T12:02:00Z"
  }), "utf8");

  await createAntigravitySummaryDb(path.join(antigravityDir, "conversation_summaries.db"), [
    {
      conversation_id: standaloneConvId,
      title: "Fix retry backoff in billing-api",
      preview: "Fix retry backoff",
      last_modified_time: "2026-12-07T11:00:00Z",
      workspace_uris: JSON.stringify([`file://${repoDir}`]),
      project_id: "billing-api"
    },
    {
      conversation_id: sharedConvId,
      title: "Webhook idempotency audit",
      preview: "Audit webhook idempotency keys",
      last_modified_time: "2026-12-07T12:01:00Z",
      workspace_uris: JSON.stringify([`file://${repoDir}`]),
      project_id: "billing-api"
    }
  ]);

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const roots = {
    paseoHome,
    codexHome: path.join(root, "none-codex"),
    claudeHome: path.join(root, "none-claude"),
    conductorDir: path.join(root, "none-conductor"),
    antigravityDir,
    opencodeDir: path.join(root, "none-opencode")
  };

  const preview = await previewImport({ store, hostNodeId: "local", roots });
  assert.equal(preview.sources.antigravity.available, true);
  assert.equal(preview.sources.antigravity.discoveredCount, 2);
  assert.equal(preview.counts.newChats, 2);
  assert.equal(preview.counts.dedupedAliases, 1);
  assert.ok(preview.privacy.skippedSecretFiles.includes("antigravity-oauth-token"));
  assert.ok(preview.privacy.skippedSecretFiles.includes(".env"));
  assert.ok(preview.privacy.skippedSecretFiles.includes(".env.local"));
  assert.ok(preview.privacy.skippedSecretFiles.includes("private.key"));
  assert.ok(preview.privacy.skippedSecretFiles.includes("tls.pem"));
  assert.ok(preview.privacy.skippedSecretFiles.includes("credentials.json"));
  assert.ok(preview.privacy.droppedFields.includes("apiKey"));
  assert.ok(preview.privacy.droppedFields.includes("launchEnv"));

  const job = await runImport({ store, hostNodeId: "local", roots });
  assert.equal(job.status, "completed");
  assert.equal(job.counts.newChats, 2);
  assert.equal(job.counts.dedupedAliases, 1);
  assert.equal(store.listChats({ includeArchived: true }).length, 2);

  // Verify standalone Antigravity chat is history_only and redacted cleanly.
  const standaloneChatId = store.resolveProvenance("antigravity", "local", standaloneConvId);
  assert.ok(standaloneChatId);
  const standaloneChat = store.getChat(standaloneChatId);
  assert.equal(standaloneChat.executionState, "history_only");
  assert.equal(standaloneChat.historyOnlyReason, "antigravity_hosted");
  assert.deepEqual(standaloneChat.prRefs, ["acme/billing-api#77"]);

  const standaloneEvents = store.readEvents(standaloneChatId).events;
  assert.equal(standaloneEvents.length, 2);
  const serialized = JSON.stringify({ standaloneChat, standaloneEvents });
  assert.ok(!serialized.includes("AGY_SECRET_OAUTH_TOKEN_99999"));
  assert.ok(!serialized.includes("sk-ant-inlineleak1234567890abcd"));
  assert.ok(!serialized.includes("ghp_1234567890abcdef1234567890abcdef"));
  assert.ok(!serialized.includes("SHOULD_BE_DROPPED"));
  assert.ok(!serialized.includes("supersecret_db_pass"));
  assert.ok(serialized.includes("[REDACTED:ANTHROPIC_KEY]"));
  assert.ok(serialized.includes("[REDACTED:GITHUB_TOKEN]"));

  // Verify Paseo-hosted Antigravity session deduped into 1 chat with Paseo primary_writer + backfilled events!
  const sharedChatId = store.resolveProvenance("antigravity", "local", sharedConvId);
  assert.equal(sharedChatId, store.resolveProvenance("paseo", "local", "local.agy-paseo-1"));
  const sharedChat = store.getChat(sharedChatId);
  assert.equal(sharedChat.executionBinding.runner, "paseo");
  assert.equal(sharedChat.executionState, "linked_live");
  assert.equal(store.readEvents(sharedChatId).events.length, 2);

  // Append a new turn to transcript.jsonl -> incremental watermark appends only 1 new event with 0 duplicates!
  fs.appendFileSync(transcript1, JSON.stringify({
    step_index: 3,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: "2026-12-07T11:05:00Z",
    content: "<USER_REQUEST>\nAdd unit test for exponential cap\n</USER_REQUEST>"
  }) + "\n", "utf8");

  const job2 = await runImport({ store, hostNodeId: "local", roots });
  assert.equal(job2.counts.newChats, 0);
  assert.equal(job2.counts.eventsAppended, 1);
  assert.equal(store.readEvents(standaloneChatId).events.length, 3);

  // verifyChatResumable keeps standalone Antigravity chat fail-closed history_only.
  const verified = verifyChatResumable({ store, chatId: standaloneChatId });
  assert.equal(verified.executionState, "history_only");
  assert.equal(verified.historyOnlyReason, "antigravity_hosted");
});

test("OpenCode importer reads SQLite + JSON storage safely, strips secrets, deduplicates, and preserves history_only", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-opencode-imp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const opencodeDir = path.join(root, "opencode");
  const repoDir = path.join(root, "repos", "search-svc");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "storage", "project"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "storage", "session", "proj-json"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "storage", "message", "ses-json-1"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "storage", "part", "msg-j1"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "storage", "part", "msg-j2"), { recursive: true });

  // Secret files that must be skipped and never read.
  fs.writeFileSync(path.join(opencodeDir, "auth.json"), JSON.stringify({ token: "OPENCODE_AUTH_SECRET_999" }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, ".env"), "ANTHROPIC_API_KEY=sk-ant-opencodeenv1234567890", "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "device.pem"), "OPENCODE_PEM_SECRET", "utf8");

  // 1. SQLite session (ses-sql-1)
  await createOpencodeDb(path.join(opencodeDir, "opencode.db"), {
    projects: [{ id: "proj-sql", worktree: repoDir, name: "search-svc" }],
    sessions: [{
      id: "ses-sql-1",
      project_id: "proj-sql",
      directory: repoDir,
      title: "Optimize vector query latency",
      time_created: Date.parse("2026-12-07T08:00:00Z"),
      time_updated: Date.parse("2026-12-07T08:10:00Z")
    }],
    messages: [
      { id: "m-sql-1", session_id: "ses-sql-1", time_created: Date.parse("2026-12-07T08:01:00Z"), data: { role: "user", modelID: "claude-sonnet-4-6" } },
      { id: "m-sql-2", session_id: "ses-sql-1", time_created: Date.parse("2026-12-07T08:02:00Z"), data: { role: "assistant", modelID: "claude-sonnet-4-6" } }
    ],
    parts: [
      { id: "p1", message_id: "m-sql-1", session_id: "ses-sql-1", time_created: Date.parse("2026-12-07T08:01:01Z"), data: { type: "text", text: "Profile HNSW query with key sk-proj-opencodeleak1234567890abcd" } },
      { id: "p2", message_id: "m-sql-2", session_id: "ses-sql-1", time_created: Date.parse("2026-12-07T08:02:01Z"), data: { type: "text", text: "Reduced p99 latency from 420ms to 38ms." } }
    ]
  });

  // 2. JSON storage session (ses-json-1) + duplicate of ses-sql-1 to verify deduplication!
  fs.writeFileSync(path.join(opencodeDir, "storage", "project", "proj-json.json"), JSON.stringify({
    id: "proj-json",
    worktree: repoDir,
    name: "search-svc"
  }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "session", "proj-json", "ses-json-1.json"), JSON.stringify({
    id: "ses-json-1",
    projectID: "proj-json",
    directory: repoDir,
    title: "Add FTS5 prefix indexing",
    apiKey: "sk-proj-jsonfield1234567890abcdef",
    time: { created: Date.parse("2026-12-07T09:00:00Z"), updated: Date.parse("2026-12-07T09:05:00Z") }
  }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "session", "proj-json", "ses-sql-1.json"), JSON.stringify({
    id: "ses-sql-1",
    projectID: "proj-json",
    directory: repoDir,
    title: "Duplicate JSON copy of SQLite session",
    time: { created: Date.parse("2026-12-07T08:00:00Z"), updated: Date.parse("2026-12-07T08:10:00Z") }
  }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "message", "ses-json-1", "msg-j1.json"), JSON.stringify({
    id: "msg-j1",
    role: "user",
    time: { created: Date.parse("2026-12-07T09:01:00Z") }
  }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "message", "ses-json-1", "msg-j2.json"), JSON.stringify({
    id: "msg-j2",
    role: "assistant",
    modelID: "gpt-5",
    time: { created: Date.parse("2026-12-07T09:02:00Z") }
  }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "part", "msg-j1", "part-1.json"), JSON.stringify({
    type: "text",
    text: "Enable prefix='1 2 3' on FTS5 index"
  }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "part", "msg-j2", "part-2.json"), JSON.stringify({
    type: "text",
    text: "Configured FTS5 prefix indexing and rebuilt table."
  }), "utf8");

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const roots = {
    paseoHome: path.join(root, "none-paseo"),
    codexHome: path.join(root, "none-codex"),
    claudeHome: path.join(root, "none-claude"),
    conductorDir: path.join(root, "none-conductor"),
    antigravityDir: path.join(root, "none-antigravity"),
    opencodeDir
  };

  const job = await runImport({ store, hostNodeId: "local", roots });
  assert.equal(job.status, "completed");
  assert.equal(job.counts.newChats, 2);
  assert.ok(job.privacy.skippedSecretFiles.includes("auth.json"));
  assert.ok(job.privacy.skippedSecretFiles.includes(".env"));
  assert.ok(job.privacy.skippedSecretFiles.includes("device.pem"));
  assert.ok(job.privacy.droppedFields.includes("apiKey"));

  const sqlChatId = store.resolveProvenance("opencode", "local", "ses-sql-1");
  const jsonChatId = store.resolveProvenance("opencode", "local", "ses-json-1");
  assert.ok(sqlChatId);
  assert.ok(jsonChatId);

  const sqlChat = store.getChat(sqlChatId);
  assert.equal(sqlChat.executionState, "history_only");
  assert.equal(sqlChat.historyOnlyReason, "opencode_hosted");
  const sqlEvents = store.readEvents(sqlChatId).events;
  assert.equal(sqlEvents.length, 2);
  const dump = JSON.stringify({ sqlChat, sqlEvents, jsonEvents: store.readEvents(jsonChatId).events });
  assert.ok(!dump.includes("OPENCODE_AUTH_SECRET_999"));
  assert.ok(!dump.includes("OPENCODE_PEM_SECRET"));
  assert.ok(!dump.includes("sk-proj-opencodeleak1234567890abcd"));
  assert.ok(dump.includes("[REDACTED:OPENAI_KEY]"));

  // Re-run is 100% idempotent.
  const job2 = await runImport({ store, hostNodeId: "local", roots });
  assert.equal(job2.counts.newChats, 0);
  assert.equal(job2.counts.eventsAppended, 0);

  // Remote import capability also pulls Antigravity/OpenCode cleanly.
  const remoteStore = new CodingStore({ dataDir: path.join(root, "remote-data") });
  t.after(() => remoteStore.close());
  const cap = createCodingImportCapability({ hostNodeId: "linux-box", roots });
  const remoteJob = await pullRemoteImport({
    store: remoteStore,
    dispatch: async (_nodeId, _capId, op, payload) => cap.invoke(op, payload),
    hostNodeId: "linux-box",
    sources: ["opencode"]
  });
  assert.equal(remoteJob.status, "completed");
  assert.equal(remoteJob.counts.newChats, 2);
});

test("GET /coding/api/discover returns all 6 harnesses, CLI providers, and paired remote nodes fast with zero secret leakage, and GET /coding/api/search merges Supervisor + Fleet hits", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-discover-search-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const paseoHome = path.join(root, "paseo");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  const conductorDir = path.join(root, "conductor");
  const antigravityDir = path.join(root, "antigravity");
  const opencodeDir = path.join(root, "opencode");

  fs.mkdirSync(path.join(paseoHome, "agents"), { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "projects"), { recursive: true });
  fs.writeFileSync(path.join(paseoHome, "daemon-keypair.json"), JSON.stringify({ secretKey: "SUPER_SECRET_PASEO_KEY" }), "utf8");
  fs.writeFileSync(path.join(paseoHome, "agents", "a1.json"), JSON.stringify({ id: "a1" }), "utf8");
  fs.writeFileSync(path.join(paseoHome, "projects", "workspaces.json"), JSON.stringify([{ workspaceId: "w1" }]), "utf8");

  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "07"), { recursive: true });
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ token: "SUPER_SECRET_CODEX_TOKEN" }), "utf8");
  fs.writeFileSync(path.join(codexHome, "sessions", "2026", "12", "07", "rollout-2026-12-07-00-00-aaaa.jsonl"), "{}\n", "utf8");

  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-app"), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, ".credentials.json"), JSON.stringify({ oauth: "SUPER_SECRET_CLAUDE_CRED" }), "utf8");
  fs.writeFileSync(path.join(claudeHome, "projects", "-tmp-app", "s1.jsonl"), "{}\n", "utf8");

  fs.mkdirSync(path.join(antigravityDir, "brain", "conv-alpha", ".system_generated", "logs"), { recursive: true });
  fs.writeFileSync(path.join(antigravityDir, "antigravity-oauth-token"), "SUPER_SECRET_AGY_TOKEN", "utf8");
  fs.writeFileSync(
    path.join(antigravityDir, "brain", "conv-alpha", ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-07T15:00:00Z", content: "Investigate checkout webhook latency regression" }) + "\n",
    "utf8"
  );

  fs.mkdirSync(path.join(opencodeDir, "storage", "session", "p1"), { recursive: true });
  fs.writeFileSync(path.join(opencodeDir, "auth.json"), JSON.stringify({ apiKey: "SUPER_SECRET_OPENCODE_KEY" }), "utf8");
  fs.writeFileSync(path.join(opencodeDir, "storage", "session", "p1", "s1.json"), JSON.stringify({ id: "s1", title: "OpenCode demo" }), "utf8");

  const nodeSecretToken = crypto.randomBytes(32).toString("base64url");
  const nodeRegistry = new NodeRegistry({ dir: path.join(root, "nodes") });
  nodeRegistry.enroll("mac-studio", nodeSecretToken, { name: "Mac Studio", platform: "darwin", capabilities: ["coding-import"] });
  nodeRegistry.touchEnrollment("mac-studio");

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const supStore = new InMemoryAgentStore();
  supStore.appendMessage("devices:supervisor:main", {
    role: "user",
    content: "Can you check the checkout webhook latency spike on production?"
  });
  supStore.appendMessage("devices:supervisor:main", {
    role: "assistant",
    content: "I dispatched the billing-api agent to fix the checkout webhook latency regression."
  });

  const mockFleetSupervisor = {
    getState: () => ({
      snapshot: {
        at: "2026-12-07T16:00:00Z",
        threads: [{
          key: "paseo:mac-studio.billing-1",
          title: "Billing checkout webhook latency fix",
          project: "billing-api",
          summary: "Profiling checkout webhook latency regression in retry worker",
          updatedAt: "2026-12-07T16:00:00Z"
        }]
      }
    })
  };

  const roots = { paseoHome, codexHome, claudeHome, conductorDir, antigravityDir, opencodeDir };
  const route = createCodingRoute({
    store,
    dataDir,
    nodeRegistry,
    supervisorStore: supStore,
    fleetSupervisor: mockFleetSupervisor,
    localHostNodeId: () => "local",
    importerOptions: () => ({
      roots,
      env: { OPENAGI_LOCAL_MODEL: "qwen2.5-coder:14b" },
      isBinaryAvailable: (name) => ["claude", "codex", "ollama", "agy", "opencode"].includes(name)
    })
  });

  // 1. Test GET /coding/api/discover speed, schema, and zero secret leakage.
  const t0 = Date.now();
  const discRes = await route("GET", "/coding/api/discover", new URL("http://localhost/coding/api/discover"));
  const elapsedMs = Date.now() - t0;
  assert.equal(discRes.status, 200);
  assert.equal(discRes.body.ok, true);
  assert.ok(elapsedMs < 500, `Expected discover < 500ms, got ${elapsedMs}ms`);

  const byId = Object.fromEntries(discRes.body.harnesses.map((h) => [h.id, h]));
  assert.deepEqual(discRes.body.harnesses.map((h) => h.id), ["paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor"]);
  assert.equal(byId.paseo.installed, true);
  assert.equal(byId.paseo.authenticated, true);
  assert.equal(byId.paseo.sessionCount, 1);
  assert.equal(byId.paseo.workspaceCount, 1);
  assert.equal(byId.codex.installed, true);
  assert.equal(byId.codex.authenticated, true);
  assert.equal(byId.codex.sessionCount, 1);
  assert.equal(byId.claude.installed, true);
  assert.equal(byId.claude.authenticated, true);
  assert.equal(byId.claude.sessionCount, 1);
  assert.equal(byId.claude.workspaceCount, 1);
  assert.equal(byId.antigravity.installed, true);
  assert.equal(byId.antigravity.authenticated, true);
  assert.equal(byId.antigravity.sessionCount, 1);
  assert.equal(byId.opencode.installed, true);
  assert.equal(byId.opencode.authenticated, true);
  assert.equal(byId.opencode.sessionCount, 1);

  const provById = Object.fromEntries(discRes.body.providers.map((p) => [p.id, p]));
  assert.equal(provById["claude-cli"].ready, true);
  assert.equal(provById["codex-cli"].ready, true);
  assert.equal(provById.local.ready, true);

  assert.equal(discRes.body.remoteNodes.length, 1);
  assert.equal(discRes.body.remoteNodes[0].nodeId, "mac-studio");
  assert.equal(discRes.body.remoteNodes[0].status, "online");

  const discJson = JSON.stringify(discRes.body);
  for (const secret of [
    "SUPER_SECRET_PASEO_KEY",
    "SUPER_SECRET_CODEX_TOKEN",
    "SUPER_SECRET_CLAUDE_CRED",
    "SUPER_SECRET_AGY_TOKEN",
    "SUPER_SECRET_OPENCODE_KEY",
    nodeSecretToken
  ]) {
    assert.ok(!discJson.includes(secret), `Secret leaked in discover payload: ${secret}`);
  }
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/discover"), true);

  // 2. Import Antigravity chat and verify unified GET /coding/api/search merges canonical + supervisor + fleet hits!
  const runRes = await route("POST", "/coding/api/import/run", new URL("http://localhost/coding/api/import/run"), async () => ({ sources: ["antigravity"] }));
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.job.counts.newChats, 1);

  const searchAll = await route("GET", "/coding/api/search", new URL("http://localhost/coding/api/search?query=checkout+webhook+latency"));
  assert.equal(searchAll.status, 200);
  const kinds = new Set(searchAll.body.hits.map((h) => h.sourceKind));
  assert.ok(kinds.has("antigravity"), "Expected imported antigravity hit");
  assert.ok(kinds.has("supervisor"), "Expected supervisor transcript hit");
  assert.ok(kinds.has("fleet"), "Expected fleet transcript hit");

  for (const hit of searchAll.body.hits) {
    assert.ok(hit.sourceKind);
    assert.ok(hit.chatId || hit.threadKey);
    assert.ok(typeof hit.snippet === "string" && hit.snippet.length > 0);
    assert.ok(typeof hit.role === "string");
    assert.ok(hit.at);
    assert.ok(hit.project);
  }

  // Excluding supervisor restricts to canonical imported chats only.
  const searchCodingOnly = await route("GET", "/coding/api/search", new URL("http://localhost/coding/api/search?query=checkout+webhook+latency&includeSupervisor=false"));
  assert.equal(searchCodingOnly.status, 200);
  assert.ok(searchCodingOnly.body.hits.every((h) => h.sourceKind === "antigravity"));
});

test("discoverCodingHarnesses direct export handles missing directories cleanly", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-discover-empty-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const result = await discoverCodingHarnesses({
    homeDir: root,
    env: {},
    isBinaryAvailable: () => false
  });
  assert.equal(result.ok, true);
  assert.equal(result.harnesses.length, 7);
  for (const h of result.harnesses) {
    assert.equal(h.installed, false);
    assert.equal(h.authenticated, false);
    assert.equal(h.sessionCount, 0);
  }
  assert.ok(result.providers.every((p) => p.ready === false));
  assert.deepEqual(result.remoteNodes, []);
});
