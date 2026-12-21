// Comprehensive unit & integration tests for the non-destructive Paseo -> OpenAGI
// native cutover Hub backend.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { codexSessionExistsSync } from "../src/coding/importers/codex.js";
import { AntigravityDirectDriver, buildAntigravitySpawnArgs } from "../src/coding/direct-runner/antigravity-direct.js";
import { buildSafeChildEnv } from "../src/coding/direct-runner/codex-direct.js";
import { DirectRunnerManager } from "../src/coding/direct-runner/index.js";
import { discoverCodingHarnesses, runImport } from "../src/coding/importers/index.js";
import { scanPaseoSource, unwrapAntigravityPluginSessionId } from "../src/coding/importers/paseo.js";
import { importPaseoSchedules, scanPaseoSchedules } from "../src/coding/importers/paseo-schedules.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { CodingStore } from "../src/coding/store.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { readThreadConversation } from "../src/fleet/conversation.js";
import { getTransferredPaseoRefs, isPaseoThreadTransferred, listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { FleetSupervisor, settledAsk } from "../src/fleet/supervisor.js";

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

test("paseo.js hydrates Antigravity plugin transcripts, switched-timelines, and rich non-secret runtime metadata", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cutover-paseo-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const paseoHome = path.join(tmp, ".paseo");
  const agyDir = path.join(tmp, ".gemini", "antigravity-cli");
  const repoDir = path.join(tmp, "repo-alpha");
  fs.mkdirSync(repoDir, { recursive: true });

  const convId = "11111111-2222-3333-4444-555555555555";
  const switchedAgentId = "ag_switched_01";
  const agyAgentId = "ag_agy_01";

  writeJson(path.join(paseoHome, "projects", "projects.json"), [
    { projectId: "prj_1", displayName: "Alpha", projectKey: "github.com/acme/alpha", rootPath: repoDir }
  ]);
  writeJson(path.join(paseoHome, "projects", "workspaces.json"), [
    { workspaceId: "ws_1", projectId: "prj_1", cwd: repoDir, branch: "feat/cutover", title: "Cutover WS" }
  ]);

  // 1. Antigravity agent hosted in Paseo with plugin sessionId + rich metadata
  writeJson(path.join(paseoHome, "agents", `${agyAgentId}.json`), {
    id: agyAgentId,
    title: "Antigravity Refactor",
    provider: "antigravity",
    cwd: repoDir,
    workspaceId: "ws_1",
    lastStatus: "idle",
    lastModeId: "accept-edits",
    requiresAttention: true,
    launchEnv: { SECRET_KEY: "sk-proj-SHOULD_BE_DROPPED_1234567890" },
    pendingProviderHandoff: {
      prompt: "Continue refactor using token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
      apiKey: "sk-proj-DROP_THIS_FIELD_1234567890"
    },
    persistence: {
      provider: "antigravity",
      sessionId: `plugin:${JSON.stringify({ data: { conversationId: convId } })}`,
      metadata: { modeId: "accept-edits", thinkingOptionId: "high" }
    },
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:05:00.000Z"
  });

  writeJsonl(
    path.join(agyDir, "brain", convId, ".system_generated", "logs", "transcript.jsonl"),
    [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Migrate Paseo cleanly</USER_REQUEST>", created_at: "2026-12-01T10:01:00.000Z" },
      { step_index: 2, type: "PLANNER_RESPONSE", source: "MODEL", content: "Migration plan ready with key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890", created_at: "2026-12-01T10:02:00.000Z" }
    ]
  );

  // 2. Switched-timeline agent with no provider transcript on disk
  writeJson(path.join(paseoHome, "agents", `${switchedAgentId}.json`), {
    id: switchedAgentId,
    title: "Switched Timeline Agent",
    provider: "claude",
    cwd: repoDir,
    workspaceId: "ws_1",
    lastStatus: "idle",
    persistence: { provider: "claude", sessionId: "claude-missing-on-disk" },
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:10:00.000Z"
  });
  writeJson(path.join(paseoHome, "switched-timelines", `${switchedAgentId}.json`), {
    rows: [
      { id: "r1", timestamp: "2026-12-01T09:01:00.000Z", item: { type: "user_message", text: "Check build with token ghp_1234567890abcdefghijklmnopqrstuvwxyz" } },
      { id: "r2", timestamp: "2026-12-01T09:02:00.000Z", item: { type: "assistant_message", text: "Build is green." } },
      { id: "r3", timestamp: "2026-12-01T09:03:00.000Z", item: { type: "error", message: "Minor lint warning" } }
    ]
  });

  const scan = await scanPaseoSource({
    paseoHome,
    antigravityDir: agyDir,
    codexHome: path.join(tmp, ".codex"),
    claudeHome: path.join(tmp, ".claude"),
    hostNodeId: "local",
    serverId: "srv_local"
  });
  assert.equal(scan.available, true);
  assert.equal(scan.candidates.length, 2);

  const agyCand = scan.candidates.find((c) => c.rawAgentId === agyAgentId);
  assert.ok(agyCand);
  assert.equal(agyCand.metadata.provider, "antigravity");
  assert.equal(agyCand.metadata.modeId, "accept-edits");
  assert.equal(agyCand.metadata.thinkingOptionId, "high");
  assert.equal(agyCand.metadata.lastStatus, "idle");
  assert.equal(agyCand.metadata.requiresAttention, true);
  assert.equal(agyCand.metadata.paseoAgentId, agyAgentId);
  assert.equal(agyCand.metadata.paseoServerId, "srv_local");
  assert.equal(agyCand.metadata.cwd, repoDir);
  assert.ok(agyCand.metadata.nativeHandle.startsWith("plugin:"));
  assert.equal(agyCand.metadata.pendingProviderHandoff.apiKey, undefined);
  assert.ok(!JSON.stringify(agyCand.metadata).includes("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ"));

  const agyLoaded = await agyCand.loadEvents();
  assert.equal(agyLoaded.providerFallback, "antigravity");
  assert.equal(agyLoaded.events.length, 2);
  assert.equal(agyLoaded.events[0].text, "Migrate Paseo cleanly");
  assert.ok(!agyLoaded.events[1].text.includes("sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ"));

  const swCand = scan.candidates.find((c) => c.rawAgentId === switchedAgentId);
  assert.ok(swCand);
  const swLoaded = await swCand.loadEvents();
  assert.equal(swLoaded.events.length, 3);
  assert.equal(swLoaded.events[0].role, "user");
  assert.ok(!swLoaded.events[0].text.includes("ghp_1234567890"));
  assert.equal(swLoaded.events[1].text, "Build is green.");
  assert.equal(swLoaded.events[2].type, "error");
  assert.equal(swLoaded.events[0].sourceEventKey, `paseo:srv_local.${switchedAgentId}:switched:r1`);
});

test("Paseo can recover a compressed Codex tail without granting resume or duplicating it", { skip: !zlib.zstdCompressSync }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-compressed-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessionId = "11111111-1111-7111-8111-111111111111";
  writeJson(path.join(tmp, "agents", "example.json"), {
    id: "example", provider: "codex", persistence: { sessionId }, cwd: tmp
  });
  const row = JSON.stringify({ type: "response_item", payload: {
    type: "message", role: "assistant", content: [{ type: "output_text", text: "Newest answer ✓" }]
  }});
  const dir = path.join(tmp, "sessions");
  fs.mkdirSync(dir);
  const file = path.join(dir, "rollout-2026-12-13T00-00-00-" + sessionId + ".jsonl.zst");
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from("x".repeat(17 * 1024 * 1024) + "\n" + row + "\n")));
  const scan = await scanPaseoSource({ paseoHome: tmp, codexHome: tmp, includeArchived: false });
  const candidate = scan.candidates[0];
  const first = await candidate.loadEvents();
  assert.equal(first.events.at(-1).text, "Newest answer ✓");
  assert.equal(codexSessionExistsSync(tmp, sessionId), false);
  const next = await candidate.loadEvents({ startByteOffset: first.nextByteOffset, expectedInode: first.inode });
  assert.deepEqual(next.events, []);
});

test("paseo-schedules.js scans read-only, maps target chatId, redacts secrets, and imports idempotently", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cutover-sched-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const paseoHome = path.join(tmp, ".paseo");
  const cronJobsPath = path.join(tmp, "data", "cron", "jobs.json");
  const store = new CodingStore({ dataDir: path.join(tmp, "data") });
  t.after(() => store.close());

  const project = store.upsertProject({ name: "alpha", repoSlug: "acme/alpha", rootPath: tmp });
  const chat = store.createChat({
    projectId: project.projectId,
    hostNodeId: "local",
    title: "Target Paseo Agent",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "srv1.agent_target_1" },
    provenance: [{ sourceKind: "paseo", hostNodeId: "local", externalId: "srv1.agent_target_1", role: "primary_writer" }],
    provider: "claude",
    metadata: { paseoAgentId: "agent_target_1", paseoServerId: "srv1" }
  });

  writeJson(path.join(paseoHome, "schedules", "sched_nightly.json"), {
    id: "sched_nightly",
    name: "Nightly Audit",
    prompt: "Run nightly tests using sk-proj-SECRET123456789012345678901234",
    cadence: "every 30m",
    nextRunAt: "2026-12-09T09:00:00.000Z",
    maxRuns: 10,
    target: { serverId: "srv1", agentId: "agent_target_1" },
    apiKey: "should-be-dropped"
  });
  fs.writeFileSync(path.join(paseoHome, "schedules", ".env"), "SECRET=1\n", "utf8");

  const scanned = scanPaseoSchedules(paseoHome);
  assert.equal(scanned.available, true);
  assert.equal(scanned.schedules.length, 1);
  assert.deepEqual(scanned.skippedSecretFiles, [".env"]);
  assert.ok(!scanned.schedules[0].prompt.includes("sk-proj-SECRET"));

  const first = importPaseoSchedules({ paseoHome, cronJobsPath, codingStore: store });
  assert.equal(first.found, 1);
  assert.equal(first.imported, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.jobs[0].id, "paseo-sched:sched_nightly");
  assert.equal(first.jobs[0].chatId, chat.chatId);
  assert.equal(first.jobs[0].input.chatId, chat.chatId);
  assert.equal(first.jobs[0].intervalMs, 30 * 60_000);
  assert.equal(first.jobs[0].maxRuns, 10);
  assert.equal(first.jobs[0].enabled, false, "copying a schedule must not create a second firing owner");
  assert.equal(first.jobs[0].input.sourceNextRunAt, "2026-12-09T09:00:00.000Z");

  // User edits the imported job name on disk; re-run MUST NOT overwrite it!
  const onDisk = JSON.parse(fs.readFileSync(cronJobsPath, "utf8"));
  onDisk.jobs[0].name = "User Customized Nightly Audit";
  fs.writeFileSync(cronJobsPath, JSON.stringify(onDisk, null, 2));

  const second = importPaseoSchedules({ paseoHome, cronJobsPath, codingStore: store });
  assert.equal(second.found, 1);
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 1);
  assert.equal(second.jobs[0].name, "User Customized Nightly Audit");
  const afterSecond = JSON.parse(fs.readFileSync(cronJobsPath, "utf8"));
  assert.equal(afterSecond.jobs[0].name, "User Customized Nightly Audit");
});

test("discoverCodingHarnesses detects Cursor alongside all 6 existing harnesses", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cutover-cursor-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cursorDir = path.join(tmp, ".cursor");
  writeJson(path.join(cursorDir, "cli-config.json"), { version: 1 });
  writeJson(path.join(cursorDir, "chats", "chat1.json"), { id: "c1" });
  fs.mkdirSync(path.join(cursorDir, "projects", "demo"), { recursive: true });

  const discovered = await discoverCodingHarnesses({
    homeDir: tmp,
    env: {},
    isBinaryAvailable: (name) => name === "cursor"
  });
  const byId = Object.fromEntries(discovered.harnesses.map((h) => [h.id, h]));
  assert.ok(byId.cursor);
  assert.equal(byId.cursor.installed, true);
  assert.equal(byId.cursor.authenticated, true);
  assert.equal(byId.cursor.sessionCount, 1);
  assert.equal(byId.cursor.workspaceCount, 1);
});

test("AntigravityDirectDriver builds spawn args, parses NDJSON stream, redacts secrets, and captures --conversation resume", async () => {
  const args = buildAntigravitySpawnArgs({
    sessionId: "conv-123",
    model: "gemini-3-pro",
    effort: "high",
    mode: "accept-edits",
    text: "Ship it"
  });
  assert.deepEqual(args, [
    "--output-format", "stream-json",
    "--conversation", "conv-123",
    "--model", "gemini-3-pro",
    "--effort", "high",
    "--mode", "accept-edits",
    "--print", "Ship it"
  ]);
  const argsNoText = buildAntigravitySpawnArgs({ sessionId: "conv-123" });
  assert.deepEqual(argsNoText, [
    "--output-format", "stream-json",
    "--conversation", "conv-123",
    "--mode", "accept-edits"
  ]);

  const receivedDeltas = [];
  const observedSessions = [];
  let capturedTransportArgs = null;

  const driver = new AntigravityDirectDriver({
    env: { PATH: "/usr/bin", OPENAGI_INTERNAL_SECRET: "must-not-leak" },
    transportFactory: async (opts) => {
      capturedTransportArgs = opts;
      assert.equal(opts.env.OPENAGI_INTERNAL_SECRET, undefined);
      const msgListeners = new Set();
      return {
        send() {},
        onMessage(fn) {
          msgListeners.add(fn);
          queueMicrotask(() => {
            fn({ type: "delta", conversationId: "conv-live-99", delta: { text: "Hello with sk-proj-" } });
            fn({ type: "delta", conversationId: "conv-live-99", delta: { text: "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 done" } });
            fn({ type: "result", conversationId: "conv-live-99", is_error: false });
          });
          return () => msgListeners.delete(fn);
        },
        onError() { return () => {}; },
        onExit() { return () => {}; },
        interrupt() {},
        close() {}
      };
    }
  });

  const res = await driver.runTurn({
    chatId: "chat_0196f000-0000-7000-8000-000000000010",
    cwd: process.cwd(),
    text: "Ship it",
    sessionId: "conv-prev-1",
    model: "gemini-3-pro",
    effort: "high",
    mode: "accept-edits",
    onDelta: (d) => receivedDeltas.push(d.delta),
    onSession: (sid) => observedSessions.push(sid)
  });

  assert.equal(capturedTransportArgs.sessionId, "conv-prev-1");
  assert.equal(res.nativeSessionId, "conv-live-99");
  assert.equal(res.resumeCommand, "agy --conversation conv-live-99");
  assert.deepEqual(observedSessions, ["conv-live-99"]);
  assert.ok(!res.text.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
  assert.ok(!receivedDeltas.join("").includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
  assert.ok(res.text.includes("Hello with "));
  assert.ok(res.text.includes("done"));
});

test("AntigravityDirectDriver parses native agy event-keyed init/step_update/result frames and rejects ERROR results", async () => {
  const deltas = [];
  const sessions = [];
  const driver = new AntigravityDirectDriver({
    env: { PATH: "/usr/bin" },
    transportFactory: async () => ({
      send() {},
      onMessage(fn) {
        queueMicrotask(() => {
          fn({ event: "init", conversation_id: "agy-conv-77", init: { model: "Gemini 4 Carbon (Low)" } });
          fn({ event: "step_update", step_update: { conversation_id: "agy-conv-77", step_index: 0, state: "DONE", step_type: "user_input" } });
          fn({ event: "step_update", step_update: { conversation_id: "agy-conv-77", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "PONG" } });
          fn({ event: "step_update", step_update: { conversation_id: "agy-conv-77", step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "\n" } });
          fn({ event: "result", result: { conversation_id: "agy-conv-77", status: "SUCCESS", response: "PONG\n" } });
        });
        return () => {};
      },
      onError() { return () => {}; },
      onExit() { return () => {}; },
      interrupt() {},
      close() {}
    })
  });

  const ok = await driver.runTurn({
    chatId: "chat_agy_native_1",
    cwd: process.cwd(),
    text: "Reply PONG",
    onDelta: (d) => deltas.push(d.delta),
    onSession: (sid) => sessions.push(sid)
  });
  assert.equal(ok.nativeSessionId, "agy-conv-77");
  assert.equal(ok.resumeCommand, "agy --conversation agy-conv-77");
  assert.equal(ok.text.trim(), "PONG");
  assert.deepEqual(sessions, ["agy-conv-77"]);
  assert.ok(deltas.join("").includes("PONG"));

  const errDriver = new AntigravityDirectDriver({
    env: { PATH: "/usr/bin" },
    transportFactory: async () => ({
      send() {},
      onMessage(fn) {
        queueMicrotask(() => {
          fn({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: "invalid model selection", finished_reason: "error" } });
        });
        return () => {};
      },
      onError() { return () => {}; },
      onExit() { return () => {}; },
      interrupt() {},
      close() {}
    })
  });
  await assert.rejects(
    () => errDriver.runTurn({ chatId: "chat_agy_err_1", cwd: process.cwd(), text: "hi" }),
    /invalid model selection/
  );
});

test("buildSafeChildEnv allows CODEX_LB_API_KEY, PASEO_CPA_TOKEN, CCODEX_HOME, ANTHROPIC_AUTH_TOKEN while blocking host secrets", () => {
  const safe = buildSafeChildEnv({
    PATH: "/usr/bin",
    CODEX_LB_API_KEY: "lb-key-123",
    PASEO_CPA_TOKEN: "cpa-token-123",
    CCODEX_HOME: "/home/dev/.ccodex",
    ANTHROPIC_AUTH_TOKEN: "ant-auth-123",
    CLAUDE_EFFORT: "medium",
    OPENAGI_AUTH_TOKEN: "must-strip",
    OPENAGI_INTERNAL_SECRET: "must-strip"
  });
  assert.equal(safe.CODEX_LB_API_KEY, "lb-key-123");
  assert.equal(safe.PASEO_CPA_TOKEN, "cpa-token-123");
  assert.equal(safe.CCODEX_HOME, "/home/dev/.ccodex");
  assert.equal(safe.ANTHROPIC_AUTH_TOKEN, "ant-auth-123");
  assert.equal(safe.CLAUDE_EFFORT, "medium");
  assert.equal(safe.OPENAGI_AUTH_TOKEN, undefined);
  assert.equal(safe.OPENAGI_INTERNAL_SECRET, undefined);
});

test("Takeover endpoints (single + batch), persistent allowlist, migration-audit, and non-destructive Paseo preservation", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cutover-routes-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, "hub-data");
  const paseoHome = path.join(tmp, ".paseo");
  const claudeHome = path.join(tmp, ".claude");
  const codexHome = path.join(tmp, ".codex");
  const agyDir = path.join(tmp, ".gemini", "antigravity-cli");
  const repoDir = path.join(tmp, "demo-repo");
  const cronJobsPath = path.join(dataDir, "cron", "jobs.json");
  fs.mkdirSync(repoDir, { recursive: true });

  // Seed Paseo with Claude, Codex, Antigravity active agents + 1 archived + 1 schedule
  writeJson(path.join(paseoHome, "projects", "projects.json"), [
    { projectId: "prj_demo", displayName: "Demo", projectKey: "github.com/acme/demo", rootPath: repoDir }
  ]);
  writeJson(path.join(paseoHome, "projects", "workspaces.json"), [
    { workspaceId: "ws_demo", projectId: "prj_demo", cwd: repoDir, branch: "main", title: "Demo Main" }
  ]);
  writeJson(path.join(paseoHome, "agents", "ag_claude.json"), {
    id: "ag_claude",
    title: "Claude Session",
    provider: "claude",
    cwd: repoDir,
    workspaceId: "ws_demo",
    lastStatus: "idle",
    persistence: { provider: "claude", sessionId: "claude-sess-1" },
    pendingProviderHandoff: { prompt: "Follow up on PR checks" },
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:10:00.000Z"
  });
  writeJson(path.join(paseoHome, "agents", "ag_codex.json"), {
    id: "ag_codex",
    title: "Codex Session",
    provider: "codex",
    cwd: repoDir,
    workspaceId: "ws_demo",
    lastStatus: "running",
    persistence: { provider: "codex", sessionId: "codex-tid-1" },
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:12:00.000Z"
  });
  writeJson(path.join(paseoHome, "agents", "ag_agy.json"), {
    id: "ag_agy",
    title: "Antigravity Session",
    provider: "antigravity",
    cwd: repoDir,
    workspaceId: "ws_demo",
    lastStatus: "idle",
    persistence: { provider: "antigravity", sessionId: `plugin:${JSON.stringify({ data: { conversationId: "agy-conv-1" } })}` },
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:15:00.000Z"
  });
  writeJson(path.join(paseoHome, "agents", "ag_archived.json"), {
    id: "ag_archived",
    title: "Archived Session",
    provider: "claude",
    cwd: repoDir,
    workspaceId: "ws_demo",
    archivedAt: "2026-11-01T00:00:00.000Z",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z"
  });
  writeJson(path.join(paseoHome, "schedules", "daily_check.json"), {
    id: "daily_check",
    name: "Daily Repo Check",
    prompt: "Check CI status",
    cadence: "daily",
    target: { serverId: "local", agentId: "ag_claude" }
  });
  writeJsonl(
    path.join(agyDir, "brain", "agy-conv-1", ".system_generated", "logs", "transcript.jsonl"),
    [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Check antigravity", created_at: "2026-12-01T10:14:00.000Z" },
      { step_index: 2, type: "PLANNER_RESPONSE", source: "MODEL", content: "All good.", created_at: "2026-12-01T10:15:00.000Z" }
    ]
  );

  const snapshotBefore = fs.readdirSync(path.join(paseoHome, "agents")).sort();

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const leaseManager = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const directRunner = new DirectRunnerManager({
    store,
    dataDir,
    localHostNodeId: () => "local"
  });
  const writeRouter = new CodingWriteRouter({
    store,
    leaseManager,
    runners: { direct: directRunner.asWriteRunner() }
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
    directRunner,
    dataDir,
    cronJobsPath,
    localHostNodeId: () => "local",
    importerOptions: () => ({
      roots: { paseoHome, claudeHome, codexHome, antigravityDir: agyDir }
    })
  });

  // 1. Run Paseo import
  const imp = await runImport({
    store,
    hostNodeId: "local",
    sources: ["paseo"],
    roots: { paseoHome, claudeHome, codexHome, antigravityDir: agyDir }
  });
  assert.equal(imp.counts.newChats, 4);

  // 2. Audit before takeover
  const auditBefore = await route("GET", "/coding/api/migration-audit", new URL("http://localhost/coding/api/migration-audit"));
  assert.equal(auditBefore.status, 200);
  assert.equal(auditBefore.body.ok, true);
  assert.equal(auditBefore.body.paseo.available, true);
  assert.equal(auditBefore.body.paseo.totalAgents, 4);
  assert.equal(auditBefore.body.paseo.activeAgents, 3);
  assert.equal(auditBefore.body.paseo.runningAgents, 1);
  assert.equal(auditBefore.body.paseo.archivedAgents, 1);
  assert.equal(auditBefore.body.paseo.schedulesCount, 1);
  assert.equal(auditBefore.body.openagi.importedFromPaseo, 4);
  assert.equal(auditBefore.body.openagi.directOwned, 0);
  assert.equal(auditBefore.body.openagi.linkedLive, 3);
  assert.equal(auditBefore.body.openagi.historyOnly, 1);
  assert.equal(auditBefore.body.openagi.chatsWithMessages, 1);
  assert.equal(auditBefore.body.openagi.totalEvents, 2);
  assert.equal(auditBefore.body.deduplication.suppressedPaseoRefs, 0);
  assert.equal(auditBefore.body.untransferredSample.length, 3);

  // 3. Single-chat takeover on Antigravity chat
  const agyChat = store.listAllChats().find((c) => c.metadata?.paseoAgentId === "ag_agy");
  assert.ok(agyChat);
  const singleRes = await route(
    "POST",
    `/coding/api/chats/${agyChat.chatId}/takeover`,
    new URL(`http://localhost/coding/api/chats/${agyChat.chatId}/takeover`),
    async () => ({})
  );
  assert.equal(singleRes.status, 200);
  assert.equal(singleRes.body.ok, true);
  assert.equal(singleRes.body.nativeSessionId, "agy-conv-1");
  assert.equal(singleRes.body.resumeCommand, "agy --conversation agy-conv-1");
  assert.equal(singleRes.body.chat.executionState, "direct_owned");
  assert.equal(singleRes.body.chat.executionBinding.transferredFrom, "paseo");
  assert.equal(singleRes.body.chat.executionBinding.transferredExternalRef, "local.ag_agy");

  // Persistent allowlist file was written with "local"
  const allowlistFile = path.join(dataDir, "coding", "direct-runner-allowlist.json");
  assert.equal(fs.existsSync(allowlistFile), true);
  assert.ok(directRunner.isNodeAllowed("local"));

  // 4. Batch Paseo takeover promotes remaining Claude + Codex chats & imports schedule
  const batchRes = await route(
    "POST",
    "/coding/api/paseo/takeover",
    new URL("http://localhost/coding/api/paseo/takeover"),
    async () => ({ includeSchedules: true, enableDirectRunner: true })
  );
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.body.ok, true);
  assert.equal(batchRes.body.directRunnerEnabled, true);
  assert.equal(batchRes.body.promoted, 1);
  assert.equal(batchRes.body.alreadyDirect, 1);
  assert.equal(batchRes.body.skipped, 1);
  assert.equal(batchRes.body.skippedReasons.source_busy, 1);
  assert.equal(batchRes.body.queuesMigrated, 1);
  assert.equal(batchRes.body.schedules.imported, 1);
  assert.equal(batchRes.body.suppressedPaseoRefs, 2);
  assert.equal(batchRes.body.promotedChatIds.length, 1);
  const activePath = path.join(paseoHome, "agents", "ag_codex.json");
  const active = JSON.parse(fs.readFileSync(activePath, "utf8"));
  writeJson(activePath, { ...active, lastStatus: "idle" });

  // 5. Re-importing Paseo does NOT downgrade direct_owned chats back to linked_live
  await runImport({
    store,
    hostNodeId: "local",
    sources: ["paseo"],
    roots: { paseoHome, claudeHome, codexHome, antigravityDir: agyDir }
  });
  const agyAfterReimport = store.getChat(agyChat.chatId);
  assert.equal(agyAfterReimport.executionState, "direct_owned");
  assert.equal(agyAfterReimport.executionBinding.runner, "direct");

  // 6. Audit after takeover
  const resumed = await route("POST", "/coding/api/paseo/takeover",
    new URL("http://localhost/coding/api/paseo/takeover"), async () => ({}));
  assert.equal(resumed.body.promoted, 1, "only the settled session should move");
  const auditAfter = await route("GET", "/coding/api/migration-audit", new URL("http://localhost/coding/api/migration-audit"));
  assert.equal(auditAfter.status, 200);
  assert.equal(auditAfter.body.openagi.directOwned, 3);
  assert.equal(auditAfter.body.openagi.linkedLive, 0);
  assert.equal(auditAfter.body.openagi.schedulesImported, 1);
  assert.ok(auditAfter.body.openagi.directRunnerAllowedNodes.includes("local"));
  assert.equal(auditAfter.body.deduplication.suppressedPaseoRefs, 3);
  assert.equal(auditAfter.body.deduplication.activeNativeFleetThreads, 3);
  assert.equal(auditAfter.body.untransferredSample.length, 0);
  writeJson(activePath, { ...active, lastStatus: "idle", persistence: { sessionId: "new-session" } });
  const changed = await route("GET", "/coding/api/migration-audit", new URL("http://localhost/coding/api/migration-audit"));
  assert.equal(changed.body.paseo.handoffChecks.verify_handoff, 1);
  assert.equal(changed.body.untransferredSample[0].reason, "verify_handoff");

  // 7. Non-destructive guarantee: ~/.paseo untouched
  assert.deepEqual(fs.readdirSync(path.join(paseoHome, "agents")).sort(), snapshotBefore);
});

test("FleetSupervisor suppresses transferred Paseo duplicates, surfaces native coding:* threads, reads coding conversation, and routes owner replies to CodingChatQueue", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cutover-fleet-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, "hub-data");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const project = store.upsertProject({ name: "openagi", repoSlug: "acme/openagi", rootPath: repoDir });
  const ws = store.upsertWorkspace({ projectId: project.projectId, cwd: repoDir, branch: "feat/native", displayName: "openagi" });
  const transferredChat = store.createChat({
    projectId: project.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Transferred Native Chat",
    executionState: "direct_owned",
    executionBinding: {
      mode: "direct_owned",
      runner: "direct",
      provider: "claude",
      hostNodeId: "local",
      externalRef: "claude-native-1",
      nativeSessionId: "claude-native-1",
      cwd: repoDir,
      resumeCommand: "claude --resume claude-native-1",
      transferredFrom: "paseo",
      transferredExternalRef: "srv1.ag_transferred_1"
    },
    provenance: [
      { sourceKind: "paseo", hostNodeId: "local", externalId: "srv1.ag_transferred_1", role: "primary_writer" },
      { sourceKind: "claude", hostNodeId: "local", externalId: "claude-native-1", role: "native_resume_handle" }
    ],
    provider: "claude",
    branch: "feat/native",
    status: "idle"
  });

  for (let i = 1; i <= 6; i += 1) {
    await store.appendEvent(transferredChat.chatId, {
      type: "message",
      role: i % 2 === 1 ? "user" : "assistant",
      text: `Native message #${i}`,
      ts: new Date(Date.UTC(2026, 11, 1, 10, i, 0)).toISOString()
    });
  }

  // Unit-check deduplication helpers
  const refs = getTransferredPaseoRefs(store);
  assert.equal(refs.externalRefs.has("srv1.ag_transferred_1"), true);
  assert.equal(refs.agentIds.has("ag_transferred_1"), true);
  assert.equal(refs.nativeSessionIds.has("claude:claude-native-1"), true);
  assert.equal(isPaseoThreadTransferred({ kind: "paseo", key: "paseo:srv1.ag_transferred_1", id: "ag_transferred_1", meta: {} }, refs), true);
  assert.equal(isPaseoThreadTransferred({ kind: "paseo", key: "paseo:other.ag_transferred_1", id: "ag_transferred_1", meta: {} }, refs), true);
  assert.equal(isPaseoThreadTransferred({ kind: "paseo", key: "paseo:srv1.ag_other", id: "ag_other", meta: { aliases: ["claude:claude-native-1"] } }, refs), true);
  assert.equal(isPaseoThreadTransferred({ kind: "paseo", key: "paseo:srv1.ag_still_paseo", id: "ag_still_paseo", meta: {} }, refs), false);

  const codingThreads = listCodingFleetThreads(store);
  assert.equal(codingThreads.length, 1);
  assert.equal(codingThreads[0].key, `coding:${transferredChat.chatId}`);
  assert.equal(codingThreads[0].kind, "coding");
  assert.equal(codingThreads[0].lastAgentText, "Native message #6");

  // Verify readThreadConversation handles coding:* with pagination
  const page1 = await readThreadConversation(codingThreads[0], {}, { codingStore: store, limit: 3 });
  assert.equal(page1.messages.length, 3);
  assert.equal(page1.messages[0].text, "Native message #4");
  assert.equal(page1.messages[2].text, "Native message #6");
  assert.equal(page1.hasOlder, true);
  assert.equal(page1.oldestMessageId, "seq:4");

  const page2 = await readThreadConversation(codingThreads[0], {}, { codingStore: store, limit: 3, before: page1.oldestMessageId });
  assert.equal(page2.messages.length, 3);
  assert.equal(page2.messages[0].text, "Native message #1");
  assert.equal(page2.messages[2].text, "Native message #3");
  assert.equal(page2.hasOlder, false);

  // Full FleetSupervisor scan + owner reply routing
  const enqueuedCalls = [];
  const fakeQueue = {
    enqueue(chatId, item) {
      enqueuedCalls.push({ chatId, item });
      return { deduped: false, receipt: { requestId: item.requestId, status: "queued" } };
    },
    drain: async () => {}
  };
  const runtime = {
    codingStore: store,
    codingChatQueue: fakeQueue,
    codingDirectRunner: { status: () => ({ activeTurnChatIds: [] }) }
  };

  const supervisor = new FleetSupervisor({
    dataDir: path.join(tmp, "fleet-data"),
    runtime,
    skip: { bb3: true, github: true },
    config: { paseo: { enabled: true, only: true } },
    deps: {
      listCodexThreads: async () => [],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      listWorkbenchThreads: async () => [],
      listPaseoThreads: async () => [
        {
          key: "paseo:srv1.ag_transferred_1",
          kind: "paseo",
          id: "ag_transferred_1",
          title: "Duplicate Paseo Copy",
          workspace: "openagi",
          repo: "acme/openagi",
          branch: "feat/native",
          agentStatus: "idle",
          live: true,
          lastActivityAt: "2026-12-01T10:06:00.000Z",
          meta: { serverId: "srv1", aliases: ["claude:claude-native-1"] }
        },
        {
          key: "paseo:srv1.ag_still_paseo",
          kind: "paseo",
          id: "ag_still_paseo",
          title: "Still On Paseo",
          workspace: "openagi",
          repo: "acme/openagi",
          branch: "main",
          agentStatus: "idle",
          live: true,
          lastActivityAt: "2026-12-01T10:05:00.000Z",
          meta: { serverId: "srv1", aliases: [] }
        }
      ],
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      run: async () => ({ ok: false, stdout: "", stderr: "" })
    }
  });

  await supervisor.tick("owner-scan");
  assert.equal(supervisor.lastSuppressedPaseoCount, 1);

  const snapshotKeys = (supervisor.getState().snapshot?.threads ?? []).map((th) => th.key);
  assert.ok(snapshotKeys.includes(`coding:${transferredChat.chatId}`), "Native coding:* thread must appear in Fleet snapshot");
  assert.ok(snapshotKeys.includes("paseo:srv1.ag_still_paseo"), "Untransferred Paseo thread must remain in Fleet snapshot");
  assert.ok(!snapshotKeys.includes("paseo:srv1.ag_transferred_1"), "Transferred Paseo duplicate must be suppressed");

  const replyRes = await supervisor.sendOwnerMessage(`coding:${transferredChat.chatId}`, "Continue implementing tests");
  assert.equal(replyRes.delivery.status, "sent");
  assert.equal(replyRes.delivery.route, "coding-send");
  assert.equal(enqueuedCalls.length, 1);
  assert.equal(enqueuedCalls[0].chatId, transferredChat.chatId);
  assert.equal(enqueuedCalls[0].item.text, "Continue implementing tests");
});

test("CodingStore.readEvents tail-first chunked fast path handles 2,500+ line JSONL quickly and paginates accurately", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cutover-tail-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = new CodingStore({ dataDir: tmp });
  t.after(() => store.close());

  const project = store.upsertProject({ name: "large-chat" });
  const chat = store.createChat({ projectId: project.projectId, title: "Large History" });

  // Write 2,500 JSONL events directly (total > 1MB so chunking exercises >1 chunk boundary)
  const totalLines = 2500;
  const pad = "x".repeat(420);
  const lines = [];
  for (let seq = 1; seq <= totalLines; seq += 1) {
    lines.push(JSON.stringify({
      eventId: `evt_${seq}`,
      chatId: chat.chatId,
      seq,
      type: "message",
      role: seq % 2 === 1 ? "user" : "assistant",
      text: `Line ${seq} ${pad}`,
      ts: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString()
    }));
  }
  fs.writeFileSync(store._chatEventsPath(chat.chatId), `${lines.join("\n")}\n`, "utf8");

  const t0 = performance.now();
  const tail = store.readEvents(chat.chatId, { limit: 40 });
  const elapsedMs = performance.now() - t0;

  assert.equal(tail.events.length, 40);
  assert.equal(tail.hasMore, true);
  assert.equal(tail.oldestSeq, 2461);
  assert.equal(tail.newestSeq, 2500);
  assert.equal(tail.events[0].seq, 2461);
  assert.equal(tail.events.at(-1).seq, 2500);
  assert.ok(elapsedMs < 150, `Expected fast tail load, got ${elapsedMs.toFixed(2)}ms`);

  // Paginate backwards via beforeSeq
  const older = store.readEvents(chat.chatId, { beforeSeq: tail.oldestSeq, limit: 40 });
  assert.equal(older.events.length, 40);
  assert.equal(older.hasMore, true);
  assert.equal(older.oldestSeq, 2421);
  assert.equal(older.newestSeq, 2460);

  // Paginate near beginning
  const earliest = store.readEvents(chat.chatId, { beforeSeq: 15, limit: 40 });
  assert.equal(earliest.events.length, 14);
  assert.equal(earliest.hasMore, false);
  assert.equal(earliest.oldestSeq, 1);
  assert.equal(earliest.newestSeq, 14);

  // Forward pagination via afterSeq
  const forward = store.readEvents(chat.chatId, { afterSeq: 2490, limit: 5 });
  assert.equal(forward.events.length, 5);
  assert.equal(forward.hasMore, true);
  assert.equal(forward.oldestSeq, 2491);
  assert.equal(forward.newestSeq, 2495);
});

test("Real-world cutover regressions: unwrap plugin data.sessionId and batched store appends", async (t) => {
  assert.equal(
    unwrapAntigravityPluginSessionId('plugin:{"version":1,"data":{"sessionId":"e8b9db19-dae3-4406-84b6-81df9fff3df8"}}'),
    "e8b9db19-dae3-4406-84b6-81df9fff3df8"
  );
  assert.equal(
    unwrapAntigravityPluginSessionId('plugin:{"sessionId":"top-level-sess-1"}'),
    "top-level-sess-1"
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-batch-reg-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new CodingStore({ dataDir: tmp });
  await store.ready;
  const project = store.upsertProject({ name: "Batch", repoSlug: "acme/batch" });
  const chat = store.createChat({ projectId: project.projectId, title: "Batched", provider: "codex" });
  await store.runInBatch(async () => {
    for (let i = 1; i <= 25; i += 1) {
      await store.appendEvent(chat.chatId, { role: "user", text: `turn ${i}`, sourceEventKey: `b:${i}` }, { dedupe: true });
    }
  });
  const updated = store.getChat(chat.chatId);
  assert.equal(updated.eventCount, 25);
  const page = store.readEvents(chat.chatId, { limit: 10 });
  assert.equal(page.events.length, 10);
  assert.equal(page.hasMore, true);
  assert.equal(page.oldestSeq, 16);
  assert.equal(page.newestSeq, 25);
});

test("listCodingFleetThreads preserves real historical message timestamps over import updatedAt and settledAsk closes stale merged-PR ghosts", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-ghost-pr-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new CodingStore({ dataDir: tmp });
  t.after(() => store.close());

  const project = store.upsertProject({ name: "bb-recorder", repoSlug: "acme/bb-recorder" });
  const oldChat = store.createChat({
    projectId: project.projectId,
    title: "Old Imported Paseo Chat",
    executionState: "direct_owned",
    executionBinding: { transferredFrom: "paseo", transferredAt: "2026-12-08T10:00:00.000Z" }
  });
  await store.appendEvent(oldChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Approve native ARM64 launch test?",
    ts: "2026-10-01T12:00:00.000Z"
  });

  const threads = listCodingFleetThreads(store);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].lastActivityAt, "2026-10-01T12:00:00.000Z", "must use actual historical message timestamp, not import-time updatedAt");

  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  // Stale PR merged >48h ago with no fresh agent reply auto-resolves even if card createdAt is today.
  const ghostReason = settledAsk(
    { id: "fq_ghost", kind: "agent-ask", title: "bb-recorder #295: deploy and run QA?", createdAt: "2026-12-08T10:11:00.000Z", prRef: "acme/bb-recorder#295" },
    {
      thread: { lastAgentAt: "2026-10-03T00:00:00.000Z", lastActivityAt: "2026-10-03T00:00:00.000Z" },
      pr: { ref: "acme/bb-recorder#295", state: "MERGED", mergedAt: "2026-10-02T14:07:01.000Z" },
      now: nowMs
    }
  );
  assert.equal(ghostReason, "#295 merged");

  // Fresh post-merge QA ask (<48h after merge, agent just asked) stays open.
  const freshPostMerge = settledAsk(
    { id: "fq_fresh", kind: "agent-ask", title: "bb-recorder #999: deploy and run QA?", createdAt: "2026-12-08T11:30:00.000Z", agentAskedAt: "2026-12-08T11:25:00.000Z", prRef: "acme/bb-recorder#999" },
    {
      thread: { lastAgentAt: "2026-12-08T11:25:00.000Z", lastActivityAt: "2026-12-08T11:25:00.000Z" },
      pr: { ref: "acme/bb-recorder#999", state: "MERGED", mergedAt: "2026-12-08T11:00:00.000Z" },
      now: nowMs
    }
  );
  assert.equal(freshPostMerge, null);
});
