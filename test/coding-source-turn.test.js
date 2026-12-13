import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingWriteRouter } from "../src/coding/write-router.js";
import { CodingChatQueue } from "../src/coding/queue.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("a transferred chat cannot switch or fork a writer while its original agent is active", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-source-"));
  const home = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = home;
    fs.rmSync(root, { force: true, recursive: true });
  });
  fs.mkdirSync(path.join(root, "agents"));
  const file = path.join(root, "agents", "agent.json");
  const save = (lastStatus, sessionId) => fs.writeFileSync(file, JSON.stringify({
    id: "agent", provider: "codex", lastStatus, lastActivityAt: new Date().toISOString(), persistence: { sessionId }
  }));
  const chat = {
    chatId: "one", status: "idle", executionState: "direct_owned",
    executionBinding: { runner: "direct", provider: "codex", nativeSessionId: "ours" },
    provenance: [{ sourceKind: "paseo", role: "primary_writer", externalId: "local.agent", sourcePath: file }]
  };
  const store = { getChat: () => chat };
  const sup = new FleetSupervisor({ dataDir: root, runtime: { codingStore: store } });
  const router = new CodingWriteRouter({ store, leaseManager: {}, runners: { direct: { sendTurn: () => assert.fail("no dispatch") } } });
  save("running", "other");
  assert.equal((await sup.paseoSessionSettings("coding:one")).settings.status, "busy");
  assert.equal((await sup.switchPaseoProvider("coding:one", { preferredProviders: ["codex"] })).status, "busy");
  await assert.rejects(router.preflight(chat), e => e.code === "writer_locked");
  save("running", "ours");
  await assert.rejects(router.preflight(chat), e => e.code === "source_turn_active");
  const sent = [];
  const queue = new CodingChatQueue({
    dir: path.join(root, "queues"),
    writeRouter: {
      sendTurn: async ({ text }) => { await router.preflight(chat); sent.push(text); }
    }
  });
  t.after(() => queue.close());
  queue.enqueue("one", { requestId: "phone", text: "One" });
  queue.enqueue("one", { requestId: "desktop", text: "Two" });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(queue.list("one").map(v => v.status), ["queued", "queued"]);
  assert.deepEqual(sent, []);
  save("idle", "ours");
  await queue.drain("one");
  assert.deepEqual(sent, ["One", "Two"]);
  assert.equal((await sup.paseoSessionSettings("coding:one")).settings.status, "ready");
  assert.equal((await router.preflight(chat)).runnerKey, "direct");
});
