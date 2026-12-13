import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { readNodeConfig, writeNodeConfig } from "../src/cli-client.js";
import { createNodeControlWorker } from "../src/node-control.js";
import { readOrCreateIdentity } from "../src/node-registry.js";
import { readHistoryPage } from "../src/coding/history-reader.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";

test("an enrolled history worker returns the latest and older pages without taking supervisor commands", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-history-"));
  const root = path.join(dir, "worker");
  const id = "chat_01a25508-f820-7000-911e-534e1cdd1ff3";
  const key = "coding:" + id;
  const chatDir = path.join(root, "coding/chats", id);
  fs.mkdirSync(chatDir, { recursive: true });
  fs.writeFileSync(path.join(chatDir, "meta.json"), JSON.stringify({
    chatId: id, eventCount: 400, hostNodeId: "local", executionState: "direct_owned", title: "Sample"
  }));
  const file = path.join(chatDir, "events.jsonl");
  const data = Array.from({ length: 400 }, (_, i) => JSON.stringify({
    seq: i+1, type: "message", role: "assistant", text: (i+1) + " — " + "文".repeat(600)
  })).join("\n") + "\n";
  fs.writeFileSync(file, data);
  const authToken = "only-for-local-enrollment";
  const runtime = createDurableRuntime({ dataDir: dir });
  const server = createHostedInterface(runtime, { host: "127.0.0.1", port: 0, dataDir: dir, tickerMs: 0, authToken });
  const { url } = await server.listen();
  writeNodeConfig({ remote: url, token: authToken }, root);
  const node = createHostedInterface(createDurableRuntime({ dataDir: root }), {
    host: "127.0.0.1", port: 0, dataDir: root, tickerMs: 0
  });
  await node.listen();
  let reader;
  t.after(async () => {
    await reader?.stop();
    await node.close();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { nodeId } = readOrCreateIdentity(root);
  for (let i=0; i<50 && !readNodeConfig(root)?.nodeEnrollmentConfirmed; i++) await new Promise(r => setTimeout(r, 30));
  reader = createNodeControlWorker({
    remote: url, token: readNodeConfig(root).nodeToken, nodeId, historyOnly: true, pollMs: 200,
    capabilities: () => [{ id: "coding-history", operations: ["page"], ready: true }],
    execute: command => readHistoryPage(root, command, nodeId)
  });
  reader.start();
  const remote = new RemoteFleetSupervisor({ runtime, nodeId });
  remote.request = async () => { throw new Error("ordinary command path unavailable"); };
  let tail;
  for (let i=0; i<50 && !tail; i++) {
    await new Promise(r => setTimeout(r, 30));
    tail = await remote.threadDetail(key, { limit: 8 }).catch(() => null);
  }
  assert.equal(tail?.conversation.messages.at(-1).id, "seq:400");
  const metaPath = path.join(chatDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, hostNodeId: nodeId }));
  assert.deepEqual(await readHistoryPage(root, {
    capability: "coding-history", operation: "page", payload: { key, limit: 8 }
  }, "unrelated-node"), {});
  const older = await remote.threadDetail(key, { limit: 40, before: tail.conversation.oldestMessageId });
  assert.equal(older.conversation.messages.at(-1).id, "seq:392");
  assert.equal(older.conversation.messages[0].id, "seq:353");
  assert.equal(fs.readFileSync(file, "utf8"), data);
  await assert.rejects(readHistoryPage(root, { capability: "coding-history", operation: "send", payload: { key } }));
});
