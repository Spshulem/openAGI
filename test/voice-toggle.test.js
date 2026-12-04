import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry, readOrCreateIdentity } from "../src/node-registry.js";
import { writeNodeConfig } from "../src/cli-client.js";
import { VOICE_PROTOCOL } from "../src/voice/relay.js";

const MAIN_OWNER = "m".repeat(43);
const WORKER_OWNER = "w".repeat(43);
const PHONE = { id: `mobile:${randomUUID()}`, token: "p".repeat(43) };
const WORKER_NODE_TOKEN = "n".repeat(43);
const WORKER_PROXY_TOKEN = "x".repeat(43);

function fakeVoiceSessionFactory() {
  const sessions = [];
  return {
    sessions,
    async create(params, io) {
      const session = {
        params,
        io,
        closed: false,
        closeReason: null,
        appendAudio() { return true; },
        commit() {},
        cancel() {},
        barge() {},
        playback() {},
        setFocus() {},
        setHandsFree() {},
        close(reason) {
          session.closed = true;
          session.closeReason = reason;
        }
      };
      sessions.push(session);
      io.send({ type: "ready" });
      return session;
    }
  };
}

async function bootInstance(t, { authToken = MAIN_OWNER } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-voice-toggle-"));
  const runtime = createDurableRuntime({
    dataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  const voiceSessionFactory = fakeVoiceSessionFactory();
  const app = createHostedInterface(runtime, {
    dataDir,
    nodeRegistry,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken,
    nodeControlEnabled: false,
    voiceSessionFactory
  });
  const { url } = await app.listen();
  const wsUrl = url.replace(/^http/, "ws");
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, runtime, nodeRegistry, voiceSessionFactory, app, url, wsUrl };
}

function deniedStatus(wsOrigin, token, query = "") {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsOrigin}/nodes/voice${query}`, [VOICE_PROTOCOL, token]);
    ws.on("error", () => {});
    ws.on("unexpected-response", (_req, response) => {
      response.resume();
      ws.terminate();
      resolve(response.statusCode);
    });
    ws.on("open", () => {
      ws.terminate();
      reject(new Error("Unexpected WebSocket upgrade"));
    });
  });
}

function openVoice(wsOrigin, token, query = "") {
  const ws = new WebSocket(`${wsOrigin}/nodes/voice${query}`, [VOICE_PROTOCOL, token]);
  const events = [];
  const waiting = [];
  ws.on("error", () => {});
  ws.on("message", (data, binary) => {
    const event = binary ? { type: "audio", bytes: data.length } : JSON.parse(data.toString());
    if (waiting.length) waiting.shift()(event);
    else events.push(event);
  });
  const next = () => (events.length ? Promise.resolve(events.shift()) : new Promise((resolve) => waiting.push(resolve)));
  const closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  return {
    ws,
    next,
    closed,
    opened: once(ws, "open"),
    send: (value) => ws.send(JSON.stringify(value))
  };
}

function restoreVoiceEnv(t) {
  const prevVoice = process.env.OPENAGI_VOICE;
  const prevKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAGI_VOICE;
  t.after(() => {
    if (prevVoice === undefined) delete process.env.OPENAGI_VOICE;
    else process.env.OPENAGI_VOICE = prevVoice;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  });
}

test("POST /voice/toggle persists OPENAGI_VOICE and flips /nodes/voice live without restart", async (t) => {
  restoreVoiceEnv(t);
  process.env.OPENAI_API_KEY = "sk-test-voice-key";
  const hub = await bootInstance(t, { authToken: MAIN_OWNER });
  const ownerHeaders = { authorization: `Bearer ${MAIN_OWNER}`, "content-type": "application/json" };

  assert.equal((await fetch(`${hub.url}/voice/status`)).status, 401);
  assert.equal((await fetch(`${hub.url}/voice/toggle`, { method: "POST", body: '{"enable":true}' })).status, 401);

  const initial = await (await fetch(`${hub.url}/voice/status`, { headers: ownerHeaders })).json();
  assert.equal(initial.enabled, false);
  assert.equal(initial.openaiConfigured, true);
  assert.equal(initial.sharedAcrossNodes, true);
  assert.equal(await deniedStatus(hub.wsUrl, MAIN_OWNER), 404);

  // Reject invalid bodies and delegated agent/session callers.
  assert.equal((await fetch(`${hub.url}/voice/toggle`, {
    method: "POST", headers: ownerHeaders, body: JSON.stringify({ enable: "yes" })
  })).status, 400);
  assert.equal((await fetch(`${hub.url}/voice/toggle`, {
    method: "POST",
    headers: { ...ownerHeaders, "x-openagi-agent-id": "agent_1" },
    body: JSON.stringify({ enable: true })
  })).status, 403);

  // Enable live without restart.
  const enabledRes = await fetch(`${hub.url}/voice/toggle`, {
    method: "POST", headers: ownerHeaders, body: JSON.stringify({ enable: true })
  });
  assert.equal(enabledRes.status, 200);
  const enabledBody = await enabledRes.json();
  assert.equal(enabledBody.enabled, true);
  assert.equal(enabledBody.warning, null);
  assert.match(fs.readFileSync(path.join(hub.dataDir, ".env"), "utf8"), /^OPENAGI_VOICE=1$/m);

  // Voice WebSocket now connects immediately.
  const client = openVoice(hub.wsUrl, MAIN_OWNER);
  await client.opened;
  client.send({ type: "start", gesture: "mic" });
  assert.equal((await client.next()).type, "ready");
  assert.equal(hub.voiceSessionFactory.sessions.length, 1);

  // Disable live: persists removal, terminates active session, and returns 404 again.
  const disabledRes = await fetch(`${hub.url}/voice/toggle`, {
    method: "POST", headers: ownerHeaders, body: JSON.stringify({ enable: false })
  });
  assert.equal(disabledRes.status, 200);
  assert.equal((await disabledRes.json()).enabled, false);
  assert.doesNotMatch(fs.readFileSync(path.join(hub.dataDir, ".env"), "utf8"), /^OPENAGI_VOICE=/m);

  const endEvent = await client.next();
  assert.equal(endEvent.type, "end");
  assert.equal(endEvent.code, "disabled");
  await client.closed;
  assert.equal(await deniedStatus(hub.wsUrl, MAIN_OWNER), 404);

  // Re-enabling works cleanly (disconnectAll did not permanently close the relay).
  assert.equal((await fetch(`${hub.url}/voice/toggle`, {
    method: "POST", headers: ownerHeaders, body: JSON.stringify({ enable: true })
  })).status, 200);
  const client2 = openVoice(hub.wsUrl, MAIN_OWNER);
  await client2.opened;
  client2.send({ type: "start", gesture: "hotkey" });
  assert.equal((await client2.next()).type, "ready");
  client2.ws.close();
  await client2.closed;
});

test("paired worker shares main hub voice setting and proxies /nodes/voice to main", async (t) => {
  restoreVoiceEnv(t);
  process.env.OPENAI_API_KEY = "sk-test-voice-key";
  const main = await bootInstance(t, { authToken: MAIN_OWNER });
  const worker = await bootInstance(t, { authToken: WORKER_OWNER });
  const workerIdentity = readOrCreateIdentity(worker.dataDir);

  main.nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile", name: "Owner Phone" });
  main.nodeRegistry.enroll(workerIdentity.nodeId, WORKER_NODE_TOKEN, {
    platform: "openagi",
    name: "Second Mac",
    ownerProxyToken: WORKER_PROXY_TOKEN
  });
  writeNodeConfig({
    remote: main.url,
    token: null,
    nodeToken: WORKER_NODE_TOKEN,
    ownerProxyToken: WORKER_PROXY_TOKEN,
    nodeEnrollmentConfirmed: true
  }, worker.dataDir);

  const workerOwnerHeaders = { authorization: `Bearer ${WORKER_OWNER}`, "content-type": "application/json" };
  const phoneHeaders = {
    authorization: `Bearer ${PHONE.token}`,
    "x-openagi-node-id": PHONE.id,
    "content-type": "application/json"
  };

  // Worker status & voice WS both route to main (off -> 404).
  const statusBefore = await fetch(`${worker.url}/voice/status`, { headers: workerOwnerHeaders });
  assert.equal(statusBefore.status, 200);
  assert.equal(statusBefore.headers.get("x-openagi-data-source"), "main");
  assert.equal((await statusBefore.json()).enabled, false);
  assert.equal(await deniedStatus(worker.wsUrl, WORKER_OWNER), 404);

  // Operational worker node token cannot toggle voice or open voice WS on main.
  assert.equal((await fetch(`${main.url}/voice/toggle`, {
    method: "POST",
    headers: { authorization: `Bearer ${WORKER_NODE_TOKEN}`, "x-openagi-node-id": workerIdentity.nodeId, "content-type": "application/json" },
    body: JSON.stringify({ enable: true })
  })).status, 401);

  // Toggle Voice ON from the paired worker Mac — persists ONLY on main.
  const toggleOn = await fetch(`${worker.url}/voice/toggle`, {
    method: "POST", headers: workerOwnerHeaders, body: JSON.stringify({ enable: true })
  });
  assert.equal(toggleOn.status, 200);
  assert.equal(toggleOn.headers.get("x-openagi-data-source"), "main");
  assert.equal((await toggleOn.json()).enabled, true);
  assert.match(fs.readFileSync(path.join(main.dataDir, ".env"), "utf8"), /^OPENAGI_VOICE=1$/m);
  assert.equal(fs.existsSync(path.join(worker.dataDir, ".env")), false, "worker must not write local voice env");

  // Operational worker node token is still refused on /nodes/voice.
  assert.equal(await deniedStatus(main.wsUrl, WORKER_NODE_TOKEN), 403);

  // Worker's local owner connects to worker /nodes/voice and lands on main's voice session via owner-proxy!
  const macVoice = openVoice(worker.wsUrl, WORKER_OWNER, "?rate=24000&mode=ptt");
  await macVoice.opened;
  macVoice.send({ type: "start", gesture: "mic", resumeThread: true });
  assert.equal((await macVoice.next()).type, "ready");
  assert.equal(worker.voiceSessionFactory.sessions.length, 0, "worker must proxy voice to main, not run locally");
  assert.equal(main.voiceSessionFactory.sessions.length, 1);
  assert.equal(main.voiceSessionFactory.sessions[0].params.device.kind, "owner");
  assert.equal(main.voiceSessionFactory.sessions[0].params.device.authVia, "owner-proxy");
  assert.equal(main.voiceSessionFactory.sessions[0].params.device.nodeId, workerIdentity.nodeId);
  assert.equal(main.voiceSessionFactory.sessions[0].params.resumeThread, true);

  // Paired phone also connects through worker /nodes/voice to main.
  const phoneVoice = openVoice(worker.wsUrl, PHONE.token, "?rate=24000&mode=handsfree");
  await phoneVoice.opened;
  phoneVoice.send({ type: "start", gesture: "tap" });
  assert.equal((await phoneVoice.next()).type, "ready");
  assert.equal(main.voiceSessionFactory.sessions.length, 2);
  assert.equal(main.voiceSessionFactory.sessions[1].params.device.kind, "phone");
  phoneVoice.ws.close();
  await phoneVoice.closed;

  // Turning Voice OFF from the paired phone immediately ends the worker Mac's proxied voice session.
  const toggleOff = await fetch(`${worker.url}/voice/toggle`, {
    method: "POST", headers: phoneHeaders, body: JSON.stringify({ enable: false })
  });
  assert.equal(toggleOff.status, 200);
  assert.equal((await toggleOff.json()).enabled, false);
  const endEvent = await macVoice.next();
  assert.equal(endEvent.type, "end");
  assert.equal(endEvent.code, "disabled");
  await macVoice.closed;
  assert.equal(await deniedStatus(worker.wsUrl, WORKER_OWNER), 404);

  // Re-enable on main, then revoke worker enrollment: worker's ownerProxyToken is rejected with 403.
  assert.equal((await fetch(`${main.url}/voice/toggle`, {
    method: "POST",
    headers: { authorization: `Bearer ${MAIN_OWNER}`, "content-type": "application/json" },
    body: JSON.stringify({ enable: true })
  })).status, 200);
  main.nodeRegistry.revoke(workerIdentity.nodeId);
  assert.equal(await deniedStatus(worker.wsUrl, WORKER_OWNER), 403);
});
