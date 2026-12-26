import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { NodeRegistry, readOrCreateIdentity } from "../src/node-registry.js";
import { writeNodeConfig } from "../src/cli-client.js";
import { isMainDataRoute, routeMainData } from "../src/main-data-router.js";

const PHONE = { id: `mobile:${randomUUID()}`, token: "p".repeat(43) };
const WORKER = { id: "test-worker", token: "w".repeat(43) };
const OWNER = "test-owner";
const auth = (node) => ({ authorization: `Bearer ${node.token}`, "x-openagi-node-id": node.id });

async function boot(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-main-router-"));
  const runtime = createDurableRuntime({ dataDir, registerDefaults: false, integrations: false,
    skills: false, autoConnectMcp: false, modelProvider: {
      isConfigured: () => true,
      generate: async () => ({ text: "Main's reply", provider: "test", model: "test", toolCalls: [] })
    } });
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  const app = createHostedInterface(runtime, { dataDir, nodeRegistry, host: "127.0.0.1", port: 0,
    tickerMs: 0, authToken: OWNER, nodeControlEnabled: false, ensureDefaultMcpServers: false,
    codingPaseoAutoConnect: false, ...options });
  const { url } = await app.listen();
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(async () => {
    await close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, runtime, nodeRegistry, app, url, close };
}

async function pair(t) {
  const main = await boot(t);
  const worker = await boot(t);
  main.nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile", name: "Test phone" });
  main.nodeRegistry.enroll(WORKER.id, WORKER.token, { platform: "openagi", name: "Test worker" });
  // Configure after listen so this fixture doesn't start background relay jobs.
  writeNodeConfig({ remote: main.url, token: null }, worker.dataDir);
  const request = (route, init = {}, node = PHONE) => fetch(worker.url + route, {
    ...init, headers: { "content-type": "application/json", ...auth(node), ...init.headers }
  });
  return { main, worker, request };
}

test("a main-enrolled phone sees main's Today, Tasks, Inbox and history through a worker", async (t) => {
  const { main, worker, request } = await pair(t);
  const task = main.runtime.tasks.add({ queue: "user", title: "Main task", bucket: "today" });
  worker.runtime.tasks.add({ queue: "user", title: "Decoy worker task", bucket: "today" });
  main.runtime.pendingActions.enqueue({ toolName: "test-action", summary: "Main approval" });
  main.runtime.agentHost.store.appendMessage("devices:agent:main", { role: "assistant", content: "Main history" });
  const summary = await request("/mobile/summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.headers.get("x-openagi-data-source"), "main");
  assert.equal((await request("/mobile/summary", { headers: { cookie: `openagi_token=${OWNER}` } })).status, 200,
    "a local dashboard cookie must not replace a valid main phone bearer");
  const body = await summary.json();
  assert.deepEqual(body.today.map((row) => row.title), ["Main task"]);
  assert.equal(body.pendingActions[0].summary, "Main approval");
  assert.deepEqual((await (await request("/tasks?queue=user")).json()).tasks.map((row) => row.title), ["Main task"]);
  assert.equal((await (await request("/pending-actions")).json()).actions[0].summary, "Main approval");
  const history = await (await request("/conversations/agent/messages")).json();
  assert.equal(history.messages[0].text, "Main history");
  const unchanged = await request("/mobile/summary", { headers: { "if-none-match": summary.headers.get("etag") } });
  assert.equal(unchanged.status, 304);
  assert.equal((await request(`/tasks/${task.id}/complete`, { method: "POST", body: "{}" })).status, 200);
  assert.equal((await (await request("/mobile/summary")).json()).counts.today, 0);
  assert.equal(worker.runtime.tasks.list({ queue: "user" })[0].title, "Decoy worker task");
  assert.equal(worker.nodeRegistry.enrollment(PHONE.id), null, "phone never needs a second worker enrollment");
});

test("main-issued enrollment exchanges, heartbeats and revokes through the worker", async (t) => {
  const { main, worker } = await pair(t);
  const issued = await fetch(main.url + "/nodes/enrollment-code", { method: "POST",
    headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: '{"platform":"mobile"}' });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  const phone = { id: `mobile:${randomUUID()}`, token: "n".repeat(43) };
  const exchange = await fetch(worker.url + "/nodes/enroll/exchange", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ code,
      platform: "mobile", nodeId: phone.id, nodeToken: phone.token, name: "New test phone" }) });
  assert.equal(exchange.status, 200);
  const heartbeat = await fetch(worker.url + "/nodes/heartbeat", { method: "POST",
    headers: { "content-type": "application/json", ...auth(phone) }, body: JSON.stringify({ nodeId: phone.id, role: "node" }) });
  assert.equal(heartbeat.status, 200);
  const revoke = await fetch(worker.url + "/nodes/revoke", { method: "POST",
    headers: { "content-type": "application/json", ...auth(phone) }, body: JSON.stringify({ nodeId: phone.id }) });
  assert.equal(revoke.status, 200);
  assert.equal(main.nodeRegistry.authenticate(phone.id, phone.token), false);
});

test("worker-only enrollment reports a main access error without revoking or returning local data", async (t) => {
  const { worker, request } = await pair(t);
  const local = { id: `mobile:${randomUUID()}`, token: "l".repeat(43) };
  worker.nodeRegistry.enroll(local.id, local.token, { platform: "mobile" });
  const response = await request("/mobile/summary", {}, local);
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, "main-pairing-required");
  assert.equal(worker.nodeRegistry.authenticate(local.id, local.token), true);
});

test("routing preserves main's scopes and worker's origin gate", async (t) => {
  const { request } = await pair(t);
  assert.equal((await request("/pending-actions", {}, WORKER)).status, 502);
  assert.equal((await request("/conversations/agent/messages", {}, WORKER)).status, 502);
  assert.equal((await request("/settings/models", {}, WORKER)).status, 502);
  assert.equal((await request("/mobile/summary", {}, { id: PHONE.id, token: "wrong" })).status, 502);
  assert.equal((await request("/mobile/summary", {}, { id: PHONE.id, token: "" })).status, 401);
  const blocked = await request("/tasks", { method: "POST", headers: { origin: "https://other.example" },
    body: '{"title":"Must not be created"}' });
  assert.equal(blocked.status, 403);
});

test("a main-issued phone reaches Supervisor through a worker without another enrollment", async (t) => {
  const { main, worker, request } = await pair(t);
  const response = await request("/fleet/api/state");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-openagi-data-source"), "main");
  assert.equal(worker.nodeRegistry.isEnrolled(PHONE.id), false);
  assert.equal((await fetch(main.url + "/fleet/api/state", { headers: auth(WORKER) })).status, 401);
});

test("main grants workspace proxy authority separately from a worker's operational token", async (t) => {
  const { main, worker, request } = await pair(t);
  const identity = readOrCreateIdentity(worker.dataDir);
  const proxyToken = "d".repeat(43);
  const enrollment = { nodeId: identity.nodeId, nodeToken: WORKER.token, ownerProxyToken: proxyToken };
  const enroll = (headers) => fetch(main.url + "/nodes/enroll", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(enrollment)
  });
  assert.equal((await enroll(auth(WORKER))).status, 401, "a worker cannot grant itself broader access");
  assert.equal((await enroll({ authorization: `Bearer ${OWNER}` })).status, 200);
  for (const route of ["/nodes/control/poll", "/nodes/enrollment-code"]) {
    assert.equal((await fetch(main.url + route, { method: "POST",
      headers: { ...auth({ id: identity.nodeId, token: proxyToken }), "content-type": "application/json" },
      body: "{}" })).status, 401, `the workspace proxy cannot access ${route}`);
  }
  writeNodeConfig({ remote: main.url, token: null, nodeToken: WORKER.token,
    nodeEnrollmentConfirmed: true, ownerProxyToken: proxyToken }, worker.dataDir);
  for (const route of ["/settings/models", "/mobile/summary"]) {
    assert.equal((await request(route, {}, { id: "ignored-local-id", token: OWNER })).status, 200);
    assert.equal((await request(route, {}, { id: identity.nodeId, token: WORKER.token })).status, 502);
  }
  const created = await request("/tasks", { method: "POST", body: JSON.stringify({ title: "Owner task", queue: "user" }) },
    { id: "ignored-local-id", token: OWNER });
  assert.equal(created.status, 200);
  assert.equal(main.runtime.tasks.list().some((task) => task.title === "Owner task"), true);
  assert.doesNotMatch(JSON.stringify(main.nodeRegistry.listEnrollments()), /ownerProxyTokenHash/);
  assert.equal((await fetch(main.url + "/nodes/enroll", { method: "POST",
    headers: { ...auth({ id: identity.nodeId, token: proxyToken }), "content-type": "application/json" },
    body: JSON.stringify(enrollment) })).status, 401, "the proxy cannot mint grants");
  main.nodeRegistry.revoke(identity.nodeId);
  assert.equal((await request("/mobile/summary", {}, { id: "ignored", token: OWNER })).status, 502);
});

async function server(t, handler) {
  const app = http.createServer(handler);
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { app.closeAllConnections(); app.close(resolve); }));
  return { app, url: `http://127.0.0.1:${app.address().port}` };
}

test("main outage never substitutes worker data", async (t) => {
  const { main, request } = await pair(t);
  await main.close();
  const response = await request("/tasks");
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, "main-unavailable");
});

test("a paired worker's owner can inspect local Codex callbacks without forwarding or touching the queue", async t => {
  const main = await boot(t);
  let workerDecision;
  let workerCallbackLive = true;
  const worker = await boot(t, {
    codingNodeEnabled: true,
    codingDirectOptions: {
      getAllowedNodes: () => new Set(["*"]),
      codexDriver: {
        sandbox: { status: () => ({ state: "ready", checkedAt: 1000 }) },
        runTurn: async ({ onApproval }) => {
          workerDecision = await onApproval({ kind: "command", command: "private worker command",
            isCallbackLive: () => workerCallbackLive });
          return { text: "done" };
        },
        interrupt() {}
      }
    }
  });
  worker.runtime.integrations = { list: () => [] };
  const hostNodeId = readOrCreateIdentity(worker.dataDir).nodeId;
  main.nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile" });
  worker.nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile" });
  worker.nodeRegistry.enroll(WORKER.id, WORKER.token, { platform: "openagi", ownerProxyToken: "x".repeat(43) });
  writeNodeConfig({ remote: main.url }, worker.dataDir);

  const dir = path.join(worker.dataDir, "coding", "approvals");
  const prior = new CodingApprovalStore({ dir });
  const stored = prior.raise({ chatId: "old-chat", sourceKind: "direct:codex", kind: "command", command: "private stored command" });
  const priorBytes = fs.readFileSync(prior.filePath, "utf8");
  const queueDir = path.join(worker.dataDir, "coding", "queues");
  fs.mkdirSync(queueDir, { recursive: true });
  const queueFile = path.join(queueDir, "old-chat.json");
  const queueBytes = JSON.stringify({ chatId: "old-chat", items: [{ status: "dispatching", text: "private prompt" }] });
  fs.writeFileSync(queueFile, queueBytes);

  const route = "/coding/api/direct/command-callbacks";
  const owner = { authorization: `Bearer ${OWNER}` };
  const read = (headers = owner, pathname = route, method = "GET") => fetch(worker.url + pathname, { method, headers });
  for (const headers of [{}, auth(PHONE), auth(WORKER), auth({ id: WORKER.id, token: "x".repeat(43) })]) {
    assert.equal((await read(headers)).status, 401);
  }
  assert.equal((await read({}, `${route}?token=${OWNER}`)).status, 401);
  assert.equal((await read(owner, route, "POST")).status, 405);
  const upstream = await read(auth(PHONE), "/coding/api/direct/status");
  assert.equal(upstream.headers.get("x-openagi-data-source"), "main");
  assert.deepEqual((await upstream.json()).direct.activeTurnChatIds, []);
  assert.equal((await (await read({}, "/health")).json()).codingCommandCallbacks, undefined);

  const expired = await (await read({ cookie: `openagi_token=${OWNER}` })).json();
  assert.deepEqual(expired.counts, { live: 0, resolving: 0, forwarded: 0, expired: 1, storedPending: 1 });
  assert.equal(expired.callbacks[0].approvalId, stored.approvalId);
  assert.equal(expired.readyForRestart, true);
  assert.equal(fs.readFileSync(prior.filePath, "utf8"), priorBytes);

  const dispatch = (operation, payload) => worker.runtime.nodeCapabilities.dispatch(hostNodeId, "coding-direct", operation, payload);
  const { turnId } = await dispatch("start_turn", { chatId: "worker-chat", provider: "codex" });
  assert.deepEqual((await (await read()).json()).workerCodexSandbox, { state: "ready", checkedAt: 1000 });
  const store = worker.runtime.getCodingDirectRunner({ create: true }).approvalStore;
  let localDecision;
  const local = store.raise({ chatId: "local-chat", sourceKind: "direct:codex", kind: "command",
    command: "private local command", onResolve: value => { localDecision = value.decision; } });
  const res = await read();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-openagi-data-source"), null);
  const body = await res.json();
  assert.equal(body.scope, "local");
  assert.equal(body.hostNodeId, hostNodeId);
  assert.equal(body.readyForRestart, false);
  assert.equal(worker.runtime.isBusyForRestart(), true);
  assert.deepEqual(body.counts, { live: 2, resolving: 0, forwarded: 0, expired: 1, storedPending: 2 });
  assert.doesNotMatch(JSON.stringify(body), /private (?:\w+ )?command|private prompt/);
  assert.equal(localDecision, undefined);
  assert.equal(workerDecision, undefined);
  assert.equal(fs.readFileSync(queueFile, "utf8"), queueBytes);

  const { codingCommandCallbacks: health } = await (await read(owner, "/health")).json();
  assert.deepEqual(health.counts, body.counts);
  assert.equal(health.callbacks, undefined);
  assert.equal(health.activity.workerTurns, 1);
  const workerRow = body.callbacks.find(row => row.source === "worker_turn");
  await store.resolve(local.approvalId, { decision: "deny", expectedRevision: 1 });
  await dispatch("resolve_approval", { turnId, approvalId: workerRow.approvalId, decision: "deny" });
  assert.equal(localDecision, "deny");
  assert.equal(workerDecision.decision, "deny");
  const after = await (await read()).json();
  assert.equal(after.counts.live, 0);
  assert.equal(after.counts.expired, 1);
  assert.equal(after.readyForRestart, true);

  workerDecision = undefined;
  const next = await dispatch("start_turn", { chatId: "worker-chat", provider: "codex" });
  const nextRow = (await (await read()).json()).callbacks.find(row => row.source === "worker_turn");
  workerCallbackLive = false;
  assert.equal((await (await read()).json()).counts.live, 0);
  assert.deepEqual(await dispatch("resolve_approval", {
    turnId: next.turnId, approvalId: nextRow.approvalId, decision: "approve"
  }), { ok: false, error: "approval_handler_unavailable" });
  assert.equal(workerDecision, undefined);
  await dispatch("interrupt", { turnId: next.turnId });
  assert.equal(workerDecision.decision, "deny");
  assert.equal(fs.readFileSync(queueFile, "utf8"), queueBytes);
});

test("forwarding is pinned, does not follow redirects and detects worker loops", async (t) => {
  const redirect = await server(t, (_req, res) => {
    res.writeHead(302, { location: "http://127.0.0.1:1", "set-cookie": "private=secret" }); res.end();
  });
  const proxy = await server(t, (req, res) => routeMainData(req, res, new URL(req.url, "http://worker"), {
    pairing: { remote: redirect.url }, ownerAuthenticated: false
  }));
  const response = await fetch(proxy.url + "/tasks", { headers: auth(PHONE) });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await fetch(proxy.url + "/tasks", { headers: { ...auth(PHONE), "x-openagi-main-hop": "1" } })).status, 508);
  assert.equal((await fetch(proxy.url + "/tasks")).status, 401);
});

test("SSE stays open across idle periods and sends main's events", async (t) => {
  const main = await server(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${PHONE.token}`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
    const timer = setTimeout(() => res.end("data: main event\n\n"), 100);
    res.on("close", () => clearTimeout(timer));
  });
  const proxy = await server(t, (req, res) => routeMainData(req, res, new URL(req.url, "http://worker"), {
    pairing: { remote: main.url }, ownerAuthenticated: false, timeoutMs: 30
  }));
  const response = await fetch(proxy.url + "/events", { headers: auth(PHONE) });
  assert.match(await response.text(), /data: main event/);
});

test("local owner token is never forwarded as main authority", async (t) => {
  const main = await server(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${WORKER.token}`);
    assert.equal(req.headers["x-openagi-node-id"], WORKER.id);
    assert.equal(req.url, "/tasks?queue=user", "local query tokens must not leave the worker");
    res.end("{}");
  });
  const proxy = await server(t, (req, res) => routeMainData(req, res, new URL(req.url, "http://worker"), {
    pairing: { remote: main.url, ownerProxyToken: WORKER.token, nodeToken: "x".repeat(43), nodeEnrollmentConfirmed: true },
    identity: { nodeId: WORKER.id }, ownerAuthenticated: true, ownerBearerAuthenticated: true
  }));
  assert.equal((await fetch(proxy.url + `/tasks?queue=user&token=${OWNER}`, {
    headers: { authorization: `Bearer ${OWNER}`, "x-openagi-node-id": PHONE.id }
  })).status, 200);
});

test("only shared workspace routes forward, with their allowed methods", () => {
  for (const route of ["/tasks", "/mobile/summary", "/workspace/persona", "/settings/models", "/lifelog/moments", "/fleet/api/state"]) {
    assert.equal(isMainDataRoute("GET", route), true, route);
  }
  for (const route of ["/nodes", "/nodes/control/poll", "/control/restart", "/tasks/a/b", "/tasks/../control/restart"]) {
    assert.equal(isMainDataRoute("GET", route), false, route);
  }
  assert.equal(isMainDataRoute("DELETE", "/message"), false);
  assert.equal(isMainDataRoute("POST", "/brief/focus/dismiss"), true);
  assert.equal(isMainDataRoute("POST", "/nodes/reconnect/request"), true);
  assert.equal(isMainDataRoute("GET", "/nodes/reconnect/requests"), true);
  assert.equal(isMainDataRoute("GET", "/nodes/reconnect/requests/123e4567-e89b-12d3-a456-426614174000"), true);
  assert.equal(isMainDataRoute("POST", "/nodes/reconnect/requests/123e4567-e89b-12d3-a456-426614174000/ack"), true);
  assert.equal(isMainDataRoute("POST", "/nodes/reconnect/requests/123e4567-e89b-12d3-a456-426614174000/approve"), true);
  assert.equal(isMainDataRoute("GET", "/nodes/reconnect/requests/not-a-request"), false);
});


test("forwarded fleet and transcript operations outlive the workspace read timeout", async (t) => {
  const main = await server(t, (_req, res) => setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}');
  }, 80));
  const proxy = await server(t, (req, res) => routeMainData(req, res, new URL(req.url, "http://worker"), {
    pairing: { remote: main.url }, ownerAuthenticated: false, timeoutMs: 10
  }));
  for (const route of ["/fleet/api/scan", "/fleet/api/questions/question-1", "/fleet/api/actions/action-1/send", "/fleet/api/threads/codex%3Athread-1/push", "/workspace/integrations/buildbetter/sync"]) {
    const response = await fetch(proxy.url + route, { method: "POST", headers: auth(PHONE) });
    assert.equal(response.status, 200, route);
  }
  assert.equal((await fetch(proxy.url + "/tasks", { headers: auth(PHONE) })).status, 502, "ordinary reads remain bounded");
});

test("desktop Inbox reads main with owner authority and never substitutes local review items", async t => {
  const { main, worker } = await pair(t);
  main.runtime.tasks.add({ queue: "user", title: "Main inbox task", bucket: "today" });
  worker.runtime.tasks.add({ queue: "user", title: "Decoy worker task", bucket: "today" });
  writeNodeConfig({ remote: main.url, token: OWNER }, worker.dataDir);
  const response = await fetch(worker.url + '/review-queue', { headers: { authorization: `Bearer ${OWNER}` } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-openagi-data-source'), 'main');
  const page = await response.json();
  assert.ok(page.items.some(x => x.title === 'Main inbox task'));
  assert.ok(!page.items.some(x => x.title === 'Decoy worker task'));
  writeNodeConfig({ remote: main.url, token: null }, worker.dataDir);
  const denied = await fetch(worker.url + '/review-queue', { headers: { authorization: `Bearer ${OWNER}` } });
  assert.equal(denied.status, 502);
  assert.equal((await denied.json()).error, 'main-pairing-required');
});

test("Inbox draft and suggestion destinations read and update main's records", async t => {
  const { main, worker } = await pair(t);
  writeNodeConfig({ remote: main.url, token: OWNER }, worker.dataDir);
  const draft = main.runtime.drafts.add({ title: "Main draft", body: "Main body" });
  worker.runtime.drafts.items.set(draft.id, { ...draft, title: "Worker draft" });
  for (const instance of [main, worker]) {
    const dir = path.join(instance.dataDir, "proactive", "suggestions");
    fs.mkdirSync(dir, { recursive: true });
    instance.runtime.proactiveObserver = { dataDir: instance.dataDir };
    fs.writeFileSync(path.join(dir, "prop_shared.json"), JSON.stringify({
      id: "prop_shared", title: instance === main ? "Main suggestion" : "Worker suggestion",
      status: "pending", category: "knowledge", proposedAt: new Date().toISOString()
    }));
  }
  const request = (route, init = {}) => fetch(worker.url + route, {
    ...init, headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }
  });
  const drafts = await request("/drafts?status=pending");
  assert.equal(drafts.headers.get("x-openagi-data-source"), "main");
  assert.equal((await drafts.json())[0].title, "Main draft");
  const suggestions = await request("/proactive/suggestions?id=prop_shared");
  assert.equal((await suggestions.json())[0].title, "Main suggestion");
  assert.equal((await request(`/drafts/${draft.id}`, { method: "PATCH", body: '{"body":"Edited on main"}' })).status, 200);
  assert.equal(main.runtime.drafts.get(draft.id).body, "Edited on main");
  assert.equal((await request(`/drafts/${draft.id}/discard`, { method: "POST" })).status, 200);
  assert.equal(main.runtime.drafts.get(draft.id).status, "discarded");
  assert.equal(worker.runtime.drafts.get(draft.id).status, "pending");
  assert.equal(worker.runtime.drafts.get(draft.id).body, "Main body");
  assert.equal((await request("/proactive/suggestions/prop_shared/dismiss", { method: "POST" })).status, 200);
  const read = instance => JSON.parse(fs.readFileSync(path.join(instance.dataDir, "proactive", "suggestions", "prop_shared.json")));
  assert.equal(read(main).status, "dismissed");
  assert.equal(read(worker).status, "pending");
});

test("Inbox cleanup and run status target main, preserving scope and origin checks", async t => {
  const { main, worker, request } = await pair(t);
  const calls = [];
  for (const [name, instance] of [["main", main], ["worker", worker]]) {
    instance.runtime.cron.listJobs = () => [{ id: "backlog-triage" }];
    instance.runtime.cron.runJobNow = (_handler, id) => {
      calls.push([name, id]);
      return { started: true, runId: "fixture-run", promise: Promise.resolve({ status: "ok", runId: "fixture-run", result: { source: name } }) };
    };
    instance.runtime.cron.getRun = () => ({ runId: "fixture-run", status: "ok", result: { source: name } });
  }
  writeNodeConfig({ remote: main.url, token: OWNER }, worker.dataDir);
  const headers = { authorization: `Bearer ${OWNER}`, "content-type": "application/json" };
  const run = await fetch(worker.url + "/cron/backlog-triage/run", { method: "POST", headers, body: "{}" });
  assert.equal(run.status, 200);
  assert.equal((await run.json()).result.source, "main");
  main.runtime.cron.runJobNow = () => ({ started: true, runId: "fixture-run", promise: new Promise(() => {}) });
  const accepted = await fetch(worker.url + "/cron/backlog-triage/run?wait=0", { method: "POST", headers, body: "{}" });
  assert.equal(accepted.status, 202);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.poll, "/cron/runs/fixture-run?source=main");
  const poll = await fetch(worker.url + acceptedBody.poll, { headers });
  assert.equal(poll.headers.get("x-openagi-data-source"), "main");
  assert.equal((await poll.json()).result.source, "main");
  const localPoll = await fetch(worker.url + "/cron/runs/fixture-run", { headers });
  assert.equal((await localPoll.json()).result.source, "worker", "ordinary worker cron polling stays local");
  for (const route of ["/review-queue", "/drafts", "/proactive/suggestions", "/cron/runs/fixture-run?source=main"]) {
    assert.equal((await request(route, {}, WORKER)).status, 502, route);
  }
  assert.equal((await request("/cron/backlog-triage/run", { method: "POST", body: "{}" }, WORKER)).status, 502);
  assert.equal((await fetch(worker.url + "/cron/backlog-triage/run", {
    method: "POST", headers: { ...headers, origin: "https://other.example" }, body: "{}"
  })).status, 403);
  assert.deepEqual(calls, [["main", "backlog-triage"]]);
});

test("Inbox forwarding is restricted to supported routes and methods", () => {
  for (const [method, route] of [
    ["GET", "/drafts"], ["PATCH", "/drafts/draft-1"],
    ...["approve", "discard", "stop-asking", "send"].map(action => ["POST", `/drafts/draft-1/${action}`]),
    ["GET", "/proactive/suggestions"], ["GET", "/proactive/suggestions/prop-1/outcome"],
    ...["accept", "reject", "dismiss"].map(action => ["POST", `/proactive/suggestions/prop-1/${action}`]),
    ["POST", "/cron/backlog-triage/run"]
  ]) assert.equal(isMainDataRoute(method, route), true, `${method} ${route}`);
  for (const [method, route] of [
    ["POST", "/drafts"], ["DELETE", "/drafts/draft-1"], ["POST", "/drafts/draft-1/unknown"],
    ["POST", "/proactive/observe"], ["POST", "/proactive/suggestions/prop-1/unknown"],
    ["POST", "/cron/other/run"], ["POST", "/cron/runs/run-1"], ["GET", "/cron/runs"], ["GET", "/cron/runs/run-1"]
  ]) assert.equal(isMainDataRoute(method, route), false, `${method} ${route}`);
  assert.equal(isMainDataRoute("GET", "/cron/runs/run-1", new URLSearchParams("source=main")), true);
});

test("draft delivery capabilities come from main while channel setup stays local", async t => {
  const previous = process.env.OPENAGI_AUTH_TOKEN;
  process.env.OPENAGI_AUTH_TOKEN = OWNER;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAGI_AUTH_TOKEN;
    else process.env.OPENAGI_AUTH_TOKEN = previous;
  });
  const { main, worker, request } = await pair(t);
  writeNodeConfig({ remote: main.url, token: OWNER }, worker.dataDir);
  main.runtime.channels.telegram.status = () => ({ configured: true });
  worker.runtime.channels.telegram.status = () => ({ configured: false });
  const headers = { authorization: `Bearer ${OWNER}` };
  const remote = await fetch(worker.url + "/channels?source=main", { headers });
  assert.equal(remote.status, 200);
  assert.equal(remote.headers.get("x-openagi-data-source"), "main");
  assert.equal((await remote.json()).telegram.configured, true);
  const local = await fetch(worker.url + "/channels", { headers });
  assert.equal((await local.json()).telegram.configured, false);
  assert.equal((await request("/channels?source=main", {}, WORKER)).status, 502,
    "routing never grants worker credentials owner channel access");
  const dashboard = await fetch(worker.url + "/", { headers });
  assert.match(await dashboard.text(), /isTodayView \? fetchJson\("\/channels\?source=main"\)/);
  assert.equal(isMainDataRoute("POST", "/channels", new URLSearchParams("source=main")), false);
  assert.equal(isMainDataRoute("GET", "/channels/telegram/pairing-code", new URLSearchParams("source=main")), false);
});

test("Mac supervisor workspace /message payload passes main's worker proxy allowlist and persists attachments", async (t) => {
  const clientSwift = fs.readFileSync(
    path.resolve(import.meta.dirname, "../mac/Sources/OpenAGI/Workspace/SharedSupervisorClient.swift"),
    "utf8"
  );
  const buildBlock = clientSwift.match(/static func buildMessagePayload\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.ok(buildBlock.length > 0, "SharedSupervisorClient.buildMessagePayload must exist");
  assert.match(buildBlock, /"thread"\s*\]\s*=\s*"supervisor"/);
  assert.doesNotMatch(buildBlock, /"metadata"\s*[:\]]|"channel"\s*[:\]]|"agentId"\s*[:\]]/);

  const prevToken = process.env.OPENAGI_AUTH_TOKEN;
  process.env.OPENAGI_AUTH_TOKEN = OWNER;
  t.after(() => {
    if (prevToken === undefined) delete process.env.OPENAGI_AUTH_TOKEN;
    else process.env.OPENAGI_AUTH_TOKEN = prevToken;
  });

  const { main, worker } = await pair(t);
  const identity = readOrCreateIdentity(worker.dataDir);
  const proxyToken = "m".repeat(43);
  main.nodeRegistry.enroll(identity.nodeId, WORKER.token, {
    platform: "openagi",
    name: "Spencer Mac",
    ownerProxyToken: proxyToken
  });
  writeNodeConfig({
    remote: main.url,
    token: null,
    nodeToken: WORKER.token,
    nodeEnrollmentConfirmed: true,
    ownerProxyToken: proxyToken
  }, worker.dataDir);

  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xd9]).toString("base64");
  const ownerHeaders = { authorization: `Bearer ${OWNER}`, "content-type": "application/json" };

  // Any client-supplied metadata/channel/agentId is rejected by main's requestNodeId gate.
  const rejected = await fetch(worker.url + "/message", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ text: "Bad", thread: "supervisor", metadata: { sourceName: "Mac" } })
  });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, "node message contains unsupported fields");

  // Allowlisted Mac payload (text, from, thread, attachments) succeeds and lands in devices:supervisor:main.
  const sent = await fetch(worker.url + "/message", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      text: "Check screenshot",
      from: "mac-supervisor",
      thread: "supervisor",
      attachments: [{
        id: "img_test123",
        name: "screen.jpg",
        mimeType: "image/jpeg",
        data: sampleJpeg,
        thumbnail: sampleJpeg
      }]
    })
  });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).reply, "Main's reply");

  const historyRes = await fetch(worker.url + "/conversations/supervisor/messages?limit=10", {
    headers: { authorization: `Bearer ${OWNER}` }
  });
  assert.equal(historyRes.status, 200);
  const history = await historyRes.json();
  const userTurn = history.messages.find((m) => m.role === "user");
  assert.equal(userTurn?.text, "Check screenshot");
  assert.equal(userTurn?.attachments?.[0]?.id, "img_test123");
  assert.equal(userTurn?.attachments?.[0]?.thumbnail, sampleJpeg);
});

test("proxied /mobile/mirror preserves gzip encoding, Vary, content-based ETag, and 304", async (t) => {
  const { main, worker } = await pair(t);
  const { gunzipSync } = await import("node:zlib");
  const pad = "mirror-word-".repeat(60);
  const mems = Array.from({ length: 40 }, (_, i) =>
    main.runtime.memory.remember({ content: `mirror item ${i} A ${pad}`, tags: ["mirror"], source: "user" }, { tier: "long" })
  );
  const mem = mems[0];
  const rawReq = (headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(`${worker.url}/mobile/mirror`, {
      method: "GET",
      headers: { ...auth(PHONE), ...headers }
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

  const first = await rawReq({ "accept-encoding": "gzip" });
  assert.equal(first.status, 200);
  assert.equal(first.headers["x-openagi-data-source"], "main");
  assert.equal(first.headers["content-encoding"], "gzip");
  assert.equal(first.headers.vary, "Accept-Encoding");
  assert.match(first.headers.etag ?? "", /^W\/"mirror-[0-9a-f]{32}"$/);
  assert.equal(first.body.length, Number(first.headers["content-length"]));
  const parsed1 = JSON.parse(gunzipSync(first.body).toString("utf8"));
  assert.equal(parsed1.source.cursor, first.headers.etag.slice('W/"mirror-'.length, -1));
  assert.ok(first.body.length < 5_000, `expected gzip payload <5KB, got ${first.body.length}`);

  const notMod = await rawReq({ "accept-encoding": "gzip", "if-none-match": `"other", ${first.headers.etag}` });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.headers.etag, first.headers.etag);
  assert.equal(notMod.headers["content-encoding"], undefined);

  // Content edit with identical memory count MUST produce a different ETag.
  main.runtime.memory.items.delete(mem.id);
  main.runtime.memory.remember({ content: `mirror item 0 B ${pad}`, tags: ["mirror"], source: "user" }, { tier: "long" });
  const second = await rawReq({ "accept-encoding": "gzip", "if-none-match": first.headers.etag });
  assert.equal(second.status, 200);
  assert.notEqual(second.headers.etag, first.headers.etag);
  assert.equal(second.headers["content-encoding"], "gzip");
});
