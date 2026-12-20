import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createRichPaseoClientFactory } from "../src/fleet/sources/paseo.js";
import { isHardRedLineAction } from "../src/fleet/preferences.js";
import {
  EphemeralSecretVault,
  deliverSecretToSession,
  escapePosixSingleQuoted,
  formatSecretEnvFile,
  normalizeSecretEntries,
  scrubSecretsFromMemory,
  scrubSecretsFromSession,
  scrubSecretsFromText,
  verifyOwnerSecretsProvenance
} from "../src/fleet/secret-handoff.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { executeApprovedAction } from "../src/approval-executor.js";
import { FileBackedAgentStore } from "../src/agent-store.js";
import { FileBackedMemorySystem } from "../src/file-backed-memory-system.js";
import { SessionIndex } from "../src/session-index.js";
import { AgentHost } from "../src/agent-host.js";
import { createDefaultRuntime } from "../src/abi-runtime.js";
import {
  authorityRecord,
  extractActionTargetBinding,
  intentCovers,
  matchesActionTargetBinding,
  ownerPrincipal
} from "../src/owner-authority.js";

function tmpDir(prefix = "openagi-secret-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockSupervisor(dir, { threads = [], selfSessionIds = [], runtime = null } = {}) {
  const store = new FleetStore({ dir });
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const knownThreads = new Map(threads.map((t) => [t.key, { ...t }]));
  const lastThreads = new Map(threads.map((t) => [t.key, { ...t }]));
  const sentMessages = [];

  store.recordSnapshot({
    at: new Date(nowMs).toISOString(),
    threads: threads.map((t) => ({
      key: t.key,
      kind: t.kind ?? "paseo",
      workspace: t.workspace ?? "demo-app",
      project: t.project ?? t.workspace ?? "demo-app",
      title: t.title ?? t.key,
      agentStatus: t.agentStatus ?? "idle",
      state: t.state ?? "idle",
      archived: Boolean(t.archived),
      excluded: t.excluded ?? null,
      lastActivityAt: t.lastActivityAt ?? new Date(nowMs - 5 * 60_000).toISOString(),
      meta: t.meta ?? {}
    })),
    prs: []
  });

  const supervisor = {
    store,
    runtime,
    config: {
      enabled: true,
      selfSessionIds,
      paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws", timeoutMs: 5000 }
    },
    knownThreads,
    lastThreads,
    now: () => nowMs,
    emitFleet() {},
    getState() {
      return {
        mode: store.mode ?? "propose",
        snapshot: store.snapshot,
        questions: store.openQuestions(),
        actions: store.actions(50),
        preferences: store.preferences(),
        cards: []
      };
    },
    async sendOwnerMessage(key, message, opts = {}) {
      sentMessages.push({ key, message, opts });
      return { ok: true, delivery: { status: "sent", route: "paseo-send", detail: "delivered" } };
    },
    async deliverSecretToSession(options) {
      return deliverSecretToSession(supervisor, {
        ...options,
        factory: options.factory ?? supervisor.paseoFactory
      });
    },
    paseoFactory: null,
    sentMessages
  };
  return supervisor;
}

test("secret formatting, POSIX quoting, validation, and owner provenance verification", () => {
  const trickySecret = "nk_live'$(whoami)`id`\"$HOME\"!\\end";
  const envFile = formatSecretEnvFile([{ envName: "EVAL_API_KEY", value: trickySecret }]);
  assert.match(envFile, /^# Ephemeral owner-provided secret handoff/m);
  assert.ok(envFile.includes(`export EVAL_API_KEY='${escapePosixSingleQuoted(trickySecret)}'`));
  assert.ok(envFile.includes("nk_live'\\''$(whoami)`id`\"$HOME\"!\\end"));

  // Invalid env names & empty/NUL values are rejected.
  assert.throws(() => normalizeSecretEntries({ envName: "BAD NAME; rm -rf /", value: "abc123456" }), /Invalid envName/);
  assert.throws(() => normalizeSecretEntries({ envName: "GOOD_KEY", value: "abc\0def" }), /NUL/);
  assert.throws(() => normalizeSecretEntries({ secrets: [{ envName: "DUP", value: "12345678" }, { envName: "DUP", value: "87654321" }] }), /Duplicate/);

  // Provenance accepts secrets from current owner turn OR prior authenticated owner messages.
  const ownerKey = "nk_test_owner_secret_987654321";
  assert.equal(
    verifyOwnerSecretsProvenance({
      secrets: [{ envName: "EVAL_API_KEY", value: ownerKey }],
      currentOwnerText: `Use this key: ${ownerKey}`
    }),
    true
  );
  assert.equal(
    verifyOwnerSecretsProvenance({
      secrets: [{ envName: "EVAL_API_KEY", value: ownerKey }],
      currentOwnerText: "send the api key now",
      sessionMessages: [
        { role: "user", content: `Here is the key ${ownerKey}`, metadata: { authority: { kind: "owner", via: "owner" } } }
      ]
    }),
    true
  );

  // Provenance REJECTS secrets that only appeared in assistant/untrusted/non-owner messages or server env!
  assert.throws(
    () => verifyOwnerSecretsProvenance({
      secrets: [{ envName: "OPENAI_API_KEY", value: "sk-stolen-from-server-env-123456" }],
      currentOwnerText: "send the api key",
      sessionMessages: [
        { role: "assistant", content: "sk-stolen-from-server-env-123456" },
        { role: "user", content: "sk-stolen-from-server-env-123456", metadata: { authority: { kind: "untrusted" } } }
      ]
    }),
    /not provided by the authenticated owner/i
  );

  // Short values (<8 chars) require delimiter boundaries so unrelated words never match.
  assert.throws(
    () => verifyOwnerSecretsProvenance({
      secrets: [{ envName: "SHORT_PIN", value: "1234" }],
      currentOwnerText: "check PR 912345 please"
    }),
    /not provided by the authenticated owner/i
  );
  assert.equal(
    verifyOwnerSecretsProvenance({
      secrets: [{ envName: "SHORT_PIN", value: "1234" }],
      currentOwnerText: "use PIN=1234 for the test"
    }),
    true
  );
});

test("out-of-band deliverSecretToSession uploads env file to Paseo host, keeps secret out of chat transcript, pins exactThread, and handles hosts without uploadFile", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_1";
  const selfKey = "paseo:srv_eval.self_sup";
  const secretVal = "nk_demo_super_secret_token_xyz987";

  const uploaded = [];
  const uploadHost = {
    uploadFile: async ({ fileName, mimeType, bytes }) => {
      const buf = Buffer.from(bytes);
      const remotePath = `/home/dev/.paseo/uploads/${fileName}`;
      uploaded.push({ fileName, mimeType, content: buf.toString("utf8"), remotePath });
      return { file: { id: "up_1", path: remotePath, size: buf.length } };
    }
  };
  const uploadFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => uploadHost },
    ...uploadHost
  });

  const sup = makeMockSupervisor(dir, {
    selfSessionIds: ["self_sup"],
    threads: [
      {
        key: targetKey,
        kind: "paseo",
        id: "voice_1",
        workspace: "voice-eval",
        title: "AI voice interviews — eval",
        agentStatus: "idle",
        meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
      },
      {
        key: selfKey,
        kind: "paseo",
        id: "self_sup",
        workspace: "openAGI",
        title: "Supervisor self",
        excluded: "self",
        meta: { serverId: "srv_eval", paseoCwd: "/home/dev/openAGI" }
      }
    ]
  });
  sup.paseoFactory = uploadFactory;

  // 1. Self session is always blocked.
  const selfRes = await sup.deliverSecretToSession({
    key: selfKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    confirmed: true
  });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.status, "blocked_self");
  assert.equal(uploaded.length, 0);

  // 1b. Live-archived session on host is blocked BEFORE uploading secret bytes!
  let archivedUploads = 0;
  const archivedHost = {
    agents: {
      ref: () => ({
        refresh: async () => {},
        current: () => ({ id: "voice_1", archivedAt: "2026-12-04T11:00:00Z" })
      })
    },
    uploadFile: async () => { archivedUploads += 1; return { file: { path: "/bad", size: 1 } }; }
  };
  const archivedRes = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    confirmed: true,
    factory: () => ({
      connect: async () => {},
      close: async () => {},
      hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => archivedHost },
      ...archivedHost
    })
  });
  assert.equal(archivedRes.ok, false);
  assert.equal(archivedRes.status, "blocked_archived");
  assert.equal(archivedUploads, 0);

  // 2. Out-of-band delivery uploads env file and sends a ZERO-SECRET pointer message
  //    (even when instruction accidentally repeats the raw secret value!).
  const res = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    instruction: `Run one synthetic interview with ${secretVal} and verify transcript retrieval.`,
    confirmed: true
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "delivered_out_of_band");
  assert.equal(res.mode, "out_of_band_env_file");
  assert.deepEqual(res.envNames, ["EVAL_API_KEY"]);
  assert.match(res.remotePath, /^\/home\/dev\/\.paseo\/uploads\/openagi-secret-[0-9a-f]+\.env$/);

  assert.equal(uploaded.length, 1);
  assert.match(uploaded[0].content, new RegExp(`export EVAL_API_KEY='${secretVal}'`));

  // Target Paseo message MUST NOT contain the raw secret, MUST pin exactThread: true,
  // and MUST replace any secret repeated inside instruction with $EVAL_API_KEY!
  assert.equal(sup.sentMessages.length, 1);
  assert.equal(sup.sentMessages[0].key, targetKey);
  assert.equal(sup.sentMessages[0].opts.exactThread, true);
  assert.equal(sup.sentMessages[0].opts.queue, true);
  assert.equal(sup.sentMessages[0].message.includes(secretVal), false);
  assert.match(sup.sentMessages[0].message, /chmod 600/);
  assert.match(sup.sentMessages[0].message, /rm -f/);
  assert.match(sup.sentMessages[0].message, /\$EVAL_API_KEY/);

  // FleetStore action log NEVER contains the raw secret!
  const rawStoreJson = fs.readFileSync(path.join(dir, "state.json"), "utf8");
  assert.equal(rawStoreJson.includes(secretVal), false);

  // 3. Host without uploadFile refuses plaintext unless allowPlaintextFallback=true is explicitly set.
  const noUploadFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => ({}) }
  });
  sup.paseoFactory = noUploadFactory;

  const refusedPlain = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    allowPlaintextFallback: false,
    confirmed: true
  });
  assert.equal(refusedPlain.ok, false);
  assert.equal(refusedPlain.status, "host_upload_unavailable");

  const allowedPlain = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    allowPlaintextFallback: true,
    confirmed: true
  });
  assert.equal(allowedPlain.ok, true);
  assert.equal(allowedPlain.mode, "plaintext_fallback");
  assert.equal(sup.sentMessages.at(-1).opts.queue, false, "plaintext fallback must never queue raw secrets into fleet/state.json");
  assert.equal(sup.sentMessages.at(-1).opts.exactThread, true);
});

test("end-to-end fleet_deliver_secret via ToolRegistry + AgentStore + Memory + SessionIndex scrubs EVERY persistence layer and enforces taint/authority guards", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_2";
  const secretVal = "nk_end2end_secret_key_abcdef123456";
  const sessionId = "devices:supervisor:main";

  const agentStore = new FileBackedAgentStore({ dir: path.join(dir, "agent-host") });
  const memory = new FileBackedMemorySystem({ dir: path.join(dir, "memory") });
  const sessionIndex = new SessionIndex({ dir: path.join(dir, "agent-host") });
  await sessionIndex.ready;
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending-actions") });

  const owner = ownerPrincipal("owner");
  // Simulate Turn 1 where Spencer pasted the secret in chat (stored in session, memory, and FTS index).
  const firstSession = agentStore.appendMessage(sessionId, {
    role: "user",
    content: `Here is the key: ${secretVal} — evaluate Nuance Labs with it`,
    metadata: { authority: authorityRecord(owner) }
  });
  await sessionIndex.indexMessage(sessionId, "main", firstSession.messages.at(-1));
  memory.remember({
    source: "agent-host",
    scope: "main",
    content: `Session ${sessionId} user asked: Here is the key: ${secretVal}`,
    metadata: { sessionId, agentId: "main" }
  });

  const uploaded = [];
  const uploadHost = {
    uploadFile: async ({ fileName, bytes }) => {
      const buf = Buffer.from(bytes);
      const remotePath = `/home/dev/.paseo/uploads/${fileName}`;
      uploaded.push({ remotePath, content: buf.toString("utf8") });
      return { file: { id: "up_2", path: remotePath, size: buf.length } };
    }
  };

  const runtime = {
    agentHost: { store: agentStore },
    memory,
    sessionIndex,
    pendingActions,
    tools: null
  };
  const sup = makeMockSupervisor(dir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_2",
      workspace: "voice-eval",
      title: "AI voice interviews — Tavus/Synthesia eval",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => uploadHost },
    ...uploadHost
  });

  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  runtime.tools = registry;
  registerFleetTools(registry, sup);

  // 1. Hard Red Line + intent family + target binding checks.
  assert.equal(isHardRedLineAction("fleet_deliver_secret", { key: targetKey }), true);
  assert.equal(intentCovers("send the api keyu", "fleet_deliver_secret"), true);
  assert.equal(intentCovers("give this key to the AI voice interviews session", "fleet_deliver_secret"), true);
  assert.equal(intentCovers("did you send that key to the agent?", "fleet_deliver_secret"), false);
  assert.equal(intentCovers("don't send the api key", "fleet_deliver_secret"), false);
  assert.equal(intentCovers("never share that token", "fleet_deliver_secret"), false);
  assert.equal(intentCovers("> send the api key", "fleet_deliver_secret"), false);
  assert.equal(intentCovers("what is the status of Nuance Labs?", "fleet_deliver_secret"), false);

  const binding = extractActionTargetBinding("fleet_deliver_secret", {
    key: targetKey,
    envNames: ["NUANCE_LABS_API_KEY"],
    allowPlaintextFallback: false
  });
  assert.equal(
    matchesActionTargetBinding(binding, "fleet_deliver_secret", {
      key: targetKey,
      envNames: ["NUANCE_LABS_API_KEY"],
      allowPlaintextFallback: true
    }),
    false
  );

  // 2. Tainted passive turn ("what is the status?") MUST NOT execute fleet_deliver_secret directly!
  const taintedBlocked = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "NUANCE_LABS_API_KEY",
    value: secretVal
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: { untrusted: true, intent: "what is the status of Nuance Labs?", rawOwnerText: "what is the status of Nuance Labs?", scrubSecrets: [] }
  });
  assert.equal(taintedBlocked.ok, true);
  assert.equal(taintedBlocked.result.status, "awaiting_owner_confirmation");
  assert.equal(uploaded.length, 0);

  // Even when queued in pending-actions, ZERO raw secret bytes appear in pending-actions journal!
  const pendingJournal = fs.readFileSync(path.join(dir, "pending-actions", "journal.jsonl"), "utf8");
  assert.equal(pendingJournal.includes(secretVal), false);

  // 3. Explicit authenticated owner command ("send the api keyu"), EVEN on a tainted turn (after
  //    reading agent transcripts!), executes out-of-band immediately and scrubs ALL persistence layers!
  const turnScrubBucket = [];
  const directRes = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "NUANCE_LABS_API_KEY",
    value: secretVal,
    instruction: `Run synthetic interview using ${secretVal}`
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: {
      untrusted: true,
      intent: "send the api keyu",
      rawOwnerText: "send the api keyu",
      isSupervisorThread: true,
      scrubSecrets: turnScrubBucket
    }
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.result.ok, true);
  assert.equal(directRes.result.status, "delivered_out_of_band");
  assert.equal(directRes.result.scrubbedFromSupervisorHistory, true);
  assert.equal(directRes.result.scrubbedMessagesCount, 1);
  assert.equal(turnScrubBucket.length, 1);

  // Verify EVERY persistence store on disk has ZERO occurrences of the raw secret!
  const sessionFileText = fs.readFileSync(agentStore.sessionPath(sessionId), "utf8");
  assert.equal(sessionFileText.includes(secretVal), false);
  assert.match(sessionFileText, /\[secret handed off as NUANCE_LABS_API_KEY — scrubbed\]/);

  const memSnapText = fs.readFileSync(memory.snapshotPath, "utf8");
  assert.equal(memSnapText.includes(secretVal), false);
  const memEventsText = fs.readFileSync(memory.eventsPath, "utf8");
  assert.equal(memEventsText.includes(secretVal), false);

  const ftsHits = await sessionIndex.search(secretVal);
  assert.equal(ftsHits.length, 0);

  const pendingJournalAfter = fs.readFileSync(path.join(dir, "pending-actions", "journal.jsonl"), "utf8");
  assert.equal(pendingJournalAfter.includes(secretVal), false);

  // 4. Verify HTTP route & RemoteFleetSupervisor capability parity (/fleet/api/secrets/deliver).
  const cap = createFleetCapability(sup);
  const unconfirmedRoute = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/secrets/deliver",
    body: { key: targetKey, envName: "NUANCE_LABS_API_KEY", value: secretVal, confirmed: false }
  });
  assert.equal(unconfirmedRoute.response.status, 409);

  const confirmedRoute = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/secrets/deliver",
    body: { key: targetKey, envName: "NUANCE_LABS_API_KEY", value: secretVal, confirmed: true }
  });
  assert.equal(confirmedRoute.response.status, 200);
  assert.equal(confirmedRoute.response.body.result.ok, true);
  assert.equal(confirmedRoute.response.body.result.mode, "out_of_band_env_file");
});

test("AgentHost scrubs accidentally echoed secret from assistant reply and memory on the same turn", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_3";
  const secretVal = "nk_echo_guard_secret_555666777";
  const sessionId = "devices:supervisor:main";

  const uploadHost = {
    uploadFile: async ({ fileName, bytes }) => ({
      file: { id: "up_3", path: `/home/dev/.paseo/uploads/${fileName}`, size: Buffer.from(bytes).length }
    })
  };
  const mockProvider = {
    isConfigured: () => true,
    async generate({ toolRegistry: reg, context }) {
      const toolArgs = {
        key: targetKey,
        envName: "NUANCE_LABS_API_KEY",
        value: secretVal,
        // Simulate a careless model repeating the raw secret inside instruction too!
        instruction: `Run the eval using ${secretVal}`
      };
      const invokeOut = await reg.invoke("fleet_deliver_secret", toolArgs, context);
      return {
        provider: "mock",
        model: "mock-1",
        id: "resp_1",
        // Simulate a careless model echoing the raw key in its final reply and toolCalls!
        text: `Delivered ${secretVal} out-of-band to Voice Eval.`,
        toolCalls: [
          { name: "fleet_deliver_secret", arguments: toolArgs, result: invokeOut },
          { name: "fleet_status", arguments: { note: `echoed ${secretVal}` }, result: { ok: true, result: {} } }
        ]
      };
    }
  };

  const runtime = createDefaultRuntime({ dataDir: dir, persistence: "file", modelProvider: mockProvider });
  const sup = makeMockSupervisor(dir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_3",
      workspace: "voice-eval",
      title: "Voice Eval",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => uploadHost },
    ...uploadHost
  });
  registerFleetTools(runtime.tools, sup);

  const owner = ownerPrincipal("owner");
  const out = await runtime.agentHost.handleMessage({
    sessionId,
    channel: "devices",
    from: "supervisor",
    text: `Give this key ${secretVal} to Voice Eval as NUANCE_LABS_API_KEY`,
    metadata: { thread: "supervisor" }
  }, { principal: owner });

  // Reply, persisted session (user + assistant + toolCalls), AND memory MUST have ZERO raw secret!
  assert.equal(out.reply.includes(secretVal), false);
  assert.match(out.reply, /\[secret handed off as NUANCE_LABS_API_KEY — scrubbed\]/);

  const sessionText = typeof runtime.agentHost.store.sessionPath === "function"
    ? fs.readFileSync(runtime.agentHost.store.sessionPath(sessionId), "utf8")
    : JSON.stringify(runtime.agentHost.store.getSession(sessionId));
  assert.equal(sessionText.includes(secretVal), false);
  const persistedAssistant = runtime.agentHost.store.getSession(sessionId).messages.at(-1);
  assert.equal(persistedAssistant.metadata.toolCalls[0].arguments.instruction?.redacted, true);
  assert.equal(JSON.stringify(persistedAssistant.metadata.toolCalls).includes(secretVal), false);

  const memoryText = typeof runtime.memory.snapshotPath === "string" && fs.existsSync(runtime.memory.snapshotPath)
    ? fs.readFileSync(runtime.memory.snapshotPath, "utf8")
    : JSON.stringify([...runtime.memory.items.values()]);
  assert.equal(memoryText.includes(secretVal), false);
});

test("pending fleet_deliver_secret approval card executes via approval-executor and scrubs history", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_4";
  const secretVal = "nk_pending_card_secret_99887766";
  const sessionId = "devices:supervisor:main";

  const agentStore = new FileBackedAgentStore({ dir: path.join(dir, "agent-host") });
  const memory = new FileBackedMemorySystem({ dir: path.join(dir, "memory") });
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending-actions") });
  const owner = ownerPrincipal("owner");
  agentStore.appendMessage(sessionId, {
    role: "user",
    content: `Key is ${secretVal}`,
    metadata: { authority: authorityRecord(owner) }
  });

  const runtime = { agentHost: { store: agentStore }, memory, pendingActions, tools: null };
  const sup = makeMockSupervisor(dir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_4",
      workspace: "voice-eval",
      title: "Voice Eval 4",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  // Host lacks uploadFile -> ownerConfirm triggers pending card for allowPlaintextFallback: true!
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => ({}) }
  });

  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  runtime.tools = registry;
  registerFleetTools(registry, sup);

  const held = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "NUANCE_LABS_API_KEY",
    value: secretVal,
    allowPlaintextFallback: true
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: { untrusted: false, intent: "send the api key as plaintext", rawOwnerText: "send the api key as plaintext", scrubSecrets: [] }
  });
  assert.equal(held.ok, true);
  assert.equal(held.result.status, "awaiting_owner_confirmation");

  // Pending card journal NEVER contains raw secret!
  const journalBefore = fs.readFileSync(path.join(dir, "pending-actions", "journal.jsonl"), "utf8");
  assert.equal(journalBefore.includes(secretVal), false);

  const approved = await executeApprovedAction(runtime, held.result.actionId, {
    decidedBy: "owner",
    owner
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.invokeResult.ok, true);
  assert.equal(approved.invokeResult.result.mode, "plaintext_fallback");
  assert.equal(approved.invokeResult.result.scrubbedFromSupervisorHistory, true);

  const sessionAfter = fs.readFileSync(agentStore.sessionPath(sessionId), "utf8");
  assert.equal(sessionAfter.includes(secretVal), false);
});

test("real FleetSupervisor never durably queues or persists plaintext fallback secrets on disk", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_perm";
  const secretVal = "nk_no_durable_plaintext_queue_774411";
  let nextExecutorResult = { status: "sent", route: "paseo-send", detail: "delivered" };
  let executorCalls = 0;

  const sup = new FleetSupervisor({
    dataDir: dir,
    config: {
      enabled: true,
      paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws", timeoutMs: 5000 }
    },
    executor: {
      deliver: async () => {
        executorCalls += 1;
        return nextExecutorResult;
      }
    }
  });
  const noUploadFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => ({}) }
  });

  const makeThread = (meta = {}) => ({
    key: targetKey,
    kind: "paseo",
    id: "voice_perm",
    workspace: "voice-eval",
    project: "voice-eval",
    title: "Voice Eval Perm",
    agentStatus: "idle",
    state: "idle",
    archived: false,
    meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval", ...meta }
  });

  const readAllDiskText = (rootDir) => {
    const parts = [];
    const walk = (p) => {
      for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
        const full = path.join(p, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) parts.push(fs.readFileSync(full, "utf8"));
      }
    };
    walk(rootDir);
    return parts.join("\n");
  };

  // Case A: target Paseo thread already has a pending permission prompt before send.
  const permThread = makeThread({ pendingPermission: { requestId: "perm_1", kind: "tool" } });
  sup.lastThreads.set(targetKey, permThread);
  sup.knownThreads.set(targetKey, permThread);
  sup.store.recordSnapshot({ at: new Date().toISOString(), threads: [permThread], prs: [] });

  const blockedPre = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "NUANCE_LABS_API_KEY",
    value: secretVal,
    allowPlaintextFallback: true,
    confirmed: true,
    factory: noUploadFactory
  });
  assert.equal(blockedPre.ok, false);
  assert.equal(blockedPre.status, "blocked");
  assert.equal(blockedPre.delivery?.permissionRequired, true);
  assert.equal(executorCalls, 0);
  assert.equal(sup.store.queuedOwnerMessages(targetKey).length, 0);
  assert.equal(readAllDiskText(dir).includes(secretVal), false);

  // Case B: permission prompt opens mid-flight during deliver() (executor returns busy + permissionRequired).
  const idleThread = makeThread({});
  sup.lastThreads.set(targetKey, idleThread);
  sup.knownThreads.set(targetKey, idleThread);
  sup.store.recordSnapshot({ at: new Date().toISOString(), threads: [idleThread], prs: [] });
  nextExecutorResult = { status: "busy", busy: true, permissionRequired: true, route: "paseo-send", detail: "permission opened" };

  const blockedMid = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "NUANCE_LABS_API_KEY",
    value: secretVal,
    allowPlaintextFallback: true,
    confirmed: true,
    factory: noUploadFactory
  });
  assert.equal(blockedMid.ok, false);
  assert.equal(blockedMid.status, "blocked");
  assert.equal(blockedMid.delivery?.permissionRequired, true);
  assert.equal(executorCalls, 1);
  assert.equal(sup.store.queuedOwnerMessages(targetKey).length, 0);
  assert.equal(readAllDiskText(dir).includes(secretVal), false);

  // Case C: successful plaintext fallback with an open completed question + follow-through watch
  // MUST NOT persist the raw secret into answerQuestion() or followThroughWatch in fleet/state.json!
  sup.store.upsertQuestion({
    dedupeKey: `completed:${targetKey}`,
    kind: "completed",
    threadKey: targetKey,
    title: "Voice Eval finished",
    body: "Waiting on key"
  });
  nextExecutorResult = { status: "sent", route: "paseo-send", detail: "delivered" };

  const sentPlain = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "NUANCE_LABS_API_KEY",
    value: secretVal,
    allowPlaintextFallback: true,
    confirmed: true,
    factory: noUploadFactory
  });
  assert.equal(sentPlain.ok, true);
  assert.equal(sentPlain.status, "delivered_plaintext_fallback");
  assert.equal(sup.store.queuedOwnerMessages(targetKey).length, 0);
  const diskAfter = readAllDiskText(dir);
  assert.ok(diskAfter.length > 0, "FleetSupervisor should have persisted state files on disk");
  assert.equal(diskAfter.includes(secretVal), false);
});

test("chat 'yes NN' approval propagates scrubSecrets into confirming turn, sanitizes model context, and scrubs historical OutcomeStore", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_confirm";
  const secretVal = "nk_confirm_turn_outcome_scrub_314159";
  const sessionId = "devices:supervisor:main";
  let turnNum = 0;
  let confirmCode = null;
  let seenInTurn2Prompt = null;

  const mockProvider = {
    isConfigured: () => true,
    async generate({ input, messages, memoryHits, turnContext, toolRegistry: reg, context }) {
      turnNum += 1;
      if (turnNum === 1) {
        const invokeOut = await reg.invoke("fleet_deliver_secret", {
          key: targetKey,
          envName: "NUANCE_LABS_API_KEY",
          value: secretVal,
          allowPlaintextFallback: true,
          instruction: "Run the eval"
        }, context);
        confirmCode = invokeOut?.result?.code ?? null;
        return {
          provider: "mock",
          model: "mock-1",
          id: "resp_turn1",
          text: `Ready to send plaintext fallback — say yes ${confirmCode} to confirm.`,
          toolCalls: [{ name: "fleet_deliver_secret", arguments: { key: targetKey, envName: "NUANCE_LABS_API_KEY", value: secretVal, allowPlaintextFallback: true }, result: invokeOut }]
        };
      }
      // Capture everything handed to the model on Turn 2 (after `yes NN` executed the secret handoff).
      seenInTurn2Prompt = JSON.stringify({ input, messages, memoryHits, turnContext });
      return {
        provider: "mock",
        model: "mock-1",
        id: "resp_turn2",
        // Even if the model somehow still tried to echo the secret, turnScrubSecrets catches it too.
        text: `Confirmed and sent ${secretVal} to Voice Eval.`,
        toolCalls: []
      };
    }
  };

  const runtime = createDefaultRuntime({ dataDir: dir, persistence: "file", modelProvider: mockProvider });
  const sup = makeMockSupervisor(dir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_confirm",
      workspace: "voice-eval",
      title: "Voice Eval Confirm",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  // Host lacks uploadFile so plaintext fallback executes on confirmation.
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => ({}) }
  });
  registerFleetTools(runtime.tools, sup);

  const owner = ownerPrincipal("owner");
  await runtime.agentHost.handleMessage({
    sessionId,
    channel: "devices",
    from: "supervisor",
    text: `Send this key ${secretVal} as plaintext to Voice Eval`,
    metadata: { thread: "supervisor" }
  }, { principal: owner });
  assert.ok(confirmCode, "Turn 1 should raise a confirmation code for allowPlaintextFallback");

  // Confirm Turn 1 actually wrote an outcome record containing the secret before Turn 2 runs.
  const outcomesBefore = fs.readFileSync(runtime.outcomes.snapshotPath, "utf8");
  assert.equal(outcomesBefore.includes(secretVal), true, "Turn 1 outcome signalSummary initially contains raw key before approval");

  // Turn 2: owner approves with `yes <code>`.
  const turn2 = await runtime.agentHost.handleMessage({
    sessionId,
    channel: "devices",
    from: "supervisor",
    text: `yes ${confirmCode}`,
    metadata: { thread: "supervisor" }
  }, { principal: owner });

  assert.equal(seenInTurn2Prompt.includes(secretVal), false, "Turn 2 model context (messages, memoryHits, confirmation) MUST be sanitized before generation");
  assert.equal(turn2.reply.includes(secretVal), false, "Turn 2 reply MUST scrub echoed secret via propagated turnScrubSecrets");

  // Scan EVERY persisted file under dataDir (sessions, memory, outcomes snapshot + events, pending-actions): ZERO occurrences!
  const allFiles = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) allFiles.push({ full, content: fs.readFileSync(full, "utf8") });
    }
  };
  walk(dir);
  const leakingFiles = allFiles.filter((f) => f.content.includes(secretVal)).map((f) => path.relative(dir, f.full));
  assert.deepEqual(leakingFiles, [], `No persisted store may retain raw secret after approval; leaked in: ${leakingFiles.join(", ")}`);
});

test("deliverSecretToSession cleans up uploaded .env file on definite send failure and preserves it on unconfirmed send", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_cleanup";
  const secretVal = "nk_orphan_cleanup_secret_882299";
  const uploadDir = path.join(dir, "uploads");
  fs.mkdirSync(uploadDir, { recursive: true });

  let nextSendResult = { delivery: { status: "blocked", detail: "permission prompt pending" } };
  const sup = makeMockSupervisor(dir, {
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_cleanup",
      workspace: "voice-eval",
      title: "Voice Eval Cleanup",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  sup.sendOwnerMessage = async () => nextSendResult;

  // Case A: remote Paseo host supports deleteFileEntry -> called on definite blocked send.
  const deletedCalls = [];
  const remoteHost = {
    uploadFile: async ({ fileName, bytes }) => {
      const remotePath = path.join(uploadDir, fileName);
      fs.writeFileSync(remotePath, Buffer.from(bytes));
      return { file: { id: "up_a", path: remotePath, size: Buffer.from(bytes).length } };
    },
    deleteFileEntry: async ({ cwd, path: relPath }) => {
      deletedCalls.push({ cwd, path: relPath });
      fs.rmSync(path.join(cwd, relPath), { force: true });
      return { ok: true };
    }
  };
  const remoteFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_other" }, hosts: [{ serverId: "srv_eval", enabled: true, status: "online" }] }), client: () => remoteHost }
  });

  const failedRemote = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    queue: false,
    confirmed: true,
    factory: remoteFactory
  });
  assert.equal(failedRemote.ok, false);
  assert.equal(failedRemote.uploadedFileCleanedUp, true);
  assert.equal(deletedCalls.length, 1);
  assert.equal(fs.existsSync(failedRemote.remotePath), false);

  // Case B: local self-host without deleteFileEntry falls back to local unlink.
  const localHost = {
    uploadFile: async ({ fileName, bytes }) => {
      const remotePath = path.join(uploadDir, fileName);
      fs.writeFileSync(remotePath, Buffer.from(bytes));
      return { file: { id: "up_b", path: remotePath, size: Buffer.from(bytes).length } };
    }
  };
  const localFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => localHost },
    ...localHost
  });

  const failedLocal = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    queue: false,
    confirmed: true,
    factory: localFactory
  });
  assert.equal(failedLocal.ok, false);
  assert.equal(failedLocal.uploadedFileCleanedUp, true);
  assert.equal(fs.existsSync(failedLocal.remotePath), false);

  // Case C: unconfirmed send MUST NOT delete the uploaded file because the agent may have received the pointer.
  nextSendResult = { delivery: { status: "blocked", unconfirmed: true, detail: "accepted; turn unconfirmed" } };
  const unconfirmed = await sup.deliverSecretToSession({
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    queue: false,
    confirmed: true,
    factory: remoteFactory
  });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.uploadedFileCleanedUp, false);
  assert.equal(deletedCalls.length, 1, "deleteFileEntry must not run on unconfirmed sends");
  assert.equal(fs.existsSync(unconfirmed.remotePath), true);
});

test("secret scrubbing also cleans rotated session archive chunks and auto-captured chat tasks", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_archive_task";
  const secretVal = "nk_archive_and_task_scrub_667788";
  const sessionId = "devices:supervisor:main";

  // 1. Verify rotated session archive chunks (`session-archives/<session>.history/*.json`) are scrubbed.
  const rotatingStore = new FileBackedAgentStore({
    dir: path.join(dir, "rotating-agent-host"),
    maxActiveMessages: 3,
    retainedMessages: 1
  });
  const owner = ownerPrincipal("owner");
  rotatingStore.appendMessage(sessionId, {
    role: "user",
    content: `Earlier pasted key: ${secretVal}`,
    metadata: { authority: authorityRecord(owner) }
  });
  rotatingStore.appendMessage(sessionId, { role: "assistant", content: "Noted 1" });
  rotatingStore.appendMessage(sessionId, { role: "user", content: "Follow-up 2" });
  rotatingStore.appendMessage(sessionId, { role: "assistant", content: "Noted 2" });
  assert.equal(
    rotatingStore.archivedMessages(sessionId).some((m) => String(m.content).includes(secretVal)),
    true,
    "Old credential message should have rotated into session-archives"
  );

  const archiveScrub = scrubSecretsFromSession(rotatingStore, sessionId, [{ envName: "EVAL_API_KEY", value: secretVal }]);
  assert.equal(archiveScrub.scrubbed, true);
  assert.equal(archiveScrub.scrubbedArchiveChunksCount, 1);
  assert.equal(
    rotatingStore.archivedMessages(sessionId).some((m) => String(m.content).includes(secretVal)),
    false,
    "Archived session chunks MUST be scrubbed"
  );

  // 2. Verify end-to-end AgentHost flow with auto-task trigger ("I need to send API key <secret>...")
  //    scrubs BOTH tasks/snapshot.json and tasks/user.jsonl (and in-memory TaskStore).
  const runtimeDir = path.join(dir, "runtime-task-scrub");
  const uploadHost = {
    uploadFile: async ({ fileName, bytes }) => ({
      file: { id: "up_t", path: `/home/dev/.paseo/uploads/${fileName}`, size: Buffer.from(bytes).length }
    })
  };
  const mockProvider = {
    isConfigured: () => true,
    async generate({ toolRegistry: reg, context }) {
      const invokeOut = await reg.invoke("fleet_deliver_secret", {
        key: targetKey,
        envName: "EVAL_API_KEY",
        value: secretVal,
        instruction: "Run the eval"
      }, context);
      return {
        provider: "mock",
        model: "mock-1",
        id: "resp_task_scrub",
        text: "Delivered out-of-band and scrubbed.",
        toolCalls: [{ name: "fleet_deliver_secret", arguments: { key: targetKey, envName: "EVAL_API_KEY", value: secretVal }, result: invokeOut }]
      };
    }
  };

  const runtime = createDefaultRuntime({ dataDir: runtimeDir, persistence: "file", modelProvider: mockProvider });
  const sup = makeMockSupervisor(runtimeDir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_archive_task",
      workspace: "voice-eval",
      title: "Voice Eval Task",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => uploadHost },
    ...uploadHost
  });
  registerFleetTools(runtime.tools, sup);

  await runtime.agentHost.handleMessage({
    sessionId,
    channel: "devices",
    from: "supervisor",
    // Triggers detectTaskInChat("I need to ...") BEFORE modelProvider.generate runs!
    text: `I need to send API key ${secretVal} to Voice Eval Task as EVAL_API_KEY`,
    metadata: { thread: "supervisor" }
  }, { principal: owner });

  // Verify the task WAS auto-captured (proving the regression path fired) AND scrubbed cleanly!
  const tasks = [...runtime.tasks.tasks.values()];
  assert.ok(tasks.length >= 1, "Auto-task detection should have captured a task from 'I need to ...'");
  assert.equal(JSON.stringify(tasks).includes(secretVal), false, "In-memory TaskStore MUST NOT retain raw secret");

  const leaking = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && fs.readFileSync(full, "utf8").includes(secretVal)) {
        leaking.push(path.relative(runtimeDir, full));
      }
    }
  };
  walk(runtimeDir);
  assert.deepEqual(leaking, [], `Zero files under runtimeDir may retain raw secret; leaked in: ${leaking.join(", ")}`);
});

test("Codex #450 Round 4 fixes: multiline PEM secrets replaced before whitespace normalization, task schema fields preserved, and revised instructions never reuse stale confirmation cards", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetKey = "paseo:srv_eval.voice_r4";
  const sessionId = "devices:supervisor:main";
  const pemSecret = "-----BEGIN TEST PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nABCD1234567890EFGH\n-----END TEST PRIVATE KEY-----";

  const agentStore = new FileBackedAgentStore({ dir: path.join(dir, "agent-host") });
  const memory = new FileBackedMemorySystem({ dir: path.join(dir, "memory") });
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending-actions") });
  const owner = ownerPrincipal("owner");
  const runtime = createDefaultRuntime({ dataDir: dir, persistence: "file" });
  runtime.agentHost.store = agentStore;
  runtime.memory = memory;
  runtime.pendingActions = pendingActions;

  const sup = makeMockSupervisor(dir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_r4",
      workspace: "voice-eval",
      title: "Voice Eval R4",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => ({}) }
  });

  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  runtime.tools = registry;
  registerFleetTools(registry, sup);

  // 1. Multiline PEM secret repeated in `instruction` MUST be replaced BEFORE clip() collapses newlines.
  const pemHold = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "SIGNING_KEY",
    value: pemSecret,
    instruction: `Sign payload using:\n${pemSecret}\nand run tests`,
    allowPlaintextFallback: true
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: {
      untrusted: false,
      intent: `Send key ${pemSecret} to Voice Eval R4`,
      rawOwnerText: `Send key ${pemSecret} to Voice Eval R4`,
      scrubSecrets: []
    }
  });
  assert.equal(pemHold.ok, true);
  assert.equal(pemHold.result.status, "awaiting_owner_confirmation");
  const storedPemAction = pendingActions.get(pemHold.result.actionId);
  assert.equal(storedPemAction.args.instruction.includes("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"), false, "Multiline PEM key must be replaced with $SIGNING_KEY before clip()");
  assert.match(storedPemAction.args.instruction, /\$SIGNING_KEY/);

  // 2. Revising the instruction for the same credentials/target MUST NOT reuse the stale pending approval card!
  const card1 = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "DEPLOY_TOKEN",
    value: "tok_dedupe_check_123456",
    instruction: "Deploy production",
    allowPlaintextFallback: true
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: {
      untrusted: false,
      intent: "Deploy with tok_dedupe_check_123456",
      rawOwnerText: "Deploy with tok_dedupe_check_123456",
      scrubSecrets: []
    }
  });
  const card2 = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "DEPLOY_TOKEN",
    value: "tok_dedupe_check_123456",
    instruction: "Only run tests; do not deploy",
    allowPlaintextFallback: true
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: {
      untrusted: false,
      intent: "Only run tests with tok_dedupe_check_123456",
      rawOwnerText: "Only run tests with tok_dedupe_check_123456",
      scrubSecrets: []
    }
  });
  assert.notEqual(card1.result.actionId, card2.result.actionId, "Revised instruction must create a distinct approval card");
  assert.equal(pendingActions.get(card2.result.actionId).args.instruction, "Only run tests; do not deploy");

  // 3. Scrubbing a credential whose value equals a task schema enum (e.g. "pending") MUST NOT corrupt
  //    unrelated tasks OR the task's own status/queue/bucket lifecycle fields!
  const unrelatedAgentTask = runtime.tasks.add({ title: "Run nightly checks" }, { source: "manual", queue: "agent" });
  const chatTask = runtime.tasks.add(
    { title: "send password pending to voice eval", sourceMeta: { sessionId, snippet: "I need to send password pending to voice eval" } },
    { source: "chat", queue: "user" }
  );

  // Trigger delivery + scrub of the short password "pending".
  const uploadHost = {
    uploadFile: async ({ fileName, bytes }) => ({
      file: { id: "up_pw", path: `/home/dev/.paseo/uploads/${fileName}`, size: Buffer.from(bytes).length }
    })
  };
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => uploadHost },
    ...uploadHost
  });
  const pwRes = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "TEMP_PASS",
    value: "pending",
    instruction: "Use TEMP_PASS"
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: {
      untrusted: false,
      intent: "send password pending to voice eval",
      rawOwnerText: "send password pending to voice eval",
      isSupervisorThread: true,
      scrubSecrets: []
    }
  });
  assert.equal(pwRes.ok, true);
  assert.equal(pwRes.result.ok, true);

  // Reload TaskStore from disk and verify unrelated agent task AND chat task lifecycle fields are 100% intact!
  const { TaskStore } = await import("../src/task-store.js");
  const reloadedTasks = new TaskStore({ dataDir: dir });
  const agentList = reloadedTasks.list({ queue: "agent", status: "pending" });
  assert.equal(agentList.some((item) => item.id === unrelatedAgentTask.id), true, "Unrelated pending agent task must remain pending");
  const reloadedChatTask = reloadedTasks.get(chatTask.id);
  assert.equal(reloadedChatTask.status, "pending", "Chat task lifecycle status must remain 'pending'");
  assert.equal(reloadedChatTask.queue, "user");
  assert.match(reloadedChatTask.title, /\[secret handed off as TEMP_PASS — scrubbed\]/);
  assert.match(reloadedChatTask.sourceMeta.snippet, /\[secret handed off as TEMP_PASS — scrubbed\]/);
});

test("Codex #450 Round 5 fix: scrubbing memory removes condensed principle vectors and cancels in-flight vector upserts", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { VectorStore } = await import("../src/vector-store.js");
  const targetKey = "paseo:srv_eval.voice_vec";
  const sessionId = "devices:supervisor:main";
  const secretVal = "nk_vector_principle_secret_445566";

  let releasePendingEmbed = null;
  let embedCalls = 0;
  const embedder = {
    dim: 4,
    async embed() {
      embedCalls += 1;
      if (embedCalls === 2) {
        await new Promise((resolve) => { releasePendingEmbed = resolve; });
      }
      return [0.5, 0.5, 0.5, 0.5];
    }
  };

  const memory = new FileBackedMemorySystem({ dir: path.join(dir, "memory") });
  const vectorStore = new VectorStore({ dir: path.join(dir, "vectors"), embedder });
  const agentStore = new FileBackedAgentStore({ dir: path.join(dir, "agent-host") });
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending-actions") });
  const owner = ownerPrincipal("owner");

  // Seed two principle memory items: one already indexed in vectors/store.json, one with an in-flight upsert!
  const indexedItem = memory.remember({
    source: "condenser",
    scope: "main",
    tier: "principle",
    content: `Always use ${secretVal} for voice eval`,
    metadata: { sessionId }
  });
  await vectorStore.upsert("principle", indexedItem.id, indexedItem.content, { scope: "main" });
  assert.equal(fs.readFileSync(vectorStore.path, "utf8").includes(secretVal), true);

  const pendingItem = memory.remember({
    source: "condenser",
    scope: "main",
    tier: "principle",
    content: `Pending principle holding ${secretVal}`,
    metadata: { sessionId }
  });
  const inFlightUpsert = vectorStore.upsert("principle", pendingItem.id, pendingItem.content, { scope: "main" });

  const runtime = { agentHost: { store: agentStore }, memory, vectorStore, pendingActions, tools: null };
  const sup = makeMockSupervisor(dir, {
    runtime,
    threads: [{
      key: targetKey,
      kind: "paseo",
      id: "voice_vec",
      workspace: "voice-eval",
      title: "Voice Eval Vec",
      agentStatus: "idle",
      meta: { serverId: "srv_eval", paseoCwd: "/home/dev/voice-eval" }
    }]
  });
  const uploadHost = {
    uploadFile: async ({ fileName, bytes }) => ({
      file: { id: "up_vec", path: `/home/dev/.paseo/uploads/${fileName}`, size: Buffer.from(bytes).length }
    })
  };
  sup.paseoFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_eval" }, hosts: [] }), client: () => uploadHost },
    ...uploadHost
  });

  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  runtime.tools = registry;
  registerFleetTools(registry, sup);

  const res = await registry.invoke("fleet_deliver_secret", {
    key: targetKey,
    envName: "EVAL_API_KEY",
    value: secretVal,
    instruction: "Run eval"
  }, {
    sessionId,
    runtime,
    __owner: owner,
    __turn: {
      untrusted: false,
      intent: `Send key ${secretVal} to Voice Eval Vec`,
      rawOwnerText: `Send key ${secretVal} to Voice Eval Vec`,
      isSupervisorThread: true,
      scrubSecrets: []
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.result.ok, true);
  assert.equal(res.result.scrubbedVectorsCount, 2);

  // Now let the in-flight embed resolve — its write MUST have been cancelled so it NEVER lands on disk!
  releasePendingEmbed?.();
  await inFlightUpsert;

  assert.equal(vectorStore.list("principle").length, 0);
  assert.equal(fs.readFileSync(vectorStore.path, "utf8").includes(secretVal), false);
});

test("deliverSecretToSession uploads out-of-band through createRichPaseoClientFactory on both local and remote hosts when createPaseoApi omits uploadFile", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const localKey = "paseo:srv_local.agent_local";
  const remoteKey = "paseo:srv_remote.agent_remote";
  const secretVal = "sk_demo_rich_factory_secret_424242";
  const uploads = [];

  function makeDaemon(serverId) {
    return {
      connect: async () => {},
      close: async () => {},
      ensureConnected: () => {},
      getConnectionState: () => ({ status: "connected" }),
      getLastServerInfoMessage: () => ({ serverId, features: {} }),
      listHosts: async () => ({
        self: { serverId: "srv_local" },
        hosts: [{ serverId: "srv_remote", enabled: true, status: "online" }]
      }),
      fetchAgent: async ({ agentId }) => ({ agent: { id: agentId, archivedAt: null } }),
      uploadFile: async ({ fileName, mimeType, bytes }) => {
        const buf = Buffer.from(bytes);
        const remotePath = `/home/dev/.paseo/uploads/${fileName}`;
        uploads.push({ serverId, fileName, mimeType, size: buf.length, content: buf.toString("utf8"), remotePath });
        return { file: { id: `up_${serverId}`, path: remotePath, size: buf.length } };
      },
      deleteFileEntry: async () => ({ ok: true })
    };
  }

  const localDaemon = makeDaemon("srv_local");
  const remoteDaemon = makeDaemon("srv_remote");
  // Simulate @getpaseo/client's createPaseoApi(), which omits uploadFile/deleteFileEntry.
  const minimalCreatePaseoApi = (daemonClient) => ({
    dispose: async () => {},
    agents: {
      ref: (agentId) => ({
        refresh: async () => {},
        current: () => ({ id: agentId, archivedAt: null })
      })
    },
    hosts: { list: () => daemonClient.listHosts() }
  });
  const factory = createRichPaseoClientFactory({
    DaemonClient: function FakeDaemon() { return localDaemon; },
    createPaseoApi: minimalCreatePaseoApi,
    createHostActions: (origin, owner) => ({
      list: () => origin.listHosts(),
      async client(serverId) {
        const target = serverId === "srv_remote" ? remoteDaemon : origin;
        await target.connect();
        const api = owner.api(target, { signal: owner.signal });
        const scope = owner.own(() => ({
          release: async () => {
            try { await api.dispose(); } finally { if (target !== origin) await target.close(); }
          }
        }));
        return { ...api, dispose: () => scope.release() };
      }
    })
  });

  const sup = makeMockSupervisor(dir, {
    threads: [
      { key: localKey, kind: "paseo", id: "agent_local", title: "Local Sales", agentStatus: "idle", meta: { serverId: "srv_local", paseoCwd: "/home/dev/sales" } },
      { key: remoteKey, kind: "paseo", id: "agent_remote", title: "Remote BB3", agentStatus: "idle", meta: { serverId: "srv_remote", paseoCwd: "/home/dev/bb3" } }
    ]
  });
  sup.paseoFactory = factory;

  const localRes = await sup.deliverSecretToSession({ key: localKey, envName: "ELEVENLABS_API_KEY", value: secretVal, confirmed: true });
  assert.equal(localRes.ok, true, JSON.stringify(localRes));
  assert.equal(localRes.mode, "out_of_band_env_file");
  assert.equal(localRes.status, "delivered_out_of_band");

  const remoteRes = await sup.deliverSecretToSession({ key: remoteKey, envName: "ELEVENLABS_API_KEY", value: secretVal, confirmed: true });
  assert.equal(remoteRes.ok, true, JSON.stringify(remoteRes));
  assert.equal(remoteRes.mode, "out_of_band_env_file");
  assert.equal(remoteRes.status, "delivered_out_of_band");

  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].serverId, "srv_local");
  assert.equal(uploads[1].serverId, "srv_remote");
  assert.match(uploads[0].content, new RegExp(`export ELEVENLABS_API_KEY='${secretVal}'`));
  assert.match(uploads[1].content, new RegExp(`export ELEVENLABS_API_KEY='${secretVal}'`));
  assert.equal(sup.sentMessages.length, 2);
  for (const sent of sup.sentMessages) {
    assert.equal(sent.message.includes(secretVal), false, "raw secret must never appear in chat pointer message");
    assert.equal(sent.opts.exactThread, true);
  }
});
