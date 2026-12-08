import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverCodexWriterLocksSync } from "../src/coding/importers/codex.js";
import { CodingStore } from "../src/coding/store.js";
import { hostApi } from "../src/fleet/sources/paseo.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("discoverCodexWriterLocksSync returns empty set on Linux when no live process holds a lock file", (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-codex-locks-"));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const lockDir = path.join(codexHome, "thread-writer-locks");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "019f493f-stale-session.lock"), "");

  const locks = discoverCodexWriterLocksSync(codexHome);
  assert.equal(locks.has("019f493f-stale-session"), false);
});

test("hostApi resolves serverId 'local' directly to local Paseo client", async () => {
  const client = {
    hosts: {
      list: async () => ({ self: { serverId: "srv_local123" }, hosts: [] }),
      client: () => { throw new Error("should not call remote client for local"); }
    }
  };
  const resolved = await hostApi(client, "local");
  assert.equal(resolved, client);
});

test("sendOwnerMessage bridges writer-locked transferred coding:* chat seamlessly via live Paseo session", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-paseo-bridge-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dataDir: path.join(dataDir, "coding") });
  const proj = codingStore.upsertProject({ name: "Brex", rootPath: "/tmp/brex" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, path: "/tmp/brex", hostNodeId: "local" });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Brex",
    executionState: "direct_owned",
    executionBinding: {
      mode: "direct_owned",
      runner: "direct",
      provider: "codex",
      hostNodeId: "local",
      externalRef: "019f493f-c1e2-7983-b7ed-fdbe4df9e7b5",
      nativeSessionId: "019f493f-c1e2-7983-b7ed-fdbe4df9e7b5",
      transferredFrom: "paseo",
      transferredExternalRef: "local.99b1ff99-09b8-476d-97e0-19606876675c"
    }
  });

  const delivered = [];
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: true } },
    runtime: {
      codingStore,
      codingWriteRouter: {
        readCodexWriterLocks: async () => new Set(["019f493f-c1e2-7983-b7ed-fdbe4df9e7b5"])
      }
    },
    deps: {
      executor: {
        deliver: async (arg, msg) => {
          delivered.push({ key: arg?.thread?.key ?? arg?.key, msg: arg?.message ?? msg });
          return { status: "sent", route: "paseo-send", detail: "bridged via live Paseo holder" };
        }
      }
    }
  });

  const res = await sup.sendOwnerMessage(`coding:${chat.chatId}`, "What is left to do for Brex?");
  assert.equal(res.delivery.status, "sent");
  assert.equal(res.delivery.redirectedFrom, `coding:${chat.chatId}`);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].key, "paseo:local.99b1ff99-09b8-476d-97e0-19606876675c");
});
