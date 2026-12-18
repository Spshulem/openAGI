import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedWorkbenchPluginOrigin,
  isWorkbenchPluginCorsRoute
} from "../src/hosted-interface.js";

test("isWorkbenchPluginCorsRoute allows only supervisor/workbench plugin routes", () => {
  for (const ok of [
    "/fleet/api/state",
    "/fleet/api/cards/c1/act",
    "/fleet/api/threads/abc/transcript",
    "/events",
    "/message",
    "/conversations/supervisor/messages",
    "/tasks",
    "/tasks/t1/complete",
    "/settings/models",
    "/coding/api/search",
    "/coding/api/chats/chat_123/events",
    "/coding/api/chats/chat_123/reply",
    "/integrations/workbench/status",
    "/integrations/workbench/auth"
  ]) {
    assert.equal(isWorkbenchPluginCorsRoute(ok), true, `expected ${ok} to be allowed`);
  }

  for (const denied of [
    "/",
    "/setup/save",
    "/settings/env",
    "/integrations/workbench/disconnect",
    "/nodes/enroll/exchange",
    "/conversations/other/messages",
    "/coding/api/chats/chat_123/diff"
  ]) {
    assert.equal(isWorkbenchPluginCorsRoute(denied), false, `expected ${denied} to be denied`);
  }
});

test("allowedWorkbenchPluginOrigin allows Tauri, loopback dev, and configured extra origins only", () => {
  assert.equal(
    allowedWorkbenchPluginOrigin({ headers: { origin: "tauri://localhost" } }),
    "tauri://localhost"
  );
  assert.equal(
    allowedWorkbenchPluginOrigin({ headers: { origin: "http://tauri.localhost" } }),
    "http://tauri.localhost"
  );
  assert.equal(
    allowedWorkbenchPluginOrigin({ headers: { origin: "https://tauri.localhost" } }),
    "https://tauri.localhost"
  );
  assert.equal(
    allowedWorkbenchPluginOrigin({ headers: { origin: "http://127.0.0.1:5174" } }),
    "http://127.0.0.1:5174"
  );
  assert.equal(
    allowedWorkbenchPluginOrigin({ headers: { origin: "http://localhost:5174" } }),
    "http://localhost:5174"
  );
  assert.equal(
    allowedWorkbenchPluginOrigin({ headers: { origin: "https://evil.example.com" } }),
    null
  );
  assert.equal(
    allowedWorkbenchPluginOrigin(
      { headers: { origin: "https://workbench.buildbetter.app" } },
      "https://workbench.buildbetter.app, https://wb-staging.buildbetter.app"
    ),
    "https://workbench.buildbetter.app"
  );
  assert.equal(
    allowedWorkbenchPluginOrigin(
      { headers: { origin: "https://workbench.buildbetter.app.evil.com" } },
      "https://workbench.buildbetter.app"
    ),
    null
  );
});
