import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildDecisionView } from "../src/fleet/decision-view.js";
import { appendSharedThreadMessages, normalizeDecisionCards, sharedThreadHistory } from "../src/shared-conversations.js";
import { PROGRESSIVE_CORE_TOOL_NAMES, ToolRegistry } from "../src/tool-registry.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { extractTurnDecisionCards } from "../src/agent-host.js";
import { FileBackedAgentStore } from "../src/agent-store.js";

test("extractDecisionMedia accepts Hub /api/media paths, GitHub user-attachments without extension, videos, and pairs Before/After", () => {
  const beforeUrl = "/api/media/med_0123456789abcdef01234567";
  const afterUrl = "https://github.com/user-attachments/assets/a1b2c3d4-e5f6-7890-abcd-ef1234567890";
  const videoUrl = "https://cdn.example.com/sales-v2-1.mp4";
  const view = buildDecisionView({
    itemName: "Homepage redesign PR #358",
    agentTexts: [`![Before: old hero](${beforeUrl})\n![After: new hero](${afterUrl})\nDemo: ${videoUrl}`]
  });
  const media = view.media ?? [];
  assert.equal(media.length, 3, JSON.stringify(media));
  assert.equal(media[0].kind, "before");
  assert.equal(media[0].url, beforeUrl);
  assert.equal(media[0].pairGroupId, "before-after-1");
  assert.equal(media[1].kind, "after");
  assert.equal(media[1].url, afterUrl);
  assert.equal(media[1].pairGroupId, "before-after-1");
  assert.equal(media[2].kind, "video");
  assert.equal(media[2].url, videoUrl);
});

test("normalizeDecisionCards sanitizes, clamps, drops invalid entries, and round-trips through shared-conversations", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FileBackedAgentStore({ dir });

  const normalized = normalizeDecisionCards([
    { title: "   " },
    {
      id: "peec-swap",
      title: "Swap 6 Peec questions",
      summary: "No-cost question swap to measure AI answer visibility.",
      kind: "before_after",
      before: { label: "Current", points: ["6 low-value questions", "Missing 8 competitors"] },
      after: { label: "After Approve", points: ["6 knowledge-base questions", "Adds Guru, Slite, Glean, Notion"] },
      badges: [{ label: "Cost: $0", tone: "good" }, { label: "Reversible", tone: "invalid-tone" }],
      recommendation: "Approve the swap",
      media: [{ url: "/api/media/med_abcdef0123456789abcd", kind: "screenshot", label: "Peec preview" }],
      targetThreadKey: "paseo:srv_1.seo",
      options: [
        { label: "Approve swap", reply: "yes 85", style: "primary" },
        { label: "Drop bad", reply: "" }
      ]
    },
    {
      id: "el-key",
      title: "Provide ElevenLabs API key",
      kind: "secret_request",
      targetThreadKey: "paseo:srv_1.sales",
      envName: "ELEVENLABS_API_KEY"
    },
    {
      id: "bad-env",
      title: "Ignore bad envName",
      kind: "secret_request",
      envName: "BAD; rm -rf /"
    }
  ]);

  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].badges.length, 2);
  assert.equal(normalized[0].badges[1].tone, "neutral");
  assert.equal(normalized[0].options.length, 1);
  assert.equal(normalized[1].envName, "ELEVENLABS_API_KEY");
  assert.equal(normalized[2].envName, undefined);

  appendSharedThreadMessages(store, "supervisor", {
    messages: [{ id: "msg_dc_1", role: "assistant", text: "Two decisions need your call.", decisionCards: normalized }]
  });
  const hist = sharedThreadHistory(store, "supervisor", { limit: 10 });
  const projected = hist.messages.find((m) => m.id === "msg_dc_1");
  assert.ok(projected);
  assert.equal(projected.decisionCards.length, 3);
  assert.equal(projected.decisionCards[0].id, "peec-swap");
  assert.deepEqual(projected.decisionCards[0].after.points, ["6 knowledge-base questions", "Adds Guru, Slite, Glean, Notion"]);
});

test("fleet_screen decision_cards mode is progressive-core advertised and projected by extractTurnDecisionCards without adding a top-level tool", async () => {
  assert.equal(PROGRESSIVE_CORE_TOOL_NAMES.has("fleet_screen"), true);
  assert.equal(PROGRESSIVE_CORE_TOOL_NAMES.has("present_decision_cards"), false);
  const registry = new ToolRegistry();
  registerFleetTools(registry, {
    config: { mode: "auto", paseo: { enabled: true } },
    store: { openQuestions: () => [], preferences: () => ({}) },
    getState: () => ({ questions: [], snapshot: { threads: [] }, preferences: {} }),
    screenThread: async () => ({})
  });
  const inv = await registry.invoke("fleet_screen", {
    mode: "decision_cards",
    cards: [{
      id: "card-1",
      title: "Approve Sales v2.1 recut",
      kind: "approval",
      before: { points: ["Old narration"] },
      after: { points: ["Spencer voice + new visuals"] },
      options: [{ label: "Approve 97", reply: "yes 97", style: "primary" }]
    }]
  });
  assert.equal(inv.ok, true);
  assert.equal(inv.result.mode, "decision_cards");
  assert.equal(inv.result.count, 1);

  const extracted = extractTurnDecisionCards([{ name: "fleet_screen", result: inv }]);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].id, "card-1");
  assert.equal(extracted[0].options[0].reply, "yes 97");
});
