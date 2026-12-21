import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentHost } from "../src/agent-host.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { registerFleetTools } from "../src/fleet/tools.js";

function makeHarness(t, { categories = { session_messaging: "default", session_launch: "default" }, sendHandler } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-failover-pivot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let code = 79;
  const pendingActions = new PendingActionStore({ dir, randomInt: () => code++ });
  const tools = new ToolRegistry();
  tools.bindPendingActions(pendingActions);

  const ran = [];
  tools.register({
    name: "fleet_send_message",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    untrustedOutput: true,
    summarize: (args) => `Send to ${args.key}: ${args.message}`,
    handler: async (args, context) => {
      ran.push({ tool: "fleet_send_message", args, approvedBy: context.__approvedBy });
      if (typeof sendHandler === "function") return sendHandler(args, context);
      return { status: "queued", delivered: false, handoffKey: "ho_offline_1", detail: "Paseo host offline" };
    }
  });
  tools.register({
    name: "fleet_start_session",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    summarize: (args) => `Start session in ${args.project}`,
    handler: async (args, context) => {
      ran.push({ tool: "fleet_start_session", args, approvedBy: context.__approvedBy });
      return { started: true, key: "coding:online-1" };
    }
  });
  tools.register({
    name: "fleet_act_card",
    needsConfirmation: true,
    summarize: (args) => `Act ${args.op} on ${args.prRef}`,
    handler: async (args, context) => {
      ran.push({ tool: "fleet_act_card", args, approvedBy: context.__approvedBy });
      return { merged: true };
    }
  });

  const runtime = {
    tools,
    pendingActions,
    memory: { remember: () => ({ id: "m" }) },
    outcomes: null,
    fleetSupervisor: {
      store: {
        preferences: () => ({ autoApprove: true, autoApproveCategories: categories })
      }
    },
    processSignal: () => ({
      id: "out",
      scrutiny: { action: "act", score: 0.3, reasons: [], dimensions: { novelty: 0.3, risk: 0.3, repetition: 0.3 } },
      customContext: [],
      propagation: {}
    })
  };

  let generateImpl = async () => ({ text: "ok", provider: "stub", model: "stub", toolCalls: [] });
  const host = new AgentHost({
    runtime,
    modelProvider: {
      isConfigured: () => true,
      model: "stub",
      generate: async (req) => generateImpl(req)
    }
  });

  const enqueueSend = (sessionId = "devices:supervisor:main", ownerIntent = "What is the status of PULL?") =>
    pendingActions.enqueue({
      toolName: "fleet_send_message",
      args: { key: "paseo:srv_offline.abc", message: "Status check" },
      context: { sessionId },
      summary: "Send status check to PULL",
      mode: "chat",
      announce: false,
      ownerIntent
    });

  return {
    pendingActions,
    tools,
    ran,
    host,
    enqueueSend,
    setGenerate: (fn) => { generateImpl = fn; }
  };
}

test("yes NN on an offline-queued fleet_send_message grants a one-shot same-turn failover pivot to fleet_start_session", async (t) => {
  const h = makeHarness(t);
  const card = h.enqueueSend("devices:supervisor:main", "What is the status of PULL?");
  let firstPivotRes = null;
  let secondPivotRes = null;
  let seenTurnContext = "";

  h.setGenerate(async (req) => {
    seenTurnContext = req.turnContext;
    firstPivotRes = await h.tools.invoke("fleet_start_session", { project: "AI-SEO", prompt: "Read-only status check" }, req.context);
    secondPivotRes = await h.tools.invoke("fleet_start_session", { project: "AI-SEO", prompt: "Another session" }, req.context);
    return { text: "Pivoted to online host.", provider: "stub", model: "stub", toolCalls: [] };
  });

  await h.host.handleMessage(
    { text: `yes ${card.confirmCode}`, sessionId: "devices:supervisor:main", channel: "node", from: "node:mac" },
    { principal: ownerPrincipal("owner") }
  );

  assert.match(seenTurnContext, /could not deliver immediately/i);
  assert.equal(firstPivotRes?.ok, true);
  assert.equal(firstPivotRes?.result?.started, true, "first failover pivot must execute immediately without a second confirmation code");
  assert.equal(h.ran.length, 2);
  assert.equal(h.ran[1].tool, "fleet_start_session");
  assert.equal(h.ran[1].approvedBy, "owner:owner:failover-pivot");

  // Strictly one-shot: a second fleet_start_session on the same tainted turn asks again
  assert.equal(secondPivotRes?.result?.status, "awaiting_owner_confirmation");
});

test("failover pivot never bypasses Hard Red Lines, ask-mode categories, denied cards, or delivered sends", async (t) => {
  // 1. Hard Red Line (merge) stays gated
  const h1 = makeHarness(t);
  const c1 = h1.enqueueSend();
  let mergeRes = null;
  h1.setGenerate(async (req) => {
    mergeRes = await h1.tools.invoke("fleet_act_card", { op: "merge", prRef: "Spshulem/openAGI#760" }, req.context);
    return { text: "done", provider: "stub", model: "stub", toolCalls: [] };
  });
  await h1.host.handleMessage({ text: `yes ${c1.confirmCode}`, sessionId: "devices:supervisor:main" }, { principal: ownerPrincipal("owner") });
  assert.equal(mergeRes?.result?.status, "awaiting_owner_confirmation");

  // 2. session_launch: "ask" stays gated
  const h2 = makeHarness(t, { categories: { session_messaging: "auto", session_launch: "ask" } });
  const c2 = h2.enqueueSend();
  let launchAskRes = null;
  h2.setGenerate(async (req) => {
    launchAskRes = await h2.tools.invoke("fleet_start_session", { project: "AI-SEO" }, req.context);
    return { text: "done", provider: "stub", model: "stub", toolCalls: [] };
  });
  await h2.host.handleMessage({ text: `yes ${c2.confirmCode}`, sessionId: "devices:supervisor:main" }, { principal: ownerPrincipal("owner") });
  assert.equal(launchAskRes?.result?.status, "awaiting_owner_confirmation");

  // 3. Denied card ("no 79") never grants a pivot
  const h3 = makeHarness(t);
  const c3 = h3.enqueueSend();
  let afterDenyRes = null;
  h3.setGenerate(async (req) => {
    req.context.__turn.untrusted = true;
    afterDenyRes = await h3.tools.invoke("fleet_start_session", { project: "AI-SEO" }, req.context);
    return { text: "done", provider: "stub", model: "stub", toolCalls: [] };
  });
  await h3.host.handleMessage({ text: `no ${c3.confirmCode}`, sessionId: "devices:supervisor:main" }, { principal: ownerPrincipal("owner") });
  assert.equal(afterDenyRes?.result?.status, "awaiting_owner_confirmation");

  // 4. Delivered send (status: "sent") never grants a pivot
  const h4 = makeHarness(t, {
    sendHandler: async () => ({ status: "sent", delivered: true })
  });
  const c4 = h4.enqueueSend();
  let afterSentRes = null;
  h4.setGenerate(async (req) => {
    afterSentRes = await h4.tools.invoke("fleet_start_session", { project: "AI-SEO" }, req.context);
    return { text: "done", provider: "stub", model: "stub", toolCalls: [] };
  });
  await h4.host.handleMessage({ text: `yes ${c4.confirmCode}`, sessionId: "devices:supervisor:main" }, { principal: ownerPrincipal("owner") });
  assert.equal(afterSentRes?.result?.status, "awaiting_owner_confirmation");
});

test("fleet_send_message prepareApprovalArgs and summarize flag offline Paseo hosts", async () => {
  const registry = new ToolRegistry();
  const supervisor = {
    sendOwnerMessage: async () => ({ delivery: { status: "sent" } }),
    getState: () => ({
      snapshot: {
        threads: [
          {
            key: "paseo:srv_off.1",
            kind: "paseo",
            title: "PULL framework",
            hostOnline: false
          }
        ]
      }
    })
  };
  registerFleetTools(registry, supervisor);
  const sendTool = registry.get("fleet_send_message");
  const prepared = await sendTool.prepareApprovalArgs({ key: "paseo:srv_off.1", message: "Status check" }, {});
  assert.equal(prepared.hostOffline, true);
  assert.match(sendTool.summarize(prepared), /\(host offline — will queue\)/);
});
