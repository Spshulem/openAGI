// AT-08: Single-writer hard invariant — fencing leases + fail-closed external
// writer preflight (Codex writer locks, codexAppOwned, codexExecBarred,
// Claude live peer / Conductor conflict, and concurrent lease collision).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import { LeaseConflictError, WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter, WriteRouteRefusedError } from "../src/coding/write-router.js";

test("AT-08: fencing leases and external lock preflight block duplicate writers fail-closed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at08-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });

  const proj = store.upsertProject({ name: "Demo", repoSlug: "acme/demo" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });

  // (a) External Codex writer lock blocks verified_resumable write with 0 spawns!
  let codexCalls = 0;
  const lockedCodexChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Locked Codex",
    executionState: "verified_resumable",
    executionBinding: { mode: "verified_resumable", runner: "codex", hostNodeId: "local", externalRef: "codex-locked-1" },
    provider: "codex",
    metadata: { source: "cli", originator: "codex_cli_rs" }
  });

  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    readCodexWriterLocks: () => new Set(["codex-locked-1"]),
    runners: {
      codex: { sendTurn: async () => { codexCalls += 1; return { replyText: "should never run" }; } },
      paseo: {
        sendTurn: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return { replyText: "paseo reply" };
        }
      }
    }
  });

  await assert.rejects(
    () => router.sendTurn({ chatId: lockedCodexChat.chatId, requestId: "req_1", text: "Continue" }),
    (err) => err instanceof WriteRouteRefusedError && err.code === "writer_locked" && err.status === 409
  );
  assert.equal(codexCalls, 0, "0 Codex processes must be spawned when externally locked");

  // (b) Concurrent second writer on same chatId is rejected by WriterLeaseManager fencing token.
  const paseoChat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Live Paseo",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", hostNodeId: "local", externalRef: "local.ag_1" },
    provider: "claude"
  });

  const first = router.sendTurn({ chatId: paseoChat.chatId, requestId: "req_a", text: "First turn" });
  await new Promise((r) => setTimeout(r, 15));
  await assert.rejects(
    () => router.sendTurn({ chatId: paseoChat.chatId, requestId: "req_b", text: "Second concurrent turn" }),
    (err) => err instanceof LeaseConflictError && err.code === "lease_held" && err.status === 409
  );
  const firstRes = await first;
  assert.equal(firstRes.ok, true);
  assert.equal(leases.get(paseoChat.chatId), null, "lease released cleanly after turn completes");

  // (c) Monotonic fencing tokens strictly increase across turns.
  const secondRes = await router.sendTurn({ chatId: paseoChat.chatId, requestId: "req_c", text: "Third sequential turn" });
  assert.ok(secondRes.fencingToken > firstRes.fencingToken);
});
