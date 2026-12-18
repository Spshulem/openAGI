import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkbenchClient, WorkbenchError, formatWorkbenchRef } from "../src/integrations/workbench-client.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wb-client-"));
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

test("WorkbenchClient live desktop token persists 0600 and never calls refresh", async () => {
  const dir = tmpDir();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = makeFakeJwt({ sub: "user-123", email: "spencer@buildbetter.app", exp: futureExp });
  let refreshCalled = false;

  const client = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "missing-runner-auth.json"),
    fetchImpl: async (url) => {
      if (String(url).includes("/auth/v1/token")) {
        refreshCalled = true;
        return jsonResponse({ error: "should_not_refresh" }, 500);
      }
      if (String(url).includes("/rest/v1/benches")) return jsonResponse([{ id: "b1", key: "ENG", slug: "eng", name: "Engineering", archived_at: null }]);
      if (String(url).includes("/rest/v1/profiles")) return jsonResponse([{ id: "user-123", name: "Spencer", email: "spencer@buildbetter.app" }]);
      return jsonResponse([]);
    }
  });

  assert.equal(client.configured, false);
  const saved = client.saveLiveAuth({
    url: "https://example.supabase.co",
    anonKey: "anon-key-123",
    accessToken: jwt
  });
  assert.equal(saved.configured, true);
  assert.equal(saved.mode, "desktop-live-token");
  assert.equal(saved.email, "spencer@buildbetter.app");
  assert.equal(saved.userId, "user-123");

  const stat = fs.statSync(path.join(dir, "workbench-live-auth.json"));
  assert.equal(stat.mode & 0o777, 0o600);

  const overview = await client.overview();
  assert.equal(overview.benches.length, 1);
  assert.equal(overview.benches[0].key, "ENG");
  assert.equal(refreshCalled, false);

  // Expired desktop live token fails cleanly without attempting refresh.
  const expiredJwt = makeFakeJwt({ sub: "user-123", exp: Math.floor(Date.now() / 1000) - 60 });
  client.saveLiveAuth({ url: "https://example.supabase.co", anonKey: "anon-key-123", accessToken: expiredJwt });
  await assert.rejects(() => client.overview(), (err) => {
    assert.ok(err instanceof WorkbenchError);
    assert.match(err.message, /expired/i);
    return true;
  });
  assert.equal(refreshCalled, false);

  const cleared = client.clearLiveAuth();
  assert.equal(cleared.configured, false);
});

test("WorkbenchClient runner-session refreshes expired token and saves rotated session", async () => {
  const dir = tmpDir();
  const runnerAuthFile = path.join(dir, "runner-auth.json");
  const expiredAt = Math.floor(Date.now() / 1000) - 30;
  fs.writeFileSync(runnerAuthFile, JSON.stringify({
    url: "https://example.supabase.co",
    anonKey: "anon-runner",
    access_token: "old-token",
    refresh_token: "refresh-1",
    expires_at: expiredAt,
    user: { id: "user-runner", email: "runner@example.com" }
  }), { mode: 0o600 });

  let refreshCount = 0;
  const newJwt = makeFakeJwt({ sub: "user-runner", email: "runner@example.com", exp: Math.floor(Date.now() / 1000) + 3600 });
  const client = new WorkbenchClient({
    dataDir: dir,
    authFile: runnerAuthFile,
    fetchImpl: async (url, init) => {
      if (String(url).includes("/auth/v1/token?grant_type=refresh_token")) {
        refreshCount += 1;
        const body = JSON.parse(init.body);
        assert.equal(body.refresh_token, "refresh-1");
        return jsonResponse({
          access_token: newJwt,
          refresh_token: "refresh-2",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: { id: "user-runner", email: "runner@example.com" }
        });
      }
      assert.equal(init.headers.authorization ?? init.headers.Authorization, `Bearer ${newJwt}`);
      return jsonResponse([]);
    }
  });

  await client.rest("benches", { query: { select: "id" } });
  assert.equal(refreshCount, 1);
  const rotated = JSON.parse(fs.readFileSync(runnerAuthFile, "utf8"));
  assert.equal(rotated.refresh_token, "refresh-2");
  assert.equal(rotated.access_token, newJwt);
});

test("WorkbenchClient item resolution, messaging, decisions, and runner RPC", async () => {
  const dir = tmpDir();
  const jwt = makeFakeJwt({ sub: "user-1", email: "spencer@buildbetter.app", exp: Math.floor(Date.now() / 1000) + 3600 });
  const calls = [];
  let runnerPoll = 0;

  const client = new WorkbenchClient({
    dataDir: dir,
    authFile: path.join(dir, "no-runner.json"),
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      const table = u.pathname.replace("/rest/v1/", "");
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ table, method, query: Object.fromEntries(u.searchParams), body });

      if (table === "benches") return jsonResponse([{ id: "b1", key: "ENG", slug: "eng", name: "Engineering", pack: "build", repo_url: "https://github.com/acme/app", archived_at: null }]);
      if (table === "profiles") return jsonResponse([{ id: "user-1", name: "Spencer", github_login: "spshulem", email: "spencer@buildbetter.app" }]);
      if (table === "items" && method === "GET") {
        return jsonResponse([{ id: "item-42", bench_id: "b1", number: 42, title: "Fix login", stage: "Building", branch: "wb/fix-login", archived_at: null, updated_at: "2026-12-08T00:00:00Z" }]);
      }
      if (table === "sessions" && method === "GET") {
        const idEq = u.searchParams.get("id");
        if (idEq === "eq.sess-new") {
          return jsonResponse([{ id: "sess-new", item_id: "item-42", scope: "item", owner_id: "user-1", title: "QA pass", status: "idle", agent_role: "builder", updated_at: "2026-12-08T00:00:00Z" }]);
        }
        return jsonResponse([{ id: "sess-1", item_id: "item-42", scope: "item", owner_id: "user-1", title: "Login fix", status: "idle", agent_role: "builder", updated_at: "2026-12-08T00:00:00Z" }]);
      }
      if (table === "sessions" && method === "POST") {
        return jsonResponse([{ id: "sess-new", ...body }]);
      }
      if (table === "messages" && method === "POST") {
        return jsonResponse([{ id: "msg-1", delivered: true, ...body }]);
      }
      if (table === "messages" && method === "GET") {
        return jsonResponse([{ id: "msg-1", delivered: true }]);
      }
      if (table === "inbox_items" && method === "GET") {
        return jsonResponse([{ id: "inb-9", user_id: "user-1", session_id: "sess-1", item_id: "item-42", kind: "decision", title: "Ship v2?", status: "open", body: { options: [{ label: "Yes" }, { label: "No" }] } }]);
      }
      if (table === "inbox_items" && method === "PATCH") {
        return jsonResponse([{ id: "inb-9", status: "done" }]);
      }
      if (table === "runner_requests" && method === "POST") {
        return jsonResponse([{ id: "cmd-7", status: "pending" }]);
      }
      if (table === "runner_requests" && method === "GET") {
        runnerPoll += 1;
        return jsonResponse([runnerPoll === 1
          ? { id: "cmd-7", status: "running", result: null, error: null }
          : { id: "cmd-7", status: "done", result: { ok: true, prUrl: "https://github.com/acme/app/pull/5" }, error: null }]);
      }
      return jsonResponse([]);
    }
  });
  client.saveLiveAuth({ url: "https://example.supabase.co", anonKey: "anon-k", accessToken: jwt });

  assert.equal(formatWorkbenchRef({ key: "ENG" }, 42), "ENG-42");

  const dirData = await client.loadDirectory();
  const resolved = await client.resolveItem(dirData, { ref: "ENG-42" });
  assert.equal(resolved.id, "item-42");

  const started = await client.startSession({ ref: "ENG-42", sessionTitle: "QA pass", message: "Verify login", agent: "builder" });
  assert.equal(started.sessionId, "sess-new");
  assert.equal(started.key, "workbench:sess-new");
  assert.ok(calls.some((c) => c.table === "messages" && c.method === "POST" && c.body?.body?.text === "Verify login"));

  const answered = await client.answerDecision({ id: "inb-9", choice: "Yes" });
  assert.equal(answered.ok, true);
  assert.equal(answered.choice, "Yes");
  assert.ok(calls.some((c) => c.table === "inbox_items" && c.method === "PATCH" && c.body?.status === "done"));

  const rpc = await client.callRunner("openPr", ["item-42"], { timeoutMs: 5000 });
  assert.deepEqual(rpc, { ok: true, prUrl: "https://github.com/acme/app/pull/5" });
  assert.equal(runnerPoll, 2);
});

test("WorkbenchClient server transport supports runner auth, env token, and workbench-server REST endpoints", async () => {
  const dir = tmpDir();
  const runnerAuthFile = path.join(dir, "runner-auth.json");
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  fs.writeFileSync(runnerAuthFile, JSON.stringify({
    "workbench.auth": JSON.stringify({
      token: "opaque-local-token",
      user_id: "usr-local-1",
      email: "local@workbench.local",
      expires_at: futureIso,
      server: "http://127.0.0.1:8787"
    })
  }), { mode: 0o600 });

  const calls = [];
  const client = new WorkbenchClient({
    dataDir: dir,
    authFile: runnerAuthFile,
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      assert.equal(init.headers.authorization ?? init.headers.Authorization, "Bearer opaque-local-token");
      assert.equal(init.headers.apikey, undefined);
      calls.push({ path: u.pathname, method, query: Object.fromEntries(u.searchParams), body });

      if (u.pathname === "/benches") {
        return jsonResponse([{ id: "b1", key: "BLD", slug: "build", name: "Build", pack: "build", repo_url: "/tmp/repo" }]);
      }
      if (u.pathname === "/profiles") {
        return jsonResponse([{ id: "usr-local-1", name: "Shooby", email: "local@workbench.local" }]);
      }
      if (u.pathname === "/items" && method === "GET") {
        return jsonResponse([{ id: "it-1", bench_id: "b1", number: 7, title: "Sync fleet", stage: "Building", branch: "wb/7-sync", updated_at: futureIso }]);
      }
      if (u.pathname === "/items/it-1" && method === "GET") {
        return jsonResponse({ id: "it-1", bench_id: "b1", number: 7, title: "Sync fleet", stage: "Building", branch: "wb/7-sync" });
      }
      if (u.pathname === "/items/it-1/artifacts" && method === "GET") {
        return jsonResponse([{ id: "art-main", item_id: "it-1", is_main: true, kind: "page", title: "Spec", version: 2 }]);
      }
      if (u.pathname === "/sessions/query" && method === "POST") {
        return jsonResponse([{ id: "s-1", item_id: "it-1", scope: "item", owner_id: "usr-local-1", title: "Builder", status: "waiting", agent_role: "builder", branch: "wb/7-sync", updated_at: futureIso }]);
      }
      if (u.pathname === "/sessions/s-1" && method === "GET") {
        return jsonResponse({ id: "s-1", item_id: "it-1", scope: "item", owner_id: "usr-local-1", title: "Builder", status: "idle", agent_role: "builder", branch: "wb/7-sync", updated_at: futureIso });
      }
      if (u.pathname === "/sessions/s-1/messages" && method === "GET") {
        return jsonResponse({
          messages: [
            { id: "m-1", session_id: "s-1", author_type: "user", author_id: "usr-local-1", kind: "text", body: { text: "Check sync" }, delivered: true, created_at: "2026-12-16T00:00:00Z" },
            { id: "m-2", session_id: "s-1", author_type: "agent", author_id: null, kind: "text", body: { text: "Ready to sync" }, delivered: true, created_at: "2026-12-16T00:01:00Z" }
          ],
          next_before: null
        });
      }
      if (u.pathname === "/sessions/s-1/messages" && method === "POST") {
        return jsonResponse({ id: "m-3", delivered: true, ...body });
      }
      if (u.pathname === "/messages/m-3" && method === "GET") {
        return jsonResponse({ id: "m-3", delivered: true });
      }
      if (u.pathname === "/inbox" && method === "GET") {
        return jsonResponse([{ id: "inb-1", user_id: "usr-local-1", session_id: "s-1", item_id: "it-1", kind: "decision", title: "Merge PR?", status: "open", body: { options: [{ label: "Approve" }, { label: "Wait" }] }, created_at: futureIso }]);
      }
      if (u.pathname === "/inbox/inb-1" && method === "GET") {
        return jsonResponse({ id: "inb-1", user_id: "usr-local-1", session_id: "s-1", item_id: "it-1", kind: "decision", title: "Merge PR?", status: "open", body: { options: [{ label: "Approve" }] } });
      }
      if (u.pathname === "/inbox/inb-1/resolve" && method === "POST") {
        return jsonResponse({ id: "inb-1", status: "done" });
      }
      if (u.pathname === "/events" && method === "POST") {
        return jsonResponse({ id: "ev-1" });
      }
      if (u.pathname === "/runners" && method === "GET") {
        return jsonResponse([{ id: "run-1", name: "bb3", platform: "linux", version: "0.1.0", started_at: futureIso, last_seen: futureIso, paused: false, active: 1 }]);
      }
      return jsonResponse([]);
    }
  });

  const st = client.status();
  assert.equal(st.transport, "server");
  assert.equal(st.configured, true);
  assert.equal(st.connected, true);
  assert.equal(st.mode, "server-runner-session");
  assert.equal(st.userId, "usr-local-1");

  const ov = await client.overview();
  assert.equal(ov.benches[0].key, "BLD");
  assert.equal(ov.activeSessions[0].itemRef, "BLD-7");
  assert.equal(ov.openDecisionsCount, 1);

  const sess = await client.readSession("s-1");
  assert.equal(sess.messages.length, 2);
  assert.equal(sess.messages[0].text, "Check sync");
  assert.equal(sess.messages[1].role, "assistant");

  const sent = await client.sendMessage("s-1", "Continue", { confirmMs: 100 });
  assert.equal(sent.delivered, true);

  const ans = await client.answerDecision({ id: "inb-1", choice: "Approve" });
  assert.equal(ans.choice, "Approve");

  const post = await client.postTimeline({ ref: "BLD-7", text: "Posted from OpenAGI" });
  assert.equal(post.eventId, "ev-1");
  assert.ok(calls.every((c) => !c.path.startsWith("/rest/v1/")));

  // Env token + live auth saving without anonKey also select server transport cleanly.
  const tokenDir = tmpDir();
  const envClient = new WorkbenchClient({
    dataDir: tokenDir,
    authFile: path.join(tokenDir, "missing.json"),
    env: {
      OPENAGI_WORKBENCH_SERVER_URL: "http://127.0.0.1:8787",
      OPENAGI_WORKBENCH_TOKEN: "env-opaque-token"
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/auth/me")) {
        return jsonResponse({ user: { id: "usr-me", email: "me@workbench.local" }, profile: null });
      }
      if (String(url).endsWith("/runners?user_id=usr-me&limit=10")) {
        return jsonResponse([{ id: "r2", name: "mac", last_seen: futureIso }]);
      }
      return jsonResponse([]);
    }
  });
  assert.equal(envClient.status().transport, "server");
  assert.equal(envClient.status().mode, "server-token");
  const runners = await envClient.listRunners();
  assert.equal(runners.runners.length, 1);

  const liveSaved = envClient.saveLiveAuth({
    transport: "server",
    url: "http://127.0.0.1:8787",
    accessToken: "live-tok",
    userId: "usr-live",
    email: "live@workbench.local"
  });
  assert.equal(liveSaved.transport, "server");
  assert.equal(liveSaved.hasAnonKey, false);
});
