// HTTP routes (/coding/api/*), 409 history_only guard, owner-only export guard,
// and mobile allowlist boundary tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import { createCodingRoute } from "../src/coding/routes.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";

test("coding HTTP routes serve projects/chats/events/search/import and enforce 409 history_only & 403 export", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-routes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const claudeHome = path.join(root, "claude");
  const missingDir = path.join(root, "gone-repo");
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-gone-repo"), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, "projects", "-tmp-gone-repo", "66666666-6666-4666-8666-666666666666.jsonl"),
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-01T03:00:00Z", cwd: missingDir, message: { role: "user", content: "Investigate timeout spike" } }) + "\n");

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const route = createCodingRoute({
    store,
    dataDir,
    localHostNodeId: () => "local",
    importerOptions: () => ({ roots: { paseoHome: path.join(root, "none-p"), codexHome: path.join(root, "none-x"), claudeHome } })
  });

  // Preview + Run import via HTTP handler
  const prevRes = await route("POST", "/coding/api/import/preview", new URL("http://localhost/coding/api/import/preview"), async () => ({ sources: ["claude"] }));
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.body.preview.counts.newChats, 1);

  const runRes = await route("POST", "/coding/api/import/run", new URL("http://localhost/coding/api/import/run"), async () => ({ sources: ["claude"] }));
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.job.status, "completed");

  const projRes = await route("GET", "/coding/api/projects", new URL("http://localhost/coding/api/projects"));
  assert.equal(projRes.status, 200);
  assert.equal(projRes.body.projects.length, 1);

  const chatsRes = await route("GET", "/coding/api/chats", new URL("http://localhost/coding/api/chats"));
  assert.equal(chatsRes.status, 200);
  const chat = chatsRes.body.chats[0];
  assert.equal(chat.executionState, "history_only");

  // Replying to a history_only chat MUST fail closed with 409.
  const replyRes = await route("POST", `/coding/api/chats/${chat.chatId}/reply`, new URL(`http://localhost/coding/api/chats/${chat.chatId}/reply`), async () => ({ text: "hi" }));
  assert.equal(replyRes.status, 409);
  assert.equal(replyRes.body.error, "history_only");

  // Search works across imported chats.
  const searchRes = await route("GET", "/coding/api/search", new URL("http://localhost/coding/api/search?query=timeout"));
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.hits.length, 1);
  assert.equal(searchRes.body.hits[0].chatId, chat.chatId);

  // Export is owner-only.
  const deniedExport = await route("POST", "/coding/api/export", new URL("http://localhost/coding/api/export"), async () => ({}), { actor: "remote-node" });
  assert.equal(deniedExport.status, 403);
  const okExport = await route("POST", "/coding/api/export", new URL("http://localhost/coding/api/export"), async () => ({}), { actor: "owner" });
  assert.equal(okExport.status, 200);
  assert.equal(okExport.body.manifest.counts.chats, 1);

  // Mobile allowlist permits Projects->Chats, search, events, import preview/run,
  // and strictly blocks POST /coding/api/export.
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/projects"), true);
  assert.equal(isMobileRouteAllowed("GET", "/coding/api/search"), true);
  assert.equal(isMobileRouteAllowed("GET", `/coding/api/chats/${chat.chatId}/events`), true);
  assert.equal(isMobileRouteAllowed("POST", "/coding/api/export"), false);
});
