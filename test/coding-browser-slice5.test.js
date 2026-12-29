// Unified Coding Workspace Slice 5 Acceptance Suite (AT-13 through AT-17)
// + Loopback Preview Proxy SSRF, Steel CDP Adapter security guards, and mobile route allowlist.
//
// Runs 100% deterministically against a local synthetic HTTP demo web app
// (127.0.0.1:<ephemeral-port>, fake user qa-test@example.test, synthetic TOTP 123456)
// and a mocked Google OAuth server — zero browser binaries, zero external calls, zero real accounts.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

import { createDurableRuntime } from "../src/abi-runtime.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { GoogleClient, registerGoogleTools } from "../src/integrations/google.js";
import { HashBagEmbedder } from "../src/embeddings.js";
import { CodingAuthBroker } from "../src/coding/auth-broker.js";
import { BrowserSessionBroker } from "../src/coding/browser/broker.js";
import { CdpBrowserEngine, HttpBrowserDriver, createCdpPageHandle } from "../src/coding/browser/cdp-engine.js";
import { validateLoopbackPreviewUrl } from "../src/coding/browser/preview-proxy.js";
import { SteelCdpAdapter, validateSteelConfig } from "../src/coding/browser/steel-adapter.js";
import { BROWSER_RELAY_PROTOCOL } from "../src/coding/browser/relay.js";
import { isMobileRouteAllowed, MOBILE_PLATFORM } from "../src/mobile-node.js";
import { NodeRegistry } from "../src/node-registry.js";

const FAKE_USER = "qa-test@example.test";
const FAKE_PASS = "SuperSecretQA!99";
const FAKE_TOTP = "123456";
const FAKE_COOKIE_VAL = "demo_sid_secret_987654321";

// Local synthetic HTTP demo app with Login -> TOTP MFA -> OAuth-style redirect -> Authenticated Dashboard.
async function startSyntheticDemoApp() {
  const seenAuthHeaders = [];
  const server = http.createServer((req, res) => {
    seenAuthHeaders.push(req.headers.authorization ?? null);
    const url = new URL(req.url, "http://127.0.0.1");
    const cookie = String(req.headers.cookie ?? "");
    const hasAuthed = cookie.includes(`demo_session=${FAKE_COOKIE_VAL}`);
    const hasPendingMfa = cookie.includes("demo_mfa=pending");

    const readForm = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    };

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
      if (hasAuthed) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Demo App Dashboard</title></head><body><h1>Signed in as ${FAKE_USER}</h1><p>QA Workspace Ready</p></body></html>`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Demo App Login</title></head><body><h1>Demo Login</h1><form method="POST" action="/login"><input name="email" type="text"><input name="password" type="password"><button type="submit">Sign In</button></form></body></html>`);
      return;
    }

    if (req.method === "POST" && url.pathname === "/login") {
      readForm().then((form) => {
        if (form.get("email") === FAKE_USER && form.get("password") === FAKE_PASS) {
          res.writeHead(303, {
            location: "/mfa",
            "set-cookie": "demo_mfa=pending; Path=/; HttpOnly"
          });
          res.end();
        } else {
          res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
          res.end("<html><head><title>Login Failed</title></head><body>Invalid credentials</body></html>");
        }
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/mfa") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>MFA Verification</title></head><body><h1>Enter TOTP</h1><form method="POST" action="/mfa"><input name="otp" type="text"><button type="submit">Verify</button></form></body></html>`);
      return;
    }

    if (req.method === "POST" && url.pathname === "/mfa") {
      readForm().then((form) => {
        if (hasPendingMfa && form.get("otp") === FAKE_TOTP) {
          // Redirect with OAuth-style query params & sensitive session cookie to test handback sanitization.
          res.writeHead(303, {
            location: "/dashboard?code=oauth_secret_code_xyz&state=csrf_state_123#access_token=frag_secret_tok",
            "set-cookie": [
              `demo_session=${FAKE_COOKIE_VAL}; Path=/; HttpOnly`,
              "demo_mfa=; Max-Age=0; Path=/"
            ]
          });
          res.end();
        } else {
          res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
          res.end("<html><head><title>MFA Failed</title></head><body>Invalid OTP</body></html>");
        }
      });
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    seenAuthHeaders,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function createTestHub(t, { googleFetchImpl = null, steelAdapter = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-slice5-browser-"));
  const prevAuth = process.env.OPENAGI_AUTH_TOKEN;
  const ownerToken = "owner-slice5-token-0123456789abcdef";
  process.env.OPENAGI_AUTH_TOKEN = ownerToken;

  const nodeRegistry = new NodeRegistry({ dir: path.join(dir, "nodes") });
  const phoneToken = crypto.randomBytes(32).toString("base64url");
  nodeRegistry.enroll("node:iphone-owner-1", phoneToken, {
    name: "Owner iPhone",
    platform: MOBILE_PLATFORM,
    capabilities: []
  });

  const googleEnv = {
    GOOGLE_CLIENT_ID: "mock-google-client-id",
    GOOGLE_CLIENT_SECRET: "mock-google-client-secret",
    GOOGLE_REFRESH_TOKEN: "mock-google-refresh-token-SECRET999"
  };

  const runtime = createDurableRuntime({
    dataDir: dir,
    autoConnectMcp: false,
    skills: false,
    modelProvider: { isConfigured: () => true, async generate() { return { text: "ok" }; } },
    vectorStoreOptions: { embedder: new HashBagEmbedder() }
  });
  runtime.google = new GoogleClient({
    env: googleEnv,
    fetchImpl: googleFetchImpl ?? (() => { throw new Error("unexpected live google call"); })
  });

  const capturedEvents = [];
  const broker = new BrowserSessionBroker({
    dataDir: dir,
    // Keep this acceptance suite deterministic; production defaults to real
    // Chromium/CDP and falls back to HTTP only when no browser is installed.
    engine: new CdpBrowserEngine({ driver: new HttpBrowserDriver() }),
    steelAdapter,
    onEvent: (name, payload) => capturedEvents.push({ name, payload })
  });
  const authBroker = new CodingAuthBroker({ dataDir: dir });
  runtime.codingAuthBroker = authBroker;

  const app = createHostedInterface(runtime, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    nodeRegistry,
    companionEnv: googleEnv,
    codingBrowserBroker: broker,
    codingAuthBroker: authBroker
  });
  const { url } = await app.listen();

  t.after(async () => {
    await app.close();
    await runtime.sessionIndex?.rebuildPromise;
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    if (prevAuth === undefined) delete process.env.OPENAGI_AUTH_TOKEN;
    else process.env.OPENAGI_AUTH_TOKEN = prevAuth;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, url, ownerToken, phoneToken, broker, authBroker, runtime, googleEnv, capturedEvents };
}

function authHeaders(token, nodeId = null) {
  return {
    authorization: `Bearer ${token}`,
    ...(nodeId ? { "x-openagi-node-id": nodeId } : {}),
    "content-type": "application/json"
  };
}

test("real CDP browser uploads files through the selected file input, while HTTP fallback refuses", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-browser-upload-"));
  const filePath = path.join(dir, "demo.mp4");
  fs.writeFileSync(filePath, "demo");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const client = {
    on() { return () => {}; },
    async send(method, params) {
      calls.push({ method, params });
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 2 };
      return {};
    },
    async close() {}
  };
  const page = createCdpPageHandle({ client, cdpSessionId: "cdp-test" });
  await assert.doesNotReject(() => page.upload({ selector: "#video", filePaths: [filePath] }));
  const setFiles = calls.find((call) => call.method === "DOM.setFileInputFiles");
  assert.deepEqual(setFiles?.params, { nodeId: 2, files: [filePath] });
  await page.close();

  const http = new HttpBrowserDriver();
  const fallback = await http.launchSession({ sessionId: "bsess_upload_fallback" });
  await assert.rejects(
    () => fallback.upload({ filePaths: [filePath] }),
    (error) => error.status === 501 && error.code === "upload_requires_browser"
  );
  await fallback.close();
});

test("real CDP profile export persists only scoped authentication state", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-cdp-profile-export-"));
  const target = path.join(dir, "saved");
  const calls = [];
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const page = createCdpPageHandle({
    client: {
      on() { return () => {}; },
      async send(method) {
        calls.push(method);
        if (method === "Network.getAllCookies") {
          return { cookies: [
            { name: "allowed", value: "yes", domain: "app.example.test", secure: true },
            { name: "parent-host-only", value: "no", domain: "example.test", secure: true },
            { name: "outside", value: "no", domain: "other.example.test", secure: true }
          ] };
        }
        if (method === "Runtime.evaluate") {
          return calls.filter((item) => item === "Runtime.evaluate").length === 1
            ? { result: { value: "https://app.example.test" } }
            : { result: { value: JSON.stringify({ theme: "dark" }) } };
        }
        return {};
      },
      async close() {}
    },
    cdpSessionId: "cdp-profile-export",
  });
  const result = await page.exportStateTo(target, { allowedOrigins: ["https://app.example.test"] });
  assert.deepEqual(result, { exportedOrigins: ["https://app.example.test"], exportedCookies: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, "browser-state.json"), "utf8")), {
    version: 1,
    cookies: [{ name: "allowed", value: "yes", domain: "app.example.test", secure: true }],
    localStorage: { "https://app.example.test": { theme: "dark" } }
  });
  assert.ok(calls.includes("Network.getAllCookies"));
  await page.close();

  const restoreCalls = [];
  const restoredPage = createCdpPageHandle({
    client: {
      on() { return () => {}; },
      async send(method, params) {
        restoreCalls.push({ method, params });
        if (method === "Runtime.evaluate" && params?.expression === "location.origin") {
          return { result: { value: "https://app.example.test" } };
        }
        if (method === "Runtime.evaluate" && params?.expression?.startsWith("JSON.stringify({ url:")) {
          return { result: { value: JSON.stringify({ url: "https://app.example.test/dashboard", title: "Dashboard" }) } };
        }
        if (method === "Runtime.evaluate" && params?.expression?.includes("Object.entries")) {
          return { result: { value: true } };
        }
        return {};
      },
      async close() {}
    },
    cdpSessionId: "cdp-profile-restore"
  });
  const restored = await restoredPage.importStateFrom(target);
  assert.equal(restored.restoredCookies, 1);
  assert.deepEqual(restored.restoredOrigins, ["https://app.example.test"]);
  assert.equal(restoreCalls.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument"), true);
  await restoredPage.navigate("https://app.example.test/dashboard");
  assert.equal(restoreCalls.some((call) => call.method === "Runtime.evaluate" && call.params?.expression?.includes("sessionStorage.setItem")), true);
  const restoredAgain = await restoredPage.importStateFrom(target);
  assert.deepEqual(restoredAgain, { restoredCookies: 0, restoredOrigins: ["https://app.example.test"] });
  await restoredPage.close();

  const legacyDir = path.join(dir, "legacy");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "cookies.json"), JSON.stringify({ "https://app.example.test": { legacy: "cookie" } }));
  const legacyCalls = [];
  const legacyPage = createCdpPageHandle({
    client: {
      on() { return () => {}; },
      async send(method, params) { legacyCalls.push({ method, params }); return {}; },
      async close() {}
    },
    cdpSessionId: "cdp-legacy-restore"
  });
  const legacyRestored = await legacyPage.importStateFrom(legacyDir);
  assert.equal(legacyRestored.restoredCookies, 1);
  assert.deepEqual(legacyCalls.find((call) => call.method === "Network.setCookies")?.params?.cookies, [
    { name: "legacy", value: "cookie", url: "https://app.example.test" }
  ]);
  await legacyPage.close();
});

test("saved-profile CDP startup is shared when launches overlap", async () => {
  let spawnCount = 0;
  let killCount = 0;
  const attached = [];
  const engine = new CdpBrowserEngine({
    executablePath: "/fake/chromium",
    spawnImpl: () => {
      spawnCount += 1;
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { killCount += 1; };
      setImmediate(() => child.stderr.emit("data", "DevTools listening on ws://profile-race\n"));
      return child;
    }
  });
  engine.attachToCdpEndpoint = async (wsUrl, options) => {
    attached.push(wsUrl);
    return { close: async () => options.onCloseCleanup?.() };
  };

  const opts = { kind: "owner_authorized", userDataDir: "/tmp/openagi-shared-profile-race" };
  const first = engine.launchSession({ ...opts, initialUrl: "https://one.example.test" });
  const second = engine.launchSession({ ...opts, initialUrl: "https://two.example.test" });
  const [firstPage, secondPage] = await Promise.all([first, second]);

  assert.equal(spawnCount, 1);
  assert.deepEqual(attached, ["ws://profile-race", "ws://profile-race"]);
  await firstPage.close();
  assert.equal(killCount, 0, "the shared Chromium process stays alive for the second page");
  await secondPage.close();
  assert.equal(killCount, 1);
});

test("saved-profile CDP entry is evicted when Chromium exits after startup", async () => {
  let spawnCount = 0;
  const children = [];
  const engine = new CdpBrowserEngine({
    executablePath: "/fake/chromium",
    spawnImpl: () => {
      spawnCount += 1;
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      children.push(child);
      setImmediate(() => child.stderr.emit("data", `DevTools listening on ws://profile-${spawnCount}\n`));
      return child;
    }
  });
  engine.attachToCdpEndpoint = async (wsUrl, options) => ({ close: async () => options.onCloseCleanup?.(), wsUrl });
  const opts = { kind: "owner_authorized", userDataDir: "/tmp/openagi-shared-profile-exit" };

  const first = await engine.launchSession(opts);
  children[0].emit("exit", 0);
  const second = await engine.launchSession(opts);

  assert.equal(spawnCount, 2);
  assert.equal(second.wsUrl, "ws://profile-2");
  await first.close();
  await second.close();
});

test("ephemeral CDP startup awaits the Chromium endpoint before attaching", async () => {
  let spawnCount = 0;
  const children = [];
  const engine = new CdpBrowserEngine({
    executablePath: "/fake/chromium",
    spawnImpl: () => {
      spawnCount += 1;
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      children.push(child);
      setImmediate(() => child.stderr.emit("data", `DevTools listening on ws://ephemeral-${spawnCount}\n`));
      return child;
    }
  });
  engine.attachToCdpEndpoint = async (wsUrl, options) => ({ close: async () => options.childProcess?.kill(), wsUrl });

  const page = await engine.launchSession({
    kind: "ephemeral_qa",
    userDataDir: "/tmp/openagi-ephemeral-profile",
    initialUrl: "http://127.0.0.1:43210/"
  });

  assert.equal(spawnCount, 1);
  assert.equal(page.wsUrl, "ws://ephemeral-1");
  await page.close();
});

test("AT-13 + AT-14 + AT-15 + AT-16: full Phone+Web takeover, Private Login blindfold, scoped profile reuse, ephemeral QA default, loopback preview proxy, and audit/revoke/logout", async (t) => {
  const demo = await startSyntheticDemoApp();
  t.after(() => demo.close());

  const hub = await createTestHub(t);
  const ownerHdr = authHeaders(hub.ownerToken);
  const phoneHdr = authHeaders(hub.phoneToken, "node:iphone-owner-1");

  // Mobile allowlist verification
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/browser/sessions"), true);
  assert.equal(isMobileRouteAllowed("POST", "/coding/api/browser/sessions"), true);
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/browser/profiles"), true);
  assert.equal(isMobileRouteAllowed("POST", "/coding/api/browser/profiles/demo-staging-qa/logout"), true);
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/browser/audit"), true);
  assert.equal(isMobileRouteAllowed("POST", "/coding/api/browser/sessions/bsess_1234567890abcdef/private-login"), true);
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/browser/preview/bsess_1234567890abcdef/"), true);

  // ── AT-13: Agent opens ephemeral_qa session -> Phone & Web connect via WS -> Private Login -> Handback ──
  const openRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      chatId: "chat_11111111-1111-4111-8111-111111111111",
      projectId: "demo/app",
      agentId: "codex",
      initialUrl: `${demo.origin}/`
    })
  });
  assert.equal(openRes.status, 201);
  const { session: sess } = await openRes.json();
  assert.match(sess.sessionId, /^bsess_/);
  assert.equal(sess.profileKind, "ephemeral_qa");
  assert.equal(sess.controlMode, "agent_control");
  const initialToken = sess.fencingToken;
  const originalEphemeralDir = hub.broker.sessions.get(sess.sessionId).userDataDir;

  // Agent sees the unauthenticated login page initially.
  const snapBefore = await hub.broker.agentAction(sess.sessionId, { op: "snapshot", agentId: "codex" });
  assert.match(snapBefore.text, /Demo Login/);

  // Both Web (owner) and iPhone (paired mobile token) connect over authenticated WebSocket stream.
  const wsBase = hub.url.replace(/^http/, "ws");
  const connectStream = (token) => new Promise((resolve, reject) => {
    const messages = [];
    const ws = new WebSocket(`${wsBase}${sess.streamPath}`, [BROWSER_RELAY_PROTOCOL, token]);
    ws.on("message", (raw) => messages.push(JSON.parse(String(raw))));
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("error", reject);
  });

  const webWs = await connectStream(hub.ownerToken);
  const phoneWs = await connectStream(hub.phoneToken);
  t.after(() => { webWs.ws.close(); phoneWs.ws.close(); });

  // Wait briefly for initial session + screencast frame delivery on both clients.
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(webWs.messages.some((m) => m.type === "session"));
  assert.ok(phoneWs.messages.some((m) => m.type === "session"));
  assert.ok(phoneWs.messages.some((m) => m.type === "frame" && m.dataBase64));

  // Unauthenticated WS upgrade must be rejected (403).
  await assert.rejects(() => new Promise((resolve, reject) => {
    const bad = new WebSocket(`${wsBase}${sess.streamPath}`, [BROWSER_RELAY_PROTOCOL, "forged-token"]);
    bad.once("open", () => { bad.close(); resolve(); });
    bad.once("error", reject);
    bad.once("unexpected-response", (_req, res) => reject(new Error(`status_${res.statusCode}`)));
  }), /status_403/);

  // Owner taps Private Login on iPhone (paired phone token).
  const privRes = await fetch(`${hub.url}/coding/api/browser/sessions/${sess.sessionId}/private-login`, {
    method: "POST",
    headers: phoneHdr,
    body: JSON.stringify({ device: "iphone" })
  });
  assert.equal(privRes.status, 200);
  const { session: privSess } = await privRes.json();
  assert.equal(privSess.controlMode, "human_private_login");
  assert.ok(privSess.fencingToken > initialToken);

  // HARD INVARIANT: During human_private_login, ALL agent input & observation calls fail closed with 423!
  const blockedAgentOps = [
    { op: "click", params: { selector: "button" } },
    { op: "type", params: { selector: "input", text: "hi" } },
    { op: "fill", params: { selector: "input", value: "hi" } },
    { op: "evaluate", params: { expression: "document.title" } },
    { op: "navigate", params: { url: `${demo.origin}/` } },
    { op: "upload", params: { selector: "input", files: [] } },
    { op: "snapshot", params: {} },
    { op: "screenshot", params: {} },
    { op: "logs", params: {} }
  ];
  for (const call of blockedAgentOps) {
    await assert.rejects(
      () => hub.broker.agentAction(sess.sessionId, { ...call, agentId: "codex" }),
      (err) => err.status === 423 && err.code === "human_private_login_active",
      `Expected 423 human_private_login_active for agent op '${call.op}'`
    );
  }

  // Owner signs in privately from iPhone (email + password + TOTP MFA 123456).
  for (const payload of [
    { op: "fill", name: "email", value: FAKE_USER },
    { op: "fill", name: "password", value: FAKE_PASS },
    { op: "click", selector: "button[type=submit]" },
    { op: "fill", name: "otp", value: FAKE_TOTP },
    { op: "click", selector: "button[type=submit]" }
  ]) {
    const inpRes = await fetch(`${hub.url}/coding/api/browser/sessions/${sess.sessionId}/input`, {
      method: "POST",
      headers: phoneHdr,
      body: JSON.stringify(payload)
    });
    assert.equal(inpRes.status, 200);
  }

  // Owner taps Hand Back to Agent from iPhone.
  const handbackRes = await fetch(`${hub.url}/coding/api/browser/sessions/${sess.sessionId}/handback`, {
    method: "POST",
    headers: phoneHdr,
    body: JSON.stringify({ device: "iphone" })
  });
  assert.equal(handbackRes.status, 200);
  const handbackData = await handbackRes.json();
  assert.equal(handbackData.session.controlMode, "agent_control");
  assert.ok(handbackData.session.fencingToken > privSess.fencingToken);
  assert.equal(handbackData.event.op, "private_login_completed");
  assert.equal(handbackData.event.origin, demo.origin);
  assert.equal(handbackData.event.title, "Demo App Dashboard");
  // Verify query strings, hash fragments, OAuth code/state, and Set-Cookie were stripped!
  const handbackJson = JSON.stringify(handbackData);
  for (const secret of [FAKE_PASS, FAKE_TOTP, FAKE_COOKIE_VAL, "oauth_secret_code_xyz", "csrf_state_123", "frag_secret_tok"]) {
    assert.equal(handbackJson.includes(secret), false, `Handback payload must not leak '${secret}'`);
  }

  // Agent resumes on the EXACT SAME authenticated tab and verifies signed-in dashboard!
  const snapAfter = await hub.broker.agentAction(sess.sessionId, {
    op: "snapshot",
    agentId: "codex",
    fencingToken: handbackData.session.fencingToken
  });
  assert.match(snapAfter.text, new RegExp(`Signed in as ${FAKE_USER}`));

  // Stale fencing token from before handback must fail closed with 409.
  await assert.rejects(
    () => hub.broker.agentAction(sess.sessionId, { op: "snapshot", agentId: "codex", fencingToken: initialToken }),
    (err) => err.status === 409 && err.code === "stale_fencing_token"
  );

  // Agent trying to read document.cookie or localStorage via evaluate must fail closed (403).
  for (const expr of ["document.cookie", "document['cookie']", "localStorage.getItem('x')", "sessionStorage.length"]) {
    await assert.rejects(
      () => hub.broker.agentAction(sess.sessionId, { op: "evaluate", params: { expression: expr }, agentId: "codex" }),
      (err) => err.status === 403 && err.code === "credential_read_blocked"
    );
  }

  // ── AT-14: Save as scoped profile demo-staging-qa and verify reuse + scope enforcement ──
  const saveProfRes = await fetch(`${hub.url}/coding/api/browser/sessions/${sess.sessionId}/save-profile`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      profileId: "demo-staging-qa",
      projectId: "demo/app",
      allowedOrigins: [demo.origin],
      eligibleAgents: ["codex", "claude"]
    })
  });
  assert.equal(saveProfRes.status, 201);
  const { profile: savedProf } = await saveProfRes.json();
  assert.equal(savedProf.profileId, "demo-staging-qa");
  assert.equal(savedProf.projectId, "demo/app");

  // Verify 0700 dir / 0600 manifest perms on disk.
  const profUserDataDir = hub.broker.vault.getProfileUserDataDir("demo-staging-qa");
  assert.equal(fs.existsSync(profUserDataDir), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(profUserDataDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(path.dirname(profUserDataDir), "manifest.json")).mode & 0o777, 0o600);
  }

  // Second coding run (claude on demo/app) attaches ALREADY signed in with zero reauth!
  const reuseRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      projectId: "demo/app",
      agentId: "claude",
      profileId: "demo-staging-qa",
      initialUrl: `${demo.origin}/dashboard`
    })
  });
  assert.equal(reuseRes.status, 201);
  const { session: reusedSess } = await reuseRes.json();
  const reusedSnap = await hub.broker.agentAction(reusedSess.sessionId, { op: "snapshot", agentId: "claude" });
  assert.match(reusedSnap.text, new RegExp(`Signed in as ${FAKE_USER}`));

  // Refused fail-closed for different project (other/repo).
  const wrongProjRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      projectId: "other/repo",
      agentId: "claude",
      profileId: "demo-staging-qa",
      initialUrl: `${demo.origin}/dashboard`
    })
  });
  assert.equal(wrongProjRes.status, 403);
  assert.equal((await wrongProjRes.json()).error, "profile_scope_denied");

  // Refused fail-closed for unlisted agent.
  const wrongAgentRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      projectId: "demo/app",
      agentId: "rogue-agent",
      profileId: "demo-staging-qa",
      initialUrl: `${demo.origin}/dashboard`
    })
  });
  assert.equal(wrongAgentRes.status, 403);
  assert.equal((await wrongAgentRes.json()).error, "profile_scope_denied");

  // Refused fail-closed when navigating bound session to an unlisted origin (http://evil.test).
  await assert.rejects(
    () => hub.broker.agentAction(reusedSess.sessionId, { op: "navigate", params: { url: "http://evil.test/steal" }, agentId: "claude" }),
    (err) => err.status === 403 && err.code === "profile_scope_denied"
  );

  // Bulk Chrome/Safari profile import is strictly forbidden (403 bulk_import_forbidden).
  const bulkRes = await fetch(`${hub.url}/coding/api/browser/profiles`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      profileId: "chrome-dump",
      projectId: "demo/app",
      allowedOrigins: [demo.origin],
      importFromChrome: true
    })
  });
  assert.equal(bulkRes.status, 403);
  assert.equal((await bulkRes.json()).error, "bulk_import_forbidden");

  // ── AT-15: Isolated QA / Anonymous Default + Loopback-Only Preview Proxy ──
  const freshRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      projectId: "demo/app",
      agentId: "codex",
      initialUrl: `${demo.origin}/`
    })
  });
  assert.equal(freshRes.status, 201);
  const { session: freshSess } = await freshRes.json();
  assert.equal(freshSess.profileKind, "ephemeral_qa");
  assert.equal(freshSess.profileId, null);

  // Must have ZERO cookies from demo-staging-qa (sees Login page, NOT dashboard).
  const freshSnap = await hub.broker.agentAction(freshSess.sessionId, { op: "snapshot", agentId: "codex" });
  assert.match(freshSnap.text, /Demo Login/);
  assert.equal(freshSnap.text.includes(FAKE_USER), false);

  // Authenticated loopback preview proxy works from iPhone & strips OpenAGI Authorization header!
  const prevProxyRes = await fetch(`${hub.url}/coding/api/browser/preview/${freshSess.sessionId}/`, {
    headers: { authorization: `Bearer ${hub.phoneToken}`, "x-openagi-node-id": "node:iphone-owner-1" }
  });
  assert.equal(prevProxyRes.status, 200);
  const prevHtml = await prevProxyRes.text();
  assert.match(prevHtml, /Demo Login/);
  // Demo server must NEVER have received the hub's bearer token!
  assert.equal(demo.seenAuthHeaders.some((h) => h && h.includes(hub.phoneToken)), false);
  assert.equal(demo.seenAuthHeaders.some((h) => h && h.includes(hub.ownerToken)), false);

  // Non-loopback preview proxy targets must be rejected fail-closed (SSRF protection).
  for (const ssrfUrl of [
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1:8080/",
    "https://example.com/",
    "http://0.0.0.0:3000/"
  ]) {
    assert.throws(
      () => validateLoopbackPreviewUrl(ssrfUrl),
      (err) => err.status === 403 && err.code === "loopback_only_preview"
    );
  }

  // Closing ephemeral session wipes its ephemeral directory immediately.
  const ephDir = path.join(hub.dir, "coding", "browser-profiles", ".ephemeral", freshSess.sessionId);
  assert.equal(fs.existsSync(ephDir), true);
  const closeFresh = await fetch(`${hub.url}/coding/api/browser/sessions/${freshSess.sessionId}/close`, {
    method: "POST",
    headers: ownerHdr,
    body: "{}"
  });
  assert.equal(closeFresh.status, 200);
  assert.equal(fs.existsSync(ephDir), false);

  // ── AT-16: Audit log inspection (zero secrets) + Revoke & Logout (closes active contexts, deletes userDataDir, 404 profile_revoked) ──
  const auditRes = await fetch(`${hub.url}/coding/api/browser/audit`, { headers: phoneHdr });
  assert.equal(auditRes.status, 200);
  const { entries: auditEntries } = await auditRes.json();
  const auditOps = auditEntries.map((e) => e.op);
  assert.ok(auditOps.includes("session_opened"));
  assert.ok(auditOps.includes("private_login_started"));
  assert.ok(auditOps.includes("private_login_completed"));
  assert.ok(auditOps.includes("profile_created"));
  assert.ok(auditOps.includes("profile_reused"));

  // Check raw browser-audit.jsonl AND captured events for ZERO secret leakage!
  const rawAuditDisk = fs.readFileSync(hub.broker.vault.auditPath, "utf8");
  const rawEventsText = JSON.stringify(hub.capturedEvents);
  for (const secret of [FAKE_PASS, FAKE_TOTP, FAKE_COOKIE_VAL, "oauth_secret_code_xyz", "csrf_state_123", "frag_secret_tok"]) {
    assert.equal(rawAuditDisk.includes(secret), false, `browser-audit.jsonl must never contain '${secret}'`);
    assert.equal(rawEventsText.includes(secret), false, `emitted events must never contain '${secret}'`);
  }

  // Owner taps Revoke & Logout on demo-staging-qa from iPhone.
  const logoutRes = await fetch(`${hub.url}/coding/api/browser/profiles/demo-staging-qa/logout`, {
    method: "POST",
    headers: phoneHdr,
    body: JSON.stringify({ reason: "iphone_logout_wipe" })
  });
  assert.equal(logoutRes.status, 200);
  const logoutBody = await logoutRes.json();
  assert.equal(logoutBody.ok, true);
  assert.equal(logoutBody.deletedUserData, true);
  assert.ok(logoutBody.closedContexts >= 2); // Both original saved session and claude reused session closed!

  // userDataDir is physically deleted from disk!
  assert.equal(fs.existsSync(profUserDataDir), false);
  assert.equal(fs.existsSync(originalEphemeralDir), false);

  // Active reused session is now revoked and cannot be used.
  assert.equal(hub.broker.getSession(reusedSess.sessionId).controlMode, "revoked");
  await assert.rejects(
    () => hub.broker.agentAction(reusedSess.sessionId, { op: "snapshot", agentId: "claude" }),
    (err) => err.status === 404 && err.code === "session_revoked"
  );

  // Any subsequent reuse attempt fails closed with 404 profile_revoked!
  const afterLogoutReuse = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      projectId: "demo/app",
      agentId: "codex",
      profileId: "demo-staging-qa",
      initialUrl: `${demo.origin}/dashboard`
    })
  });
  assert.equal(afterLogoutReuse.status, 404);
  assert.equal((await afterLogoutReuse.json()).error, "profile_revoked");
});

test("AT-17: Bob Gmail OAuth separation, zero raw token leakage, real Google revoke on disconnect, and mail.google.com browser guard", async (t) => {
  const oauthCalls = [];
  const MOCK_ACCESS_TOKEN = "ya29.mock-access-token-SECRET777";
  const MOCK_REFRESH_TOKEN = "mock-google-refresh-token-SECRET999";

  const mockGoogleFetch = async (rawUrl, init) => {
    const urlStr = String(rawUrl);
    oauthCalls.push({ url: urlStr, method: init?.method ?? "GET", body: init?.body?.toString?.() ?? null });
    if (urlStr === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: MOCK_ACCESS_TOKEN, expires_in: 3600 });
    }
    if (urlStr === "https://oauth2.googleapis.com/revoke") {
      return new Response("", { status: 200 });
    }
    if (urlStr.includes("/gmail/v1/users/me/messages?")) {
      return Response.json({ messages: [{ id: "msg_1" }] });
    }
    if (urlStr.includes("/gmail/v1/users/me/messages/msg_1")) {
      return Response.json({
        id: "msg_1",
        threadId: "thr_1",
        snippet: "Quarterly invoice ready",
        payload: { headers: [{ name: "Subject", value: "Invoice Q4" }, { name: "From", value: "billing@example.test" }] }
      });
    }
    if (urlStr.includes("/gmail/v1/users/me/drafts") && init?.method === "POST") {
      return Response.json({ id: "draft_42", message: { id: "msg_draft_42" } });
    }
    return new Response("not found", { status: 404 });
  };

  const hub = await createTestHub(t, { googleFetchImpl: mockGoogleFetch });
  const ownerHdr = authHeaders(hub.ownerToken);

  // 1. Grant Bob official Gmail-only scopes (NO Calendar scope!).
  hub.authBroker.grantScopes({
    agentId: "bob",
    projectId: "*",
    provider: "google",
    scopes: ["gmail.readonly", "gmail.compose", "gmail.send"]
  });

  const registry = new ToolRegistry();
  registry.bindPendingActions({ enqueue: (a) => ({ id: "pending_1", summary: a.summary }) });
  registerGoogleTools(registry, hub.runtime.google);

  // 2. Bob executes gmail_search via official brokered GoogleClient OAuth.
  const searchRes = await hub.authBroker.invokeGoogleTool({
    agentId: "bob",
    projectId: "demo/app",
    toolName: "gmail_search",
    args: { query: "invoice" },
    googleClient: hub.runtime.google,
    registry
  });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.result.messages[0].id, "msg_1");

  // 3. Bob executes confirmation-gated gmail_create_draft.
  const pendingDraft = await hub.authBroker.invokeGoogleTool({
    agentId: "bob",
    projectId: "demo/app",
    toolName: "gmail_create_draft",
    args: { to: ["qa-test@example.test"], subject: "Draft Reply", body: "Thanks for the invoice." },
    googleClient: hub.runtime.google,
    registry
  });
  assert.equal(pendingDraft.result.status, "awaiting_confirmation");

  const confirmedDraft = await hub.authBroker.invokeGoogleTool({
    agentId: "bob",
    projectId: "demo/app",
    toolName: "gmail_create_draft",
    args: { to: ["qa-test@example.test"], subject: "Draft Reply", body: "Thanks for the invoice." },
    googleClient: hub.runtime.google,
    registry,
    context: { __confirmed: true }
  });
  assert.equal(confirmedDraft.ok, true);
  assert.equal(confirmedDraft.result.status, "draft");
  assert.equal(confirmedDraft.result.draftId, "draft_42");

  // 4. Bob is refused Calendar scope (strictly Gmail-only grant!).
  await assert.rejects(
    () => hub.authBroker.invokeGoogleTool({
      agentId: "bob",
      projectId: "demo/app",
      toolName: "google_calendar_events",
      args: { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" },
      googleClient: hub.runtime.google,
      registry
    }),
    (err) => err.status === 403 && err.code === "oauth_scope_denied"
  );

  // 5. Verify ZERO raw refresh or access tokens in tool outputs or auth-audit.jsonl!
  const serializedOutputs = JSON.stringify({ searchRes, pendingDraft, confirmedDraft });
  const rawAuthAudit = fs.readFileSync(hub.authBroker.auditPath, "utf8");
  for (const secret of [MOCK_REFRESH_TOKEN, MOCK_ACCESS_TOKEN, "mock-google-client-secret"]) {
    assert.equal(serializedOutputs.includes(secret), false);
    assert.equal(rawAuthAudit.includes(secret), false);
  }

  // 6. Bob Gmail Browser Guard: opening mail.google.com or scraping Gmail cookies is refused (403 gmail_oauth_required).
  const gmailBrowserRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({
      projectId: "demo/app",
      agentId: "bob",
      initialUrl: "https://mail.google.com/mail/u/0/#inbox"
    })
  });
  assert.equal(gmailBrowserRes.status, 403);
  assert.equal((await gmailBrowserRes.json()).error, "gmail_oauth_required");

  // 7. Disconnecting via /integrations/google/disconnect calls Google's revoke endpoint, clears grant immediately, and blocks further Gmail calls.
  const discRes = await fetch(`${hub.url}/integrations/google/disconnect`, {
    method: "POST",
    headers: ownerHdr,
    body: "{}"
  });
  assert.equal(discRes.status, 200);
  const discBody = await discRes.json();
  assert.equal(discBody.disconnected, true);
  assert.equal(discBody.revoked, true);

  const revokeCall = oauthCalls.find((c) => c.url === "https://oauth2.googleapis.com/revoke");
  assert.ok(revokeCall, "Expected POST https://oauth2.googleapis.com/revoke to be called");
  assert.equal(revokeCall.method, "POST");
  assert.ok(revokeCall.body.includes(MOCK_REFRESH_TOKEN));
  assert.equal(hub.runtime.google.status().configured, false);

  // Subsequent Bob Gmail call MUST fail closed immediately!
  await assert.rejects(
    () => hub.authBroker.invokeGoogleTool({
      agentId: "bob",
      projectId: "demo/app",
      toolName: "gmail_search",
      args: { query: "invoice" },
      googleClient: hub.runtime.google,
      registry
    }),
    (err) => err.status === 401 && err.code === "oauth_disconnected"
  );
});

test("Self-hosted Steel CDP Adapter enforces zero /creds mount, no raw :9223 exposure, no Steel Cloud, and routes through BrowserSessionBroker", async (t) => {
  // Security policy rejections
  assert.throws(
    () => validateSteelConfig({ baseUrl: "https://api.steel.dev" }),
    (err) => err.status === 403 && err.code === "steel_cloud_forbidden"
  );
  assert.throws(
    () => validateSteelConfig({ baseUrl: "http://127.0.0.1:3120", dockerVolumes: ["/home/dev/steel/creds:/creds:ro"] }),
    (err) => err.status === 403 && err.code === "steel_creds_mount_forbidden"
  );
  assert.throws(
    () => validateSteelConfig({ baseUrl: "http://127.0.0.1:3120", exposeRawCdp: true }),
    (err) => err.status === 403 && err.code === "raw_cdp_port_exposure_forbidden"
  );
  assert.throws(
    () => validateSteelConfig({ baseUrl: "http://127.0.0.1:3120", cdpBindHost: "0.0.0.0" }),
    (err) => err.status === 403 && err.code === "raw_cdp_port_exposure_forbidden"
  );

  // Deterministic synthetic Steel container attachment behind BrowserSessionBroker
  const demo = await startSyntheticDemoApp();
  t.after(() => demo.close());

  const httpDriver = new HttpBrowserDriver();
  let steelReleased = false;
  const steelAdapter = new SteelCdpAdapter({
    baseUrl: "http://127.0.0.1:3120",
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/v1/sessions") && init?.method === "POST") {
        return Response.json({ id: "steel_sess_1", websocketUrl: "ws://127.0.0.1:3120/devtools/browser/steel_sess_1" });
      }
      if (String(url).includes("/release")) {
        steelReleased = true;
        return Response.json({ released: true });
      }
      return new Response("not found", { status: 404 });
    },
    cdpFactory: async (opts) => httpDriver.launchSession(opts)
  });

  const hub = await createTestHub(t, { steelAdapter });
  const opened = await hub.broker.openSession({
    projectId: "demo/app",
    agentId: "codex",
    engine: "steel",
    initialUrl: `${demo.origin}/`
  });
  assert.equal(opened.engineKind, "steel-cdp");
  assert.equal(opened.profileKind, "ephemeral_qa");

  // Private Login blindfold & document.cookie block work identically on Steel adapter!
  await hub.broker.startPrivateLogin(opened.sessionId, { actor: "owner", device: "web" });
  await assert.rejects(
    () => hub.broker.agentAction(opened.sessionId, { op: "snapshot", agentId: "codex" }),
    (err) => err.status === 423 && err.code === "human_private_login_active"
  );
  await hub.broker.handback(opened.sessionId, { actor: "owner", device: "web" });
  await assert.rejects(
    () => hub.broker.agentAction(opened.sessionId, { op: "evaluate", params: { expression: "document.cookie" }, agentId: "codex" }),
    (err) => err.status === 403 && err.code === "credential_read_blocked"
  );

  await hub.broker.closeSession(opened.sessionId);
  assert.equal(steelReleased, true);
});

test("Private Login handback auto-saves a 30-day scoped profile and autoReuseProfile / phone sessions reuse it across close", async (t) => {
  const demo = await startSyntheticDemoApp();
  t.after(() => demo.close());

  const hub = await createTestHub(t);
  const ownerHdr = authHeaders(hub.ownerToken);
  const phoneHdr = authHeaders(hub.phoneToken, "node:iphone-owner-1");

  const opened = await hub.broker.openSession({
    projectId: "demo/persist",
    agentId: "codex",
    initialUrl: `${demo.origin}/`
  });
  const ephDir = path.join(hub.dir, "coding", "browser-profiles", ".ephemeral", opened.sessionId);
  assert.equal(opened.profileKind, "ephemeral_qa");
  assert.equal(fs.existsSync(ephDir), true);

  await hub.broker.startPrivateLogin(opened.sessionId, { actor: "owner", device: "iphone" });
  for (const payload of [
    { op: "fill", name: "email", value: FAKE_USER },
    { op: "fill", name: "password", value: FAKE_PASS },
    { op: "click", selector: "button[type=submit]" },
    { op: "fill", name: "otp", value: FAKE_TOTP },
    { op: "click", selector: "button[type=submit]" }
  ]) {
    await hub.broker.humanInput(opened.sessionId, payload, { actor: "owner", device: "iphone" });
  }

  const hb = await hub.broker.handback(opened.sessionId, { actor: "owner", device: "iphone" });
  assert.ok(hb.savedProfileId, "expected handback to auto-save a scoped profile");
  assert.equal(hb.event.savedProfileId, hb.savedProfileId);
  assert.equal(hb.session.profileKind, "owner_authorized");
  assert.equal(hb.session.profileId, hb.savedProfileId);

  const prof = hub.broker.vault.getProfile(hb.savedProfileId);
  assert.ok(prof);
  assert.equal(prof.projectId, "demo/persist");
  assert.equal(prof.ttlMs, 30 * 24 * 60 * 60 * 1000);
  const savedDir = hub.broker.vault.getProfileUserDataDir(hb.savedProfileId);
  assert.equal(fs.existsSync(savedDir), true);

  // Closing the session wipes .ephemeral/<id> while keeping the auto-saved profile intact.
  await hub.broker.closeSession(opened.sessionId);
  assert.equal(fs.existsSync(ephDir), false);
  assert.equal(fs.existsSync(savedDir), true);

  // Direct openSession without autoReuseProfile still stays isolated ephemeral_qa.
  const isolatedRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: ownerHdr,
    body: JSON.stringify({ projectId: "demo/persist", agentId: "codex", initialUrl: `${demo.origin}/` })
  });
  const { session: isolatedSess } = await isolatedRes.json();
  assert.equal(isolatedSess.profileKind, "ephemeral_qa");
  assert.equal(isolatedSess.profileId, null);

  // Phone-initiated session automatically reuses the saved profile and sees the authenticated dashboard.
  const phoneReuseRes = await fetch(`${hub.url}/coding/api/browser/sessions`, {
    method: "POST",
    headers: phoneHdr,
    body: JSON.stringify({ projectId: "demo/persist", agentId: "codex", initialUrl: `${demo.origin}/dashboard` })
  });
  assert.equal(phoneReuseRes.status, 201);
  const { session: reusedSess } = await phoneReuseRes.json();
  assert.equal(reusedSess.profileKind, "owner_authorized");
  assert.equal(reusedSess.profileId, hb.savedProfileId);
  const snap = await hub.broker.agentAction(reusedSess.sessionId, { op: "snapshot", agentId: "codex" });
  assert.match(snap.text, new RegExp(`Signed in as ${FAKE_USER}`));

  // Explicit autoReuseProfile: true also reuses the saved profile.
  const optIn = await hub.broker.openSession({
    projectId: "demo/persist",
    agentId: "claude",
    autoReuseProfile: true,
    initialUrl: `${demo.origin}/dashboard`
  });
  assert.equal(optIn.profileId, hb.savedProfileId);

  // GET /coding/api/browser/profiles supports ?origin= filtering.
  const listRes = await fetch(`${hub.url}/coding/api/browser/profiles?origin=${encodeURIComponent(demo.origin)}`, { headers: ownerHdr });
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.ok(listData.profiles.some((p) => p.profileId === hb.savedProfileId));
});
