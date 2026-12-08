import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodingStore } from "../src/coding/store.js";
import { readThreadConversation } from "../src/fleet/conversation.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("coding:* sessions support native GET/POST session settings without Paseo errors", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-settings-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dataDir: path.join(dataDir, "coding") });
  const proj = codingStore.upsertProject({ name: "openAGI", rootPath: "/home/dev/openAGI" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, path: "/home/dev/openAGI", hostNodeId: "local" });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "We built the supervisor",
    executionState: "direct_owned",
    executionBinding: {
      mode: "direct_owned",
      runner: "direct",
      provider: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "medium",
      modeId: "full-access"
    }
  });

  const sup = new FleetSupervisor({
    dataDir,
    runtime: { codingStore },
    config: { paseo: { enabled: false } }
  });
  const key = `coding:${chat.chatId}`;

  const initial = await sup.paseoSessionSettings(key);
  assert.equal(initial.ok, true);
  assert.equal(initial.settings.current.model, "gemini-4-neon-xhigh");
  assert.equal(initial.settings.current.reasoningEffort, "medium");
  assert.equal(initial.settings.current.permissions, "full-access");
  assert.ok(initial.settings.supported.model.some((m) => m.id === "gpt-6.2-sol"));
  assert.ok(initial.settings.supported.model.some((m) => m.id === "claude-sonnet-5-5"));

  const updated = await sup.updatePaseoSessionSettings(key, {
    model: "claude-opus-5-5",
    reasoningEffort: "high",
    permissions: "full_access"
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.settings.current.model, "claude-opus-5-5");
  assert.equal(updated.settings.current.reasoningEffort, "high");
  assert.equal(updated.settings.current.permissions, "full-access");

  const stored = codingStore.getChat(chat.chatId);
  assert.equal(stored.executionBinding.model, "claude-opus-5-5");
  assert.equal(stored.executionBinding.effort, "high");
  assert.equal(stored.executionBinding.modeId, "full-access");
});

test("readThreadConversation walks past dense tool events to fill progressive page limit", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-prog-load-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dataDir: path.join(dataDir, "coding") });
  const proj = codingStore.upsertProject({ name: "openAGI", rootPath: "/home/dev/openAGI" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, path: "/home/dev/openAGI", hostNodeId: "local" });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Dense tool chat"
  });

  // Write 14 visible messages interleaved with 12 tool events each (182 events total, > 1 chunk).
  for (let i = 1; i <= 14; i++) {
    await codingStore.appendEvent(chat.chatId, { type: "message", role: i % 2 ? "user" : "assistant", text: `Message ${i}` });
    for (let j = 0; j < 12; j++) {
      await codingStore.appendEvent(chat.chatId, { type: "tool_result", role: "tool", text: `tool output ${i}-${j}` });
    }
  }

  const page1 = await readThreadConversation(
    { key: `coding:${chat.chatId}`, kind: "coding", id: chat.chatId },
    {},
    { codingStore, limit: 10 }
  );
  assert.equal(page1.messages.length, 10);
  assert.equal(page1.messages[0].text, "Message 5");
  assert.equal(page1.messages[9].text, "Message 14");
  assert.equal(page1.hasOlder, true);
  assert.ok(page1.oldestMessageId);

  const page2 = await readThreadConversation(
    { key: `coding:${chat.chatId}`, kind: "coding", id: chat.chatId },
    {},
    { codingStore, limit: 10, before: page1.oldestMessageId }
  );
  assert.equal(page2.messages.length, 4);
  assert.equal(page2.messages[0].text, "Message 1");
  assert.equal(page2.messages[3].text, "Message 4");
});
