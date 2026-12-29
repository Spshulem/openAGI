import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createDefaultRuntime } from "../src/abi-runtime.js";
import { WorkbenchClient } from "../src/integrations/workbench-client.js";
import { listWorkbenchThreads, deliverWorkbench } from "../src/fleet/sources/workbench.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { NodeRegistry } from "../src/node-registry.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wb-fleet-"));
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(data); }
  };
}

function buildMockWorkbenchClient(dir, { onPostMessage, onPatchInbox } = {}) {
  const jwt = makeFakeJwt({ sub: "user-spencer", email: "spencer@buildbetter.app", exp: Math.floor(Date.now() / 1000) + 3600 });
  const client = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "no-runner.json"),
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      const table = u.pathname.replace("/rest/v1/", "");
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      if (table === "benches") {
        return jsonResponse([{ id: "b1", slug: "bb", name: "BuildBetter", repo_url: "https://github.com/buildbetter-app/app", archived_at: null }]);
      }
      if (table === "profiles") {
        return jsonResponse([{ id: "user-spencer", display_name: "Spencer", email: "spencer@buildbetter.app" }]);
      }
      if (table === "items") {
        return jsonResponse([{ id: "it-1", bench_id: "b1", number: 17, title: "Improve search", stage: "building", branch: "feat/search", archived_at: null, updated_at: "2026-12-08T01:00:00Z" }]);
      }
      if (table === "artifacts") {
        return jsonResponse([{ id: "art-1", item_id: "it-1", kind: "pr", title: "PR #99", url: "https://github.com/buildbetter-app/app/pull/99", meta: { number: 99 } }]);
      }
      if (table === "sessions") {
        return jsonResponse([{
          id: "sess-wb-1",
          item_id: "it-1",
          scope: "item",
          owner_id: "user-spencer",
          title: "Search indexing",
          status: "waiting",
          agent_role: "builder",
          branch: "feat/search",
          status_note: "Waiting on schema choice",
          updated_at: "2026-12-08T02:00:00Z"
        }]);
      }
      if (table === "inbox_items" && method === "GET") {
        return jsonResponse([{
          id: "inb-42",
          user_id: "user-spencer",
          session_id: "sess-wb-1",
          item_id: "it-1",
          kind: "decision",
          title: "Use pgvector or FTS?",
          status: "open",
          body: { context: "FTS is zero-dependency; pgvector adds semantic recall.", options: ["Use FTS", "Use pgvector"] },
          created_at: "2026-12-08T02:00:00Z"
        }]);
      }
      if (table === "inbox_items" && method === "PATCH") {
        onPatchInbox?.(body);
        return jsonResponse([{ id: "inb-42", ...body }]);
      }
      if (table === "messages" && method === "GET") {
        return jsonResponse([
          { id: "m2", session_id: "sess-wb-1", author_type: "agent", author_id: null, kind: "text", body: { text: "Should we use FTS or pgvector?" }, created_at: "2026-12-08T01:59:00Z" },
          { id: "m1", session_id: "sess-wb-1", author_type: "human", author_id: "user-spencer", kind: "text", body: { text: "Build fast search" }, created_at: "2026-12-08T01:50:00Z" }
        ]);
      }
      if (table === "messages" && method === "POST") {
        onPostMessage?.(body);
        return jsonResponse([{ id: "m3", ...body }]);
      }
      return jsonResponse([]);
    }
  });
  client.saveLiveAuth({ url: "https://example.supabase.co", anonKey: "anon-k", accessToken: jwt });
  return client;
}

test("createDefaultRuntime dynamically registers the 4 consolidated workbench_* tools within the 128-tool cap", () => {
  const dir = tmpDir();
  const unconfigured = createDefaultRuntime({ dataDir: dir });
  assert.deepEqual(unconfigured.tools.list().map((t) => t.name).filter((n) => n.startsWith("workbench_")), []);

  const wbClient = buildMockWorkbenchClient(dir);
  const configured = createDefaultRuntime({ dataDir: dir, workbenchClient: wbClient });
  const wbTools = configured.tools.list().map((t) => t.name).filter((n) => n.startsWith("workbench_")).sort();
  assert.deepEqual(wbTools, ["workbench_manage", "workbench_read", "workbench_runner", "workbench_session"]);
  assert.ok(configured.tools.list().length <= 126, `expected <= 126 tools to leave room for MCP, got ${configured.tools.list().length}`);
});

test("all 4 workbench_* tools bind cleanly to every real WorkbenchClient method", async () => {
  const dir = tmpDir();
  const wbClient = buildMockWorkbenchClient(dir);
  const calls = [];
  const spy = (name, ret = { ok: true }) => {
    assert.equal(typeof wbClient[name], "function", `WorkbenchClient.${name} must exist`);
    wbClient[name] = async (...args) => { calls.push({ name, args }); return ret; };
  };
  for (const m of [
    "overview", "listItems", "getItem", "readSession", "readTimeline", "listDecisions",
    "listTasks", "listInitiatives", "listSchedules", "listRunners",
    "sendMessage", "startSession", "answerDecision", "postTimeline",
    "createItem", "moveStage", "manageTask", "manageInitiative", "manageBench", "callRunner"
  ]) spy(m);

  const rt = createDefaultRuntime({ dataDir: dir, workbenchClient: wbClient });
  const callTool = async (name, args) => {
    const res = await rt.tools.invoke(name, args, { confirmed: true });
    assert.equal(res.ok, true, `${name}(${JSON.stringify(args)}) failed: ${res.error}`);
  };
  for (const view of ["overview", "items", "item", "session", "timeline", "decisions", "tasks", "initiatives", "schedules", "runner_status"]) {
    await callTool("workbench_read", { view, ref: "BB-17", sessionId: "sess-wb-1", search: "foo", status: "all", limit: 15 });
  }
  for (const action of ["send_message", "start_session", "answer_decision", "post_timeline"]) {
    await callTool("workbench_session", { action, sessionId: "sess-wb-1", message: "hello", ref: "BB-17", decisionId: "inb-1", choice: "Yes" });
  }
  for (const action of ["create_item", "move_stage", "manage_task", "manage_initiative", "manage_bench"]) {
    await callTool("workbench_manage", { action, bench: "bb", ref: "BB-17", title: "T", stage: "Review", taskAction: "create", listName: "Todo", text: "X", initiativeAction: "create", name: "Q1", benchAction: "update" });
  }
  await callTool("workbench_runner", { method: "agents", args: [] });

  const calledNames = new Set(calls.map((c) => c.name));
  assert.equal(calledNames.size, 20);
  const tlCall = calls.find((c) => c.name === "readTimeline");
  assert.equal(tlCall.args.length, 2);
  assert.equal(tlCall.args[1].limit, 15);
  const taskCall = calls.find((c) => c.name === "manageTask");
  assert.equal(taskCall.args[0].listTitle, "Todo");
  const decCall = calls.find((c) => c.name === "listDecisions");
  assert.equal(decCall.args[0].includeDone, true);
});

test("Workbench fleet source discovers sessions, pendingCard, and delivers replies even under paseo.only", async () => {
  const dir = tmpDir();
  const posted = [];
  const patched = [];
  const wbClient = buildMockWorkbenchClient(dir, {
    onPostMessage: (b) => posted.push(b),
    onPatchInbox: (b) => patched.push(b)
  });

  const threads = await listWorkbenchThreads({ workbench: { enabled: true } }, { client: wbClient });
  assert.equal(threads.length, 1);
  const t = threads[0];
  assert.equal(t.key, "workbench:sess-wb-1");
  assert.equal(t.kind, "workbench");
  assert.equal(t.workspace, "BuildBetter");
  assert.deepEqual(t.prRefs, ["buildbetter-app/app#99"]);
  assert.equal(t.openChat.workbenchPath, "/b/bb/17/s/sess-wb-1");
  assert.equal(t.meta.pendingCard.app, "workbench");
  assert.equal(t.meta.pendingCard.inboxId, "inb-42");
  assert.match(t.meta.pendingCard.items[0].question, /Use pgvector or FTS\?/);
  assert.deepEqual(t.meta.pendingCard.items[0].options, ["Use FTS", "Use pgvector"]);

  // Supervisor tick with paseo.only = true MUST keep Workbench threads in scope (not excluded as paseo-migrated).
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { workbench: wbClient },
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
      listPaseoThreads: async () => [],
      listWorkbenchThreads: async (cfg, opts) => listWorkbenchThreads(cfg, opts),
      workbenchDelivery: (opts) => deliverWorkbench({ ...opts, client: wbClient })
    }
  });

  const snap = await sup.tick("test");
  const wbRow = snap.threads.find((row) => row.key === "workbench:sess-wb-1");
  assert.ok(wbRow, "Workbench thread should appear in supervisor snapshot under paseo.only");
  assert.equal(wbRow.excluded ?? null, null);
  assert.equal(snap.workbench.discovered, 1);

  // Sending a direct owner message routes via workbench-send.
  const sent = await sup.sendOwnerMessage("workbench:sess-wb-1", "Go ahead with FTS first.");
  assert.equal(sent.delivery.status, "sent");
  assert.equal(sent.delivery.route, "workbench-send");
  assert.ok(posted.some((m) => m.session_id === "sess-wb-1" && String(m.body?.text ?? "").includes("Go ahead with FTS first.")));

  // Delivering an explicit decision choice resolves the inbox item.
  const decisionDelivery = await deliverWorkbench({ thread: t, ownerChoice: "Use FTS", client: wbClient });
  assert.equal(decisionDelivery.status, "sent");
  assert.ok(patched.some((p) => p.status === "done"));

  // Reading conversation transcript works cleanly.
  const conv = await sup.threadConversation("workbench:sess-wb-1");
  assert.ok(conv && Array.isArray(conv.messages) && conv.messages.length >= 2);
});

test("/integrations/workbench/* enforces inbound trust boundary (rejects unauth & mobile, allows owner & desktop owner-proxy)", async () => {
  const dir = tmpDir();
  const prevToken = process.env.OPENAGI_AUTH_TOKEN;
  process.env.OPENAGI_AUTH_TOKEN = "owner-secret-token-123";
  const runtime = createDefaultRuntime({ dataDir: dir });
  const registry = new NodeRegistry({ dir: path.join(dir, "nodes") });
  const desktopNodeToken = randomBytes(32).toString("base64url");
  const desktopOwnerProxy = randomBytes(32).toString("base64url");
  const mobileNodeToken = randomBytes(32).toString("base64url");
  const mobileOwnerProxy = randomBytes(32).toString("base64url");
  registry.enroll("desktop-mac-1", desktopNodeToken, { name: "Mac", platform: "darwin", ownerProxyToken: desktopOwnerProxy });
  registry.enroll("iphone-1", mobileNodeToken, { name: "iPhone", platform: "mobile", ownerProxyToken: mobileOwnerProxy });

  const app = createHostedInterface(runtime, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    authToken: "owner-secret-token-123",
    tickerMs: 0,
    nodeControlEnabled: false,
    nodeRegistry: registry
  });
  const { url: base } = await app.listen();
  const validJwt = makeFakeJwt({ sub: "user-spencer", email: "spencer@buildbetter.app", exp: Math.floor(Date.now() / 1000) + 3600 });

  try {
    // 1. Unauthenticated -> 401
    const rUnauth = await fetch(`${base}/integrations/workbench/status`);
    assert.equal(rUnauth.status, 401);

    // 2. Mobile token -> 401
    const rMobile = await fetch(`${base}/integrations/workbench/auth`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openagi-node-id": "iphone-1",
        authorization: `Bearer ${mobileOwnerProxy}`
      },
      body: JSON.stringify({ url: "https://example.supabase.co", anonKey: "anon", accessToken: validJwt })
    });
    assert.equal(rMobile.status, 401);

    // 3. Desktop node with regular nodeToken (NOT ownerProxyToken) -> 401
    const rRegularNode = await fetch(`${base}/integrations/workbench/auth`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openagi-node-id": "desktop-mac-1",
        authorization: `Bearer ${desktopNodeToken}`
      },
      body: JSON.stringify({ url: "https://example.supabase.co", anonKey: "anon", accessToken: validJwt })
    });
    assert.equal(rRegularNode.status, 401);

    // 4. Desktop node with ownerProxyToken -> 200
    const rDesktopProxy = await fetch(`${base}/integrations/workbench/auth`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openagi-node-id": "desktop-mac-1",
        authorization: `Bearer ${desktopOwnerProxy}`
      },
      body: JSON.stringify({ url: "https://example.supabase.co", anonKey: "anon-key", accessToken: validJwt })
    });
    assert.equal(rDesktopProxy.status, 200);
    const proxyJson = await rDesktopProxy.json();
    assert.equal(proxyJson.configured, true);
    assert.equal(proxyJson.email, "spencer@buildbetter.app");
    assert.equal(runtime.tools.has("workbench_read"), true);
    assert.equal(runtime.tools.has("workbench_session"), true);
    assert.equal(runtime.tools.has("workbench_manage"), true);
    assert.equal(runtime.tools.has("workbench_runner"), true);

    // 5. Owner bearer token -> 200 on status + disconnect
    const rStatus = await fetch(`${base}/integrations/workbench/status`, {
      headers: { authorization: "Bearer owner-secret-token-123" }
    });
    assert.equal(rStatus.status, 200);
    const statusJson = await rStatus.json();
    assert.equal(statusJson.configured, true);

    const rDisc = await fetch(`${base}/integrations/workbench/disconnect`, {
      method: "POST",
      headers: { authorization: "Bearer owner-secret-token-123" }
    });
    assert.equal(rDisc.status, 200);
    const discJson = await rDisc.json();
    assert.equal(discJson.configured, false);
  } finally {
    await app.close();
    if (prevToken === undefined) delete process.env.OPENAGI_AUTH_TOKEN;
    else process.env.OPENAGI_AUTH_TOKEN = prevToken;
  }
});

test("listWorkbenchThreads works over local/self-hosted workbench-server transport", async () => {
  const dir = tmpDir();
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const wbClient = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "no-runner.json"),
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      const method = init.method || "GET";
      if (u.pathname === "/benches") {
        return jsonResponse([{ id: "b1", key: "BLD", slug: "build", name: "Build", pack: "build", repo_url: "https://github.com/buildbetter-app/workbench" }]);
      }
      if (u.pathname === "/profiles") {
        return jsonResponse([{ id: "usr-local", name: "Shooby" }]);
      }
      if (u.pathname === "/sessions/query" && method === "POST") {
        return jsonResponse([{
          id: "sess-srv-1",
          item_id: "it-srv-1",
          scope: "item",
          owner_id: "usr-local",
          title: "Server sync",
          status: "waiting",
          agent_role: "builder",
          branch: "wb/9-sync",
          status_note: "Waiting on decision",
          updated_at: futureIso
        }]);
      }
      if (u.pathname === "/items") {
        return jsonResponse([{ id: "it-srv-1", bench_id: "b1", number: 9, title: "Sync fleet", stage: "Building", branch: "wb/9-sync", updated_at: futureIso }]);
      }
      if (u.pathname === "/items/it-srv-1/artifacts") {
        return jsonResponse([]);
      }
      if (u.pathname === "/inbox") {
        return jsonResponse([{
          id: "inb-srv-1",
          user_id: "usr-local",
          session_id: "sess-srv-1",
          item_id: "it-srv-1",
          kind: "decision",
          title: "Enable Stage 3?",
          status: "open",
          body: { options: ["Yes", "No"] },
          created_at: futureIso
        }]);
      }
      if (u.pathname === "/sessions/sess-srv-1/messages") {
        return jsonResponse({
          messages: [
            { id: "m1", session_id: "sess-srv-1", author_type: "user", author_id: "usr-local", kind: "text", body: { text: "Sync fleet" }, created_at: "2026-12-16T01:00:00Z" },
            { id: "m2", session_id: "sess-srv-1", author_type: "agent", author_id: null, kind: "text", body: { text: "Should I enable Stage 3?" }, created_at: "2026-12-16T01:01:00Z" }
          ]
        });
      }
      return jsonResponse([]);
    }
  });
  wbClient.saveLiveAuth({
    transport: "server",
    url: "http://127.0.0.1:8787",
    accessToken: "local-token-123",
    userId: "usr-local"
  });

  const threads = await listWorkbenchThreads({}, { client: wbClient });
  assert.equal(threads.length, 1);
  assert.equal(threads[0].key, "workbench:sess-srv-1");
  assert.equal(threads[0].meta?.pendingCard?.headline, "Enable Stage 3?");
  assert.equal(threads[0].meta?.conversation?.length, 2);
});

test("server transport iterates active workspaces, forwards x-workbench-workspace, dedupes sessions, and routes delivery", async () => {
  const dir = tmpDir();
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const seenHeaders = [];
  const wbClient = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "no-runner.json"),
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      const method = init.method || "GET";
      const ws = init.headers?.["x-workbench-workspace"] || init.headers?.get?.("x-workbench-workspace") || null;
      seenHeaders.push({ path: u.pathname, method, ws });

      if (u.pathname === "/auth/me") {
        return jsonResponse({ id: "usr-local", email: "spencer@buildbetter.app", name: "Spencer" });
      }
      if (u.pathname === "/workspaces") {
        return jsonResponse([
          { id: "w-def", slug: "default", name: "BuildBetter", status: "active" },
          { id: "w-cl", slug: "contextlimit", name: "ContextLimit", status: "active" },
          { id: "w-arch", slug: "old", name: "Archived", status: "archived" }
        ]);
      }
      if (u.pathname === "/profiles") {
        return jsonResponse([{ id: "usr-local", name: "Spencer" }]);
      }
      if (u.pathname === "/benches") {
        if (ws === "contextlimit") {
          return jsonResponse([{ id: "b-gam", slug: "games", key: "GAM", name: "Games", pack: "build" }]);
        }
        return jsonResponse([{ id: "b-bld", slug: "build", key: "BLD", name: "Build", pack: "build" }]);
      }
      if (u.pathname === "/sessions/query" && method === "POST") {
        if (ws === "contextlimit") {
          return jsonResponse([
            { id: "sess-dup", item_id: "it-def", scope: "item", owner_id: "usr-local", title: "Dup", status: "idle", agent_role: "lead", updated_at: futureIso },
            { id: "sess-cl", item_id: "it-cl", scope: "item", owner_id: "usr-local", title: "TitansRTS audit", status: "waiting", agent_role: "lead", updated_at: futureIso }
          ]);
        }
        return jsonResponse([
          { id: "sess-dup", item_id: "it-def", scope: "item", owner_id: "usr-local", title: "Dup", status: "idle", agent_role: "lead", updated_at: futureIso }
        ]);
      }
      if (u.pathname === "/items") {
        if (ws === "contextlimit") {
          return jsonResponse([{ id: "it-cl", bench_id: "b-gam", number: 2, title: "TitansRTS", stage: "In progress" }]);
        }
        return jsonResponse([{ id: "it-def", bench_id: "b-bld", number: 1, title: "Build item", stage: "In progress" }]);
      }
      if (u.pathname.endsWith("/artifacts")) return jsonResponse([]);
      if (u.pathname === "/inbox") {
        if (ws === "contextlimit") {
          return jsonResponse([{
            id: "inb-cl-1",
            user_id: "usr-local",
            session_id: "sess-cl",
            item_id: "it-cl",
            kind: "decision",
            title: "Approve TitansRTS plan?",
            status: "open",
            body: { options: ["Approve", "Hold"] },
            created_at: futureIso
          }]);
        }
        return jsonResponse([]);
      }
      if (u.pathname === "/inbox/inb-cl-1") {
        return jsonResponse({ id: "inb-cl-1", status: "open", title: "Approve TitansRTS plan?", session_id: "sess-cl", body: { options: ["Approve", "Hold"] } });
      }
      if (u.pathname === "/inbox/inb-cl-1/resolve" && method === "POST") {
        return jsonResponse({ applied: true, choice: "Approve" });
      }
      if (u.pathname === "/sessions/sess-cl") {
        return jsonResponse({ id: "sess-cl", item_id: "it-cl", scope: "item", owner_id: "usr-local", title: "TitansRTS audit", status: "idle", agent_role: "lead", updated_at: futureIso });
      }
      if (u.pathname === "/sessions/sess-cl/messages" && method === "POST") {
        return jsonResponse({ id: "msg-cl-1", delivered: true });
      }
      if (u.pathname.endsWith("/messages")) {
        return jsonResponse({ messages: [] });
      }
      return jsonResponse([]);
    }
  });
  wbClient.saveLiveAuth({
    transport: "server",
    url: "http://127.0.0.1:8787",
    accessToken: "local-token-123",
    userId: "usr-local"
  });

  const threads = await listWorkbenchThreads({}, { client: wbClient });
  assert.equal(threads.length, 2, "dedupes sess-dup and skips archived workspace");
  const clThread = threads.find((t) => t.id === "sess-cl");
  assert.ok(clThread);
  assert.equal(clThread.meta.workbenchWorkspace, "contextlimit");
  assert.equal(clThread.meta.workbenchWorkspaceName, "ContextLimit");
  assert.equal(seenHeaders.some((h) => h.ws === "old"), false);

  const sent = await deliverWorkbench({ config: {}, thread: clThread, text: "Check PR #7", client: wbClient });
  assert.equal(sent.status, "sent");
  assert.ok(seenHeaders.some((h) => h.path === "/sessions/sess-cl/messages" && h.method === "POST" && h.ws === "contextlimit"));

  const answered = await deliverWorkbench({ config: {}, thread: clThread, ownerChoice: "Approve", client: wbClient });
  assert.equal(answered.status, "sent");
  assert.ok(seenHeaders.some((h) => h.path === "/inbox/inb-cl-1/resolve" && h.method === "POST" && h.ws === "contextlimit"));
});

test("listWorkbenchThreads exposes native session ids and mergeThreads deduplicates matching Paseo/legacy threads while keeping live asks", async (t) => {
  const { mergeThreads } = await import("../src/fleet/classify.js");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-dedup-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const wbClient = new WorkbenchClient({
    dataDir,
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === "/auth/me") return jsonResponse({ id: "usr-local", email: "owner@example.com" });
      if (u.pathname === "/workspaces") return jsonResponse([{ slug: "default", name: "Default", archived_at: null }]);
      if (u.pathname === "/benches") return jsonResponse([{ id: "b-1", slug: "build", key: "BLD", name: "Build" }]);
      if (u.pathname === "/sessions/query") {
        return jsonResponse([{
          id: "wb-sess-1",
          item_id: "it-1",
          owner_id: "usr-local",
          title: "Migrated session",
          status: "idle",
          agent_role: "builder",
          harness_session_id: "native-111",
          sdk_session_id: "sdk-222",
          updated_at: "2026-12-29T12:00:00Z"
        }]);
      }
      if (u.pathname === "/items") return jsonResponse([{ id: "it-1", bench_id: "b-1", number: 1, title: "Item 1" }]);
      return jsonResponse([]);
    }
  });
  wbClient.saveLiveAuth({ transport: "server", url: "http://127.0.0.1:8787", accessToken: "tok", userId: "usr-local" });
  const wbThreads = await listWorkbenchThreads({}, { client: wbClient });
  assert.equal(wbThreads[0].meta.workbenchHarnessSessionId, "native-111");
  assert.equal(wbThreads[0].meta.workbenchSdkSessionId, "sdk-222");

  const merged = mergeThreads({
    workbench: [wbThreads[0], { ...wbThreads[0] }],
    paseo: [
      { key: "paseo:s1.a", kind: "paseo", meta: { nativeSessionId: "native-111" } },
      { key: "paseo:s1.b", kind: "paseo", meta: { persistence: { sessionId: "sdk-222" }, pendingCard: { items: [{ question: "Need ok?" }] } } },
      { key: "paseo:s1.c", kind: "paseo", meta: { nativeSessionId: "other-999" } }
    ],
    codex: [{ key: "codex:native-111", kind: "codex", id: "native-111", meta: {} }],
    claude: [{ key: "claude:sdk-222", kind: "claude", id: "sdk-222", claudeSessionId: "sdk-222", meta: {} }],
    antigravity: [{ key: "antigravity:native-111", kind: "antigravity", id: "native-111", meta: {} }]
  });

  assert.equal(merged.filter((t) => t.kind === "workbench").length, 1);
  assert.equal(merged.find((t) => t.key === "paseo:s1.a").excluded, "workbench-migrated");
  assert.equal(merged.find((t) => t.key === "paseo:s1.b").excluded, undefined, "live Paseo ask must stay visible");
  assert.equal(merged.find((t) => t.key === "paseo:s1.c").excluded, undefined);
  assert.equal(merged.find((t) => t.key === "codex:native-111").excluded, "workbench-migrated");
  assert.equal(merged.find((t) => t.key === "claude:sdk-222").excluded, "workbench-migrated");
  assert.equal(merged.find((t) => t.key === "antigravity:native-111").excluded, "workbench-migrated");
});
