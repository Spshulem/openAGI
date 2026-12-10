// A Paseo send card names the agent the owner knows, not the workspace it was
// first opened in. On 2026-12-03 the owner's cards said "Send to Give each Bob
// user a personal inbox upkeep loop" for the "BoB Native Mobile App" agent;
// the destination was right, the name on the card was not.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { registerFleetTools, sendTargetNames } from "../src/fleet/tools.js";

const BOB = "paseo:srv_test.bob-agent";

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-send-card-title-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending") });
  const tools = new ToolRegistry();
  tools.bindPendingActions(pendingActions);
  const rows = [
    { key: BOB, kind: "paseo", title: "BoB Native Mobile App", workspace: "Give each Bob user a personal inbox upkeep loop", lastOwnerAt: null },
    { key: "conductor:lima.chat-1", kind: "conductor", title: "Fix flaky test", workspace: "lima", lastOwnerAt: null }
  ];
  const supervisor = {
    lastThreads: new Map(),
    getState: () => ({ mode: "auto", enabled: true, questions: [], actions: [], snapshot: { threads: rows } }),
    sendOwnerMessage: async () => ({ delivery: { status: "sent" } })
  };
  registerFleetTools(tools, supervisor);
  return { tools, pendingActions };
}

test("a Paseo send card names the agent's own title; the workspace rides along", async (t) => {
  const { tools, pendingActions } = harness(t);
  const asked = await tools.invoke("fleet_send_message", { key: BOB, message: "Render the saved report, not the website." }, { sessionId: "s1" });
  assert.equal(asked.result.status, "awaiting_confirmation");
  const action = pendingActions.get(asked.result.actionId);
  assert.equal(action.args.name, "BoB Native Mobile App");
  assert.equal(action.args.workspace, "Give each Bob user a personal inbox upkeep loop");
  assert.match(asked.result.summary, /^Send to BoB Native Mobile App \(paseo:srv_test\.bob-agent\)/);
});

test("other sources keep their previous name; a same-named workspace is not repeated", async (t) => {
  const { tools, pendingActions } = harness(t);
  const asked = await tools.invoke("fleet_send_message", { key: "conductor:lima.chat-1", message: "Rebase onto main" }, { sessionId: "s1" });
  assert.match(asked.result.summary, /^Send to lima \(conductor:lima\.chat-1\)/);
  assert.equal(pendingActions.get(asked.result.actionId).args.workspace, undefined);
  assert.deepEqual(sendTargetNames(BOB, { title: "Same", workspace: "Same" }), { name: "Same" });
  assert.deepEqual(sendTargetNames(BOB, { workspace: "Only workspace" }), { name: "Only workspace" });
  assert.deepEqual(sendTargetNames(BOB, {}), { name: BOB });
});
