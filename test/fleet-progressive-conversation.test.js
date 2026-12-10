import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  antigravityConversation,
  boundConversation,
  clearLinkedTranscriptCache,
  readThreadConversation
} from "../src/fleet/conversation.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { listWorkbenchThreads } from "../src/fleet/sources/workbench.js";
import { WorkbenchClient, WorkbenchError } from "../src/integrations/workbench-client.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { CodingStore } from "../src/coding/store.js";

const at = "2026-12-08T08:00:00.000Z";

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

test("boundConversation supports progressive pagination (limit, before, hasOlder, oldestMessageId, totalCount)", () => {
  const messages = Array.from({ length: 100 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    text: `Message ${i}`,
    at: new Date(Date.parse(at) + i * 1000).toISOString()
  }));

  // Default call stays backwards-compatible at 80 messages with pagination metadata.
  const def = boundConversation(messages);
  assert.equal(def.messages.length, 80);
  assert.equal(def.messages[0].text, "Message 20");
  assert.equal(def.messages.at(-1).text, "Message 99");
  assert.equal(def.hasOlder, true);
  assert.equal(def.truncated, true);
  assert.equal(def.oldestMessageId, def.messages[0].id);
  assert.equal(def.totalCount, 100);
  assert.equal(def.unavailableReason, null);

  // Page 1: newest 30 messages (70..99).
  const page1 = boundConversation(messages, false, null, { limit: 30 });
  assert.equal(page1.messages.length, 30);
  assert.equal(page1.messages[0].text, "Message 70");
  assert.equal(page1.messages.at(-1).text, "Message 99");
  assert.equal(page1.hasOlder, true);
  assert.equal(page1.truncated, true);
  assert.equal(page1.oldestMessageId, page1.messages[0].id);
  assert.equal(page1.totalCount, 100);

  // Page 2: 30 messages strictly before page1.oldestMessageId (40..69).
  const page2 = boundConversation(messages, false, null, { limit: 30, before: page1.oldestMessageId });
  assert.equal(page2.messages.length, 30);
  assert.equal(page2.messages[0].text, "Message 40");
  assert.equal(page2.messages.at(-1).text, "Message 69");
  assert.equal(page2.hasOlder, true);
  assert.equal(page2.truncated, true);
  assert.equal(page2.oldestMessageId, page2.messages[0].id);
  assert.equal(page2.totalCount, 100);

  // Page 3: 30 messages (10..39).
  const page3 = boundConversation(messages, false, null, { limit: 30, before: page2.oldestMessageId });
  assert.equal(page3.messages.length, 30);
  assert.equal(page3.messages[0].text, "Message 10");
  assert.equal(page3.messages.at(-1).text, "Message 39");
  assert.equal(page3.hasOlder, true);
  assert.equal(page3.oldestMessageId, page3.messages[0].id);

  // Page 4 (final): remaining 10 messages (0..9), hasOlder=false, truncated=false.
  const page4 = boundConversation(messages, false, null, { limit: 30, before: page3.oldestMessageId });
  assert.equal(page4.messages.length, 10);
  assert.equal(page4.messages[0].text, "Message 0");
  assert.equal(page4.messages.at(-1).text, "Message 9");
  assert.equal(page4.hasOlder, false);
  assert.equal(page4.truncated, false);
  assert.equal(page4.oldestMessageId, page4.messages[0].id);
  assert.equal(page4.totalCount, 100);

  // Walking past the oldest message returns empty cleanly without looping.
  const pastEnd = boundConversation(messages, false, null, { limit: 30, before: page4.oldestMessageId });
  assert.deepEqual(pastEnd.messages, []);
  assert.equal(pastEnd.hasOlder, false);
  assert.equal(pastEnd.oldestMessageId, null);
  assert.equal(pastEnd.totalCount, 100);

  // Unknown cursor returns empty cleanly without looping.
  const unknown = boundConversation(messages, false, null, { limit: 30, before: "nonexistent-id" });
  assert.deepEqual(unknown.messages, []);
  assert.equal(unknown.hasOlder, false);
  assert.equal(unknown.oldestMessageId, null);
  assert.equal(unknown.totalCount, 100);

  // Limit clamping 1..200.
  const clampedHigh = boundConversation(
    Array.from({ length: 250 }, (_, i) => ({ role: "user", text: `M${i}`, at })),
    false,
    null,
    { limit: 999 }
  );
  assert.equal(clampedHigh.messages.length, 200);
  assert.equal(clampedHigh.hasOlder, true);
  assert.equal(clampedHigh.totalCount, 250);

  const clampedLow = boundConversation(messages, false, null, { limit: 0 });
  assert.equal(clampedLow.messages.length, 1);
  assert.equal(clampedLow.messages[0].text, "Message 99");
});

test("GET /fleet/api/threads/:key and RemoteFleetSupervisor forward limit and before pagination params", async () => {
  const messages = Array.from({ length: 65 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    text: `Turn ${i}`,
    at: new Date(Date.parse(at) + i * 1000).toISOString()
  }));
  const seenOpts = [];
  const localSupervisor = {
    getState: () => ({ mode: "observe", enabled: true, snapshot: { threads: [] }, questions: [], actions: [], settings: {} }),
    threadDetail: async (key) => (key === "paseo:local.agent-1" ? { key, title: "Probe" } : null),
    threadConversation: async (key, opts) => {
      seenOpts.push({ key, opts });
      return boundConversation(messages, false, null, opts);
    }
  };

  // Direct route call with limit & before.
  const route = createFleetRoute({ supervisor: localSupervisor });
  const r1 = await route(
    "GET",
    "/fleet/api/threads/paseo:local.agent-1",
    new URL("http://localhost/fleet/api/threads/paseo:local.agent-1?limit=25"),
    async () => ({})
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.body.thread.conversation.messages.length, 25);
  assert.equal(r1.body.thread.conversation.messages[0].text, "Turn 40");
  assert.equal(r1.body.thread.conversation.hasOlder, true);
  assert.equal(r1.body.thread.conversation.totalCount, 65);

  const cursor = r1.body.thread.conversation.oldestMessageId;
  const r2 = await route(
    "GET",
    "/fleet/api/threads/paseo:local.agent-1",
    new URL(`http://localhost/fleet/api/threads/paseo:local.agent-1?limit=25&before=${encodeURIComponent(cursor)}`),
    async () => ({})
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.body.thread.conversation.messages.length, 25);
  assert.equal(r2.body.thread.conversation.messages[0].text, "Turn 15");
  assert.equal(r2.body.thread.conversation.messages.at(-1).text, "Turn 39");
  assert.equal(r2.body.thread.conversation.hasOlder, true);

  // Through RemoteFleetSupervisor + createFleetCapability proxy.
  const capability = createFleetCapability(localSupervisor);
  const runtime = {
    nodeCapabilities: {
      dispatch: async (_nodeId, _cap, op, payload) => capability.invoke(op, payload)
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "mac-1" });
  const remoteRoute = createFleetRoute({ supervisor: remote });
  const rr1 = await remoteRoute(
    "GET",
    "/fleet/api/threads/paseo:local.agent-1",
    new URL(`http://localhost/fleet/api/threads/paseo:local.agent-1?limit=20&before=${encodeURIComponent(r2.body.thread.conversation.oldestMessageId)}`),
    async () => ({})
  );
  assert.equal(rr1.status, 200);
  assert.equal(rr1.body.thread.conversation.messages.length, 15);
  assert.equal(rr1.body.thread.conversation.messages[0].text, "Turn 0");
  assert.equal(rr1.body.thread.conversation.hasOlder, false);
  assert.equal(rr1.body.thread.conversation.totalCount, 65);
});

test("Antigravity linked transcript parsing supports plugin:-wrapped Paseo aliases and caches lookups", async (t) => {
  clearLinkedTranscriptCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-agy-conv-"));
  t.after(() => {
    clearLinkedTranscriptCache();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const convId = "aaaaaaaa-1111-4222-8333-444444444444";
  const logsDir = path.join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, "transcript.jsonl");

  const secret = "ghp_" + "9".repeat(40);
  const rows = [
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-08T07:00:00Z", content: "System bootstrap" },
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-08T07:01:00Z", content: "<USER_REQUEST>\nRun openagi supervisor probe\n</USER_REQUEST>" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-08T07:01:05Z", thinking: "internal thought", tool_calls: [{ name: "run_command" }] },
    { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-08T07:01:06Z", content: "raw tool stdout" },
    { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-08T07:01:10Z", content: `Probe complete! Token ${secret} redacted.` },
    { step_index: 5, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-08T07:02:00Z", content: "[OpenAGI supervisor] automated ping" },
    { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-08T07:03:00Z", content: "<USER_REQUEST>\nCheck the second host too\n</USER_REQUEST>" },
    { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-08T07:03:15Z", content: "Second host is healthy." }
  ];
  fs.writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  // Direct parser test.
  const parsed = antigravityConversation(fs.readFileSync(transcriptPath, "utf8"));
  assert.deepEqual(parsed.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(parsed[0].text, "Run openagi supervisor probe");
  assert.ok(!parsed[1].text.includes(secret), "secrets must be redacted");
  assert.equal(parsed[2].text, "Check the second host too");
  assert.equal(parsed[3].text, "Second host is healthy.");
  assert.ok(!JSON.stringify(parsed).includes("raw tool stdout"));
  assert.ok(!JSON.stringify(parsed).includes("System bootstrap"));

  // Paseo-hosted Antigravity session with plugin: JSON-wrapped alias and only 1 preview snippet in meta.conversation.
  const pluginAlias = `antigravity:plugin:${JSON.stringify({ data: { conversationId: convId } })}`;
  const paseoThread = {
    key: "paseo:local.agy-probe",
    kind: "paseo",
    id: "agy-probe",
    meta: {
      provider: "antigravity",
      aliases: [pluginAlias],
      conversation: [{ role: "assistant", text: "Only 1 preview snippet", at }]
    }
  };

  const page1 = await readThreadConversation(paseoThread, { paths: { home } }, { limit: 2 });
  assert.equal(page1.messages.length, 2);
  assert.equal(page1.messages[0].text, "Check the second host too");
  assert.equal(page1.messages[1].text, "Second host is healthy.");
  assert.equal(page1.hasOlder, true);
  assert.equal(page1.totalCount, 4);

  const page2 = await readThreadConversation(paseoThread, { paths: { home } }, { limit: 2, before: page1.oldestMessageId });
  assert.equal(page2.messages.length, 2);
  assert.equal(page2.messages[0].text, "Run openagi supervisor probe");
  assert.equal(page2.hasOlder, false);
  assert.equal(page2.totalCount, 4);

  // Bare plugin: alias without antigravity: prefix also resolves.
  const barePluginThread = {
    key: "paseo:local.agy-bare",
    kind: "paseo",
    id: "agy-bare",
    meta: {
      provider: "antigravity",
      aliases: [`plugin:${JSON.stringify({ data: { conversationId: convId } })}`],
      conversation: []
    }
  };
  const bareRes = await readThreadConversation(barePluginThread, { paths: { home } });
  assert.equal(bareRes.messages.length, 4);
  assert.equal(bareRes.messages[0].text, "Run openagi supervisor probe");

  // Direct antigravity thread kind also resolves its brain transcript.
  const agyThread = { kind: "antigravity", id: convId, key: `antigravity:${convId}`, meta: {} };
  const agyRes = await readThreadConversation(agyThread, { paths: { home } });
  assert.equal(agyRes.messages.length, 4);
});

test("findLinkedTranscript caches Codex and Claude session directory walks in memory", async (t) => {
  clearLinkedTranscriptCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-linked-cache-"));
  t.after(() => {
    clearLinkedTranscriptCache();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const codexId = "019a1111-2222-7333-8444-555555555555";
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "08");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-12-08T08-00-00-${codexId}.jsonl`),
    JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "user_message", message: "Cached codex hello" } }) + "\n"
  );

  const claudeId = "claude-sess-42";
  const claudeDir = path.join(home, ".claude", "projects", "-tmp-repo");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, `${claudeId}.jsonl`),
    JSON.stringify({ timestamp: at, type: "user", message: { content: "Cached claude hello" } }) + "\n"
  );

  let readdirCalls = 0;
  const origReaddirSync = fs.readdirSync;
  fs.readdirSync = (...args) => {
    if (String(args[0]).startsWith(home)) readdirCalls += 1;
    return origReaddirSync(...args);
  };
  try {
    const codexThread = { kind: "paseo", id: "p-codex", meta: { aliases: [`codex:${codexId}`], conversation: [] } };
    const claudeThread = { kind: "paseo", id: "p-claude", meta: { aliases: [`claude:${claudeId}`], conversation: [] } };

    const firstCodex = await readThreadConversation(codexThread, { paths: { home } });
    assert.equal(firstCodex.messages[0].text, "Cached codex hello");
    const firstClaude = await readThreadConversation(claudeThread, { paths: { home } });
    assert.equal(firstClaude.messages[0].text, "Cached claude hello");

    const afterFirstPass = readdirCalls;
    assert.ok(afterFirstPass > 0, "first lookup populates cache via readdirSync");

    // Repeated lookups MUST be O(1) cache hits with zero directory walks.
    for (let i = 0; i < 5; i++) {
      const c1 = await readThreadConversation(codexThread, { paths: { home } });
      const c2 = await readThreadConversation(claudeThread, { paths: { home } });
      assert.equal(c1.messages[0].text, "Cached codex hello");
      assert.equal(c2.messages[0].text, "Cached claude hello");
    }
    assert.equal(readdirCalls, afterFirstPass, "cached lookups must not re-walk session directories");
  } finally {
    fs.readdirSync = origReaddirSync;
  }
});

test("Paseo thread falls back to hub CodingStore when scan conversation and local transcript are absent", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-coding-fallback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new CodingStore({ dataDir: dir });
  t.after(() => store.close());
  await store.ready;

  const project = store.upsertProject({ name: "openAGI", slug: "openagi" });
  const chat = store.createChat({
    projectId: project.projectId,
    title: "Remote Paseo Chat",
    hostNodeId: "mac-studio",
    provenance: [{ sourceKind: "paseo", hostNodeId: "mac-studio", externalId: "local.remote-1" }]
  });
  await store.appendEvent(chat.chatId, { type: "message", role: "user", text: "Deploy build", ts: "2026-12-08T06:00:00Z" });
  await store.appendEvent(chat.chatId, { type: "message", role: "assistant", text: "Build deployed cleanly.", ts: "2026-12-08T06:01:00Z" });

  const thread = {
    key: "paseo:local.remote-1",
    kind: "paseo",
    id: "remote-1",
    meta: { serverId: "local", aliases: [], conversation: [] }
  };
  const conv = await readThreadConversation(thread, { paths: { home: dir } }, { codingStore: store });
  assert.equal(conv.messages.length, 2);
  assert.equal(conv.messages[0].text, "Deploy build");
  assert.equal(conv.messages[1].text, "Build deployed cleanly.");
  assert.equal(conv.hasOlder, false);
  assert.equal(conv.totalCount, 2);
});

test("Slow/hanging live transcript reads time out strictly and fall back to lastExchange immediately", async () => {
  // 1. Hanging Paseo liveRead times out cleanly and falls back to lastExchange.
  const paseoThread = {
    key: "paseo:remote.hung-1",
    kind: "paseo",
    id: "hung-1",
    lastUserText: "What is the status?",
    lastUserAt: "2026-12-08T07:50:00Z",
    lastAgentFull: "Still running checks.",
    lastAgentFullAt: "2026-12-08T07:51:00Z",
    meta: { aliases: [], conversation: [] }
  };
  const startedPaseo = Date.now();
  const paseoConv = await readThreadConversation(
    paseoThread,
    { paths: { home: os.tmpdir() } },
    {
      timeoutMs: 60,
      liveRead: () => new Promise(() => {}) // never resolves
    }
  );
  const paseoElapsed = Date.now() - startedPaseo;
  assert.ok(paseoElapsed < 1500, `Expected fast timeout fallback, took ${paseoElapsed}ms`);
  assert.equal(paseoConv.messages.length, 2);
  assert.equal(paseoConv.messages[0].text, "What is the status?");
  assert.equal(paseoConv.messages[1].text, "Still running checks.");
  assert.equal(paseoConv.totalCount, 2);
  assert.equal(paseoConv.oldestMessageId, paseoConv.messages[0].id);

  // 2. Hanging Workbench readWorkbenchTranscript times out cleanly and falls back to lastExchange.
  const wbThread = {
    key: "workbench:sess-hung",
    kind: "workbench",
    id: "sess-hung",
    lastUserText: "Check PR",
    lastUserAt: "2026-12-08T07:55:00Z",
    lastAgentFull: "Looking into it.",
    lastAgentFullAt: "2026-12-08T07:56:00Z",
    meta: { conversation: [] }
  };
  const hangingWbClient = {
    readSession: () => new Promise(() => {}) // never resolves
  };
  const startedWb = Date.now();
  const wbConv = await readThreadConversation(
    wbThread,
    {},
    { timeoutMs: 60, workbenchClient: hangingWbClient }
  );
  const wbElapsed = Date.now() - startedWb;
  assert.ok(wbElapsed < 1500, `Expected fast workbench timeout fallback, took ${wbElapsed}ms`);
  assert.equal(wbConv.messages.length, 2);
  assert.equal(wbConv.messages[1].text, "Looking into it.");
  assert.equal(wbConv.unavailableReason, "Workbench transcript not yet loaded.");
  assert.equal(wbConv.hasOlder, false);
});

test("Workbench scan returns clean empty without errors when unconfigured, expired, or signed out, while surfacing real outages", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-wb-clean-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Unconfigured WorkbenchClient -> clean empty [] without throwing.
  const unconfiguredClient = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "missing-auth.json"),
    liveAuthFile: path.join(dir, "missing-live.json"),
    env: {}
  });
  assert.deepEqual(await listWorkbenchThreads({ workbench: { enabled: true } }, { client: unconfiguredClient }), []);

  // 2. Expired desktop live-auth token (Workbench desktop closed / signed out) -> clean empty [], NO sourceErrors.workbench!
  const expiredClient = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "missing-auth.json"),
    liveAuthFile: path.join(dir, "expired-live.json"),
    env: {}
  });
  const expiredJwt = makeFakeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) - 300 });
  expiredClient.saveLiveAuth({ url: "https://example.supabase.co", anonKey: "anon-k", accessToken: expiredJwt });
  assert.equal(expiredClient.configured, true);
  assert.equal(expiredClient.status().expired, true);
  assert.deepEqual(await listWorkbenchThreads({ workbench: { enabled: true } }, { client: expiredClient }), []);

  // Verify FleetSupervisor tick with expired Workbench token has NO sourceErrors.workbench!
  const sup = new FleetSupervisor({
    dataDir: path.join(dir, "sup"),
    runtime: { workbench: expiredClient },
    config: {
      enabled: true,
      mode: "observe",
      paseo: { enabled: true, only: true },
      workbench: { enabled: true },
      storage: { enabled: false },
      historyMiner: { enabled: false }
    },
    skip: { github: true, bb3: true },
    deps: {
      listPaseoThreads: async () => []
    }
  });
  const snap = await sup.tick("test");
  assert.equal(snap.sourceErrors?.workbench, undefined, "expired Workbench token must not pollute sourceErrors");
  assert.equal(snap.workbench?.connected, false);

  // 3. Server rejects revoked/signed-out token with 401 -> clean empty [].
  const futureJwt = makeFakeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 3600 });
  const revokedClient = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "missing-auth.json"),
    liveAuthFile: path.join(dir, "revoked-live.json"),
    env: {},
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async text() { return JSON.stringify({ message: "JWT expired" }); }
    })
  });
  revokedClient.saveLiveAuth({ url: "https://example.supabase.co", anonKey: "anon-k", accessToken: futureJwt });
  assert.deepEqual(await listWorkbenchThreads({ workbench: { enabled: true } }, { client: revokedClient }), []);

  // 4. Real server outage (502/500) when explicitly configured with live valid credentials STILL surfaces!
  const outageClient = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "missing-auth.json"),
    liveAuthFile: path.join(dir, "outage-live.json"),
    env: {},
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      async text() { return JSON.stringify({ message: "Bad Gateway" }); }
    })
  });
  outageClient.saveLiveAuth({ url: "https://example.supabase.co", anonKey: "anon-k", accessToken: futureJwt });
  await assert.rejects(
    () => listWorkbenchThreads({ workbench: { enabled: true } }, { client: outageClient }),
    (err) => err instanceof WorkbenchError && err.status === 502
  );
});
