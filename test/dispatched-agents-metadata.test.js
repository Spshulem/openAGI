// Tests for structured `dispatchedAgents` metadata extraction, persistence on
// Supervisor assistant messages, and preservation across shared conversation
// history serialization (GET /conversations/supervisor/messages).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDurableRuntime } from "../src/index.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { extractDispatchedAgents, MAX_DISPATCHED_AGENTS, sanitizeDispatchedAgents } from "../src/dispatched-agents.js";
import { appendSharedThreadMessages, sharedSessionId, sharedThreadHistory } from "../src/shared-conversations.js";

test("extractDispatchedAgents extracts compact metadata across fleet dispatch tools, skips held/failed calls, enriches from snapshot, and caps at 12", () => {
  const mockFleetSupervisor = {
    getState: () => ({
      snapshot: {
        threads: [
          {
            key: "paseo:mac-studio.agent-1",
            title: "Billing Retry Worker",
            project: "billing-api",
            host: "mac-studio"
          }
        ]
      }
    })
  };

  const calls = [
    // Held for owner approval -> must NOT be recorded as dispatched yet!
    {
      name: "fleet_send_to_session",
      arguments: { key: "paseo:mac-studio.held-99" },
      result: { ok: true, result: { executed: false, status: "awaiting_owner_confirmation", actionId: "act-1" } }
    },
    // Failed call -> must NOT be recorded.
    {
      name: "fleet_nudge",
      arguments: { key: "paseo:mac-studio.fail-1" },
      result: { ok: false, error: "host_offline" }
    },
    // Read-only non-dispatch tool -> ignored.
    {
      name: "fleet_status",
      arguments: {},
      result: { ok: true, result: { threads: [] } }
    },
    // Valid fleet_send_to_session enriched from snapshot.
    {
      name: "fleet_send_to_session",
      arguments: { key: "paseo:mac-studio.agent-1", message: "Ship the retry fix" },
      result: { ok: true, result: { status: "sent", verifiedAt: "2026-12-08T01:00:00Z" } }
    },
    // Valid fleet_start_session returning nested session object.
    {
      name: "fleet_start_session",
      arguments: { workspace: "openAGI", title: "Importers rollout", prompt: "Build Antigravity importer" },
      result: {
        ok: true,
        result: {
          ok: true,
          status: "started",
          session: {
            key: "paseo:linux-box.agent-2",
            title: "Importers rollout",
            workspace: "openAGI",
            serverId: "linux-box"
          }
        }
      }
    },
    // Valid fleet_handoff + fleet_resume + fleet_act batch.
    {
      name: "fleet_handoff",
      arguments: { threadKey: "paseo:mac-book.agent-3", project: "mobile-ios" },
      result: { ok: true, result: { status: "queued", title: "iOS Chat Pulse" } }
    },
    {
      name: "fleet_batch_cards",
      arguments: { op: "merge_green" },
      result: {
        ok: true,
        result: {
          results: [
            { threadKey: "paseo:mac-studio.pr-401", title: "PR #401 Fix OAuth", project: "auth", status: "done" },
            { threadKey: "paseo:mac-studio.pr-402", title: "PR #402 Dark OLED", project: "mac-app", status: "done" }
          ]
        }
      }
    }
  ];

  const extracted = extractDispatchedAgents(calls, {
    fleetSupervisor: mockFleetSupervisor,
    nowIso: () => "2026-12-08T01:05:00Z"
  });

  assert.equal(extracted.length, 5);
  assert.deepEqual(extracted[0], {
    threadKey: "paseo:mac-studio.agent-1",
    title: "Billing Retry Worker",
    project: "billing-api",
    host: "mac-studio",
    action: "sent",
    state: "sent",
    at: "2026-12-08T01:00:00Z"
  });
  assert.deepEqual(extracted[1], {
    threadKey: "paseo:linux-box.agent-2",
    title: "Importers rollout",
    project: "openAGI",
    host: "linux-box",
    action: "started",
    state: "started",
    at: "2026-12-08T01:05:00Z"
  });
  assert.equal(extracted[2].action, "handed_off");
  assert.equal(extracted[2].state, "queued");
  assert.equal(extracted[2].host, "mac-book");
  assert.equal(extracted[3].threadKey, "paseo:mac-studio.pr-401");
  assert.equal(extracted[3].action, "merge_green");

  // Enforce max 12 cap.
  const manyCalls = Array.from({ length: 20 }, (_, i) => ({
    name: "fleet_nudge",
    arguments: { key: `paseo:host.agent-${i}` },
    result: { ok: true, result: { status: "sent", title: `Agent ${i}` } }
  }));
  const capped = extractDispatchedAgents(manyCalls, { nowIso: () => "2026-12-08T02:00:00Z" });
  assert.equal(capped.length, MAX_DISPATCHED_AGENTS);
  assert.equal(capped.length, 12);
});

test("Supervisor assistant message persists dispatchedAgents via AgentHost and preserves them in sharedThreadHistory", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dispatched-agents-"));
  const runtime = createDurableRuntime({ dataDir });
  t.after(async () => {
    try { await runtime.sessionIndex?.ready; } catch { /* ignore */ }
    try { runtime.sessionIndex?.close?.(); } catch { /* ignore */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const tools = runtime.tools;
  const store = runtime.agentHost.store;

  tools.register({
    name: "fleet_send_to_session",
    description: "Send message to fleet session",
    needsConfirmation: false,
    parameters: { type: "object", properties: { key: { type: "string" }, message: { type: "string" } } },
    handler: async (args) => ({
      ok: true,
      threadKey: args.key,
      title: "Payments Webhook Fix",
      project: "payments",
      host: "mac-studio",
      status: "sent",
      verifiedAt: "2026-12-08T03:00:00Z"
    })
  });
  tools.register({
    name: "fleet_start_session",
    description: "Start a new fleet session",
    needsConfirmation: false,
    parameters: { type: "object", properties: { workspace: { type: "string" }, prompt: { type: "string" } } },
    handler: async (args) => ({
      ok: true,
      status: "started",
      session: {
        key: "paseo:linux-dev.new-42",
        title: "OpenCode Importer",
        workspace: args.workspace,
        serverId: "linux-dev"
      }
    })
  });

  runtime.agentHost.modelProvider = {
    isConfigured: () => true,
    async generate({ toolRegistry, context }) {
      const r1 = await toolRegistry.invoke("fleet_send_to_session", {
        key: "paseo:mac-studio.pay-1",
        message: "Run webhook integration suite"
      }, context);
      const r2 = await toolRegistry.invoke("fleet_start_session", {
        workspace: "openAGI",
        prompt: "Implement OpenCode importer"
      }, context);
      return {
        provider: "mock",
        model: "mock-model",
        text: "Dispatched both agents: Payments Webhook Fix and OpenCode Importer.",
        toolCalls: [
          {
            name: "fleet_send_to_session",
            arguments: { key: "paseo:mac-studio.pay-1", message: "Run webhook integration suite" },
            result: r1
          },
          {
            name: "fleet_start_session",
            arguments: { workspace: "openAGI", prompt: "Implement OpenCode importer" },
            result: r2
          }
        ]
      };
    }
  };

  const host = runtime.agentHost;
  const sessionId = sharedSessionId("supervisor", "main");

  const turn = await host.handleMessage({
    sessionId,
    channel: "supervisor",
    from: "owner",
    text: "Kick off the payments test and start the OpenCode importer"
  }, { principal: ownerPrincipal("owner") });

  assert.equal(turn.dispatchedAgents.length, 2);

  // Persisted directly on assistant message record in store.
  const storedSession = store.getSession(sessionId);
  const assistantMsg = storedSession.messages.filter((m) => m.role === "assistant").at(-1);
  assert.ok(assistantMsg);
  assert.equal(assistantMsg.metadata.dispatchedAgents.length, 2);
  assert.equal(assistantMsg.metadata.dispatchedAgents[0].threadKey, "paseo:mac-studio.pay-1");
  assert.equal(assistantMsg.metadata.dispatchedAgents[0].action, "sent");
  assert.equal(assistantMsg.metadata.dispatchedAgents[1].threadKey, "paseo:linux-dev.new-42");
  assert.equal(assistantMsg.metadata.dispatchedAgents[1].action, "started");

  // Shared conversation history serialization (used by GET /conversations/supervisor/messages) preserves dispatchedAgents + existing tools cleanly!
  const history = sharedThreadHistory(store, "supervisor", { conversationId: "main", limit: 20 });
  const projectedAssistant = history.messages.filter((m) => m.role === "assistant").at(-1);
  assert.ok(projectedAssistant);
  assert.equal(projectedAssistant.tools.length, 2);
  assert.equal(projectedAssistant.dispatchedAgents.length, 2);
  assert.deepEqual(
    projectedAssistant.dispatchedAgents.map((a) => ({
      threadKey: a.threadKey,
      title: a.title,
      project: a.project,
      host: a.host,
      action: a.action,
      state: a.state
    })),
    [
      {
        threadKey: "paseo:mac-studio.pay-1",
        title: "Payments Webhook Fix",
        project: "payments",
        host: "mac-studio",
        action: "sent",
        state: "sent"
      },
      {
        threadKey: "paseo:linux-dev.new-42",
        title: "OpenCode Importer",
        project: "openAGI",
        host: "linux-dev",
        action: "started",
        state: "started"
      }
    ]
  );

  // Appending assistant message with dispatchedAgents via appendSharedThreadMessages also preserves sanitized items.
  const appended = appendSharedThreadMessages(store, "supervisor", {
    conversationId: "main",
    messages: [{
      role: "assistant",
      text: "Nudged CI fixer.",
      dispatchedAgents: [{
        threadKey: "paseo:mac-studio.ci-7",
        title: "CI Fixer",
        project: "openAGI",
        action: "nudged",
        state: "sent",
        at: "2026-12-08T03:10:00Z"
      }]
    }]
  });
  assert.equal(appended.appended[0].dispatchedAgents.length, 1);
  assert.equal(appended.appended[0].dispatchedAgents[0].host, "mac-studio");
  assert.equal(sanitizeDispatchedAgents([{ threadKey: "" }, null]).length, 0);
});
