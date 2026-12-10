import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("coding-send and paseo-send immediately resolve open owner questions on that thread while preserving Hard Red Line gates", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-send-resolve-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const queued = [];
  const runtime = {
    codingStore: {
      getChat: (chatId) => ({
        chatId,
        title: "Collections — member access and sharing",
        executionBinding: {
          transferredFrom: "paseo",
          transferredExternalRef: "srv_1.agent_collections"
        }
      })
    },
    codingChatQueue: {
      enqueue: (chatId, payload) => {
        queued.push({ chatId, payload });
        return { receipt: { requestId: payload.requestId, status: "queued" } };
      },
      drain: async () => {},
      list: () => []
    }
  };

  const sup = new FleetSupervisor({
    dataDir,
    runtime,
    config: { paseo: { enabled: false } }
  });

  // 1. Open policy decision question on the coding thread + a linked Paseo thread
  const qPolicy = sup.store.upsertQuestion({
    dedupeKey: "collections:sharing-scope",
    kind: "question",
    threadKey: "coding:chat_collections_1",
    project: "BuildBetter",
    title: "BuildBetter workspace: choose report sharing scope",
    body: "Choose whether reports include collection shares or only attached sources.",
    options: ["Limit reports to attached sources", "Include collection shares automatically"]
  });
  const qLinkedPaseo = sup.store.upsertQuestion({
    dedupeKey: "collections:paseo-mirror",
    kind: "stuck",
    threadKey: "paseo:srv_1.agent_collections",
    project: "BuildBetter",
    title: "Collections waiting on policy answer",
    body: "Waiting for policy choice."
  });
  // 2. Hard Red Line merge gate on the same thread must NOT be auto-closed by a general clarification
  const qMergeGate = sup.store.upsertQuestion({
    dedupeKey: "collections:merge-gate",
    kind: "merge",
    mergeAsk: true,
    risky: true,
    threadKey: "coding:chat_collections_1",
    project: "BuildBetter",
    title: "Merge PR #11500?",
    body: "Approve merge to main."
  });

  assert.equal(sup.store.openQuestions().length, 3);

  const res = await sup.sendOwnerMessage(
    "coding:chat_collections_1",
    "Limit reports to explicitly attached sources; do not share collection contents automatically.",
    { skipHandoffWatch: true, skipCharterContext: true }
  );

  assert.equal(res.delivery.status, "sent");
  assert.equal(res.delivery.route, "coding-send");
  assert.equal(queued.length, 1);

  const remaining = sup.store.openQuestions();
  assert.equal(remaining.length, 1, "policy & linked stuck questions should be resolved immediately on coding-send");
  assert.equal(remaining[0].id, qMergeGate.id, "Hard Red Line merge gate must remain open");
  assert.ok(!remaining.some((q) => q.id === qPolicy.id));
  assert.ok(!remaining.some((q) => q.id === qLinkedPaseo.id));
});
