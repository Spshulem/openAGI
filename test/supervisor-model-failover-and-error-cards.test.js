import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { classifyThread } from "../src/fleet/classify.js";
import { DEFAULTS } from "../src/fleet/contracts.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks } from "../src/fleet/playbooks.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { defaultPreferences } from "../src/fleet/preferences.js";

function makeTempDir(t, prefix = "openagi-model-failover-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("400 unknown provider for model claude-opus-5-5 classifies as model-limit, auto-fails over to Codex, and suppresses Got-it error cards", async (t) => {
  const nowIso = "2026-12-03T23:05:00.000Z";
  const nowMs = Date.parse(nowIso);

  const thread = paseoThread(
    {
      id: "ag_mcp_ux",
      status: "error",
      cwd: "/home/dev/buildbetter",
      title: "Spencer's BuildBetter MCP settings UX request",
      provider: "claude",
      model: "claude-opus-5-5",
      lastError: "API Error: 400 unknown provider for model claude-opus-5-5",
      updatedAt: nowIso,
      requiresAttention: true,
      attentionReason: "error"
    },
    "srv_local",
    [
      { item: { type: "user_message", text: "Implement BuildBetter MCP settings UX" }, timestamp: "2026-12-03T23:00:00.000Z" },
      { item: { type: "assistant_message", text: "[System Error] API Error: 400 unknown provider for model claude-opus-5-5." }, timestamp: nowIso }
    ],
    true
  );

  assert.equal(thread.agentStatus, "error");
  assert.equal(thread.error?.kind, "model-limit");

  const classified = classifyThread(thread, { pr: null, infra: null, now: nowMs });
  assert.equal(classified.state, "infra-blocked");
  assert.equal(classified.infraKind, "model-limit");

  // Policy ask fallback (when failover is off or unavailable) uses clean model-unavailable wording.
  const decision = decideThread(classified, thread, {
    mode: "auto",
    config: { mode: "auto", selfSessionIds: [], limits: { ...DEFAULTS } },
    playbooks: loadPlaybooks(),
    now: nowMs + 20 * 60_000,
    delivery: { mode: "cli", ready: true }
  });
  assert.equal(decision.action, "ask-user");
  assert.match(decision.question.title, /claude-opus-5-5 unavailable\. Switch model\?/);

  // Full FleetSupervisor.act() in Auto mode auto-fails over Claude -> Codex and emits NO "Got it" session-error card.
  const dataDir = makeTempDir(t);
  let createdConfig = null;
  const fakeApi = {
    agents: {
      list: async () => ({
        entries: [{
          id: "ag_mcp_ux",
          status: "error",
          cwd: "/home/dev/buildbetter",
          title: "Spencer's BuildBetter MCP settings UX request",
          provider: "claude",
          model: "claude-opus-5-5"
        }]
      }),
      ref: () => ({
        current: () => ({
          id: "ag_mcp_ux",
          status: "error",
          cwd: "/home/dev/buildbetter",
          title: "Spencer's BuildBetter MCP settings UX request",
          provider: "claude",
          model: "claude-opus-5-5"
        }),
        refresh: async () => ({
          agent: {
            id: "ag_mcp_ux",
            status: "error",
            cwd: "/home/dev/buildbetter",
            title: "Spencer's BuildBetter MCP settings UX request",
            provider: "claude",
            model: "claude-opus-5-5"
          }
        }),
        timeline: { refetch: async () => ({ entries: [] }) }
      }),
      create: async (arg) => {
        createdConfig = arg.config;
        return { id: "ag_codex_cont", current: () => ({ id: "ag_codex_cont", status: "running", provider: "codex", model: "gpt-6.2-sol" }) };
      }
    },
    providers: {
      waitForReady: async () => ({
        entries: [
          { provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5" }] },
          { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }] }], modes: [{ id: "full-access" }] },
          { provider: "antigravity", status: "ready", models: [{ id: "gemini-4-neon" }], modes: [{ id: "full-access" }] }
        ]
      })
    }
  };
  const paseoFactory = () => ({
    info: { serverId: "srv_local" },
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_local" }, hosts: [{ serverId: "srv_local", enabled: true, status: "online" }] }),
      client: async () => fakeApi
    },
    agents: fakeApi.agents,
    providers: fakeApi.providers
  });

  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    deps: { paseoFactory }
  });
  t.after(() => sup.stop?.());
  sup.lastThreads.set(thread.key, thread);

  await sup.act([decision], {
    mode: "auto",
    byKey: new Map([[thread.key, thread]]),
    manager: null,
    started: nowMs,
    config: sup.config,
    items: [{ thread, classified, pr: null }],
    skipReview: true
  });

  assert.equal(createdConfig?.provider, "codex/gpt-6.2-sol", "Claude failure prefers Codex over Antigravity when Codex is ready");
  const openSessionErrors = sup.store.openQuestions().filter((q) => q.kind === "session-error");
  assert.equal(openSessionErrors.length, 0, "must not surface a Got-it session-error card after automatic failover");
});

test("overloaded capacity errors back off first and auto-fail over once retries are exhausted", async (t) => {
  const dataDir = makeTempDir(t);
  const nowIso = "2026-12-03T23:05:00.000Z";
  const nowMs = Date.parse(nowIso);
  const thread = {
    key: "paseo:srv_local.ag_cap",
    kind: "paseo",
    id: "ag_cap",
    title: "BuildBetter capacity test",
    workspace: "buildbetter",
    agentStatus: "error",
    lastActivityAt: nowIso,
    lastAgentAt: nowIso,
    error: { kind: "overloaded", text: "Selected model is at capacity", resetAt: null, at: nowIso },
    meta: { serverId: "srv_local", provider: "codex", model: "gpt-6.2-sol", isLocalHost: true, paseoCwd: "/home/dev/buildbetter" }
  };
  const classified = { state: "infra-blocked", infraKind: "overloaded", reason: "overloaded" };

  let failoverCalls = 0;
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } }
  });
  t.after(() => sup.stop?.());
  sup.lastThreads.set(thread.key, thread);
  sup.linkedFailoverContinuation = async () => ({ status: "none" });
  sup.switchPaseoProvider = async () => {
    failoverCalls += 1;
    return { ok: true, reused: false, oldKey: thread.key, newKey: "paseo:srv_local.ag_alt" };
  };

  // 1. While policy is still backing off / waiting to retry, do NOT prematurely fail over.
  await sup.act(
    [{ threadKey: thread.key, state: "infra-blocked", action: "wait", reason: "overloaded; backing off 5m" }],
    {
      mode: "auto",
      byKey: new Map([[thread.key, thread]]),
      manager: null,
      started: nowMs,
      config: sup.config,
      items: [{ thread, classified, pr: null }],
      skipReview: true
    }
  );
  assert.equal(failoverCalls, 0, "transient capacity hit waits for scheduled backoff retries before failing over");

  // 2. Once policy exhausts backoff retries and escalates to stuck, auto-fail over cleanly.
  await sup.act(
    [{
      threadKey: thread.key,
      state: "infra-blocked",
      action: "ask-user",
      playbook: "resume",
      question: {
        kind: "stuck",
        dedupeKey: `stuck:${thread.key}`,
        threadKey: thread.key,
        title: "BuildBetter capacity test stuck after 3 retries",
        body: "Selected model is at capacity",
        options: ["retry", "later"]
      }
    }],
    {
      mode: "auto",
      byKey: new Map([[thread.key, thread]]),
      manager: null,
      started: nowMs,
      config: sup.config,
      items: [{ thread, classified, pr: null }],
      skipReview: true
    }
  );
  assert.equal(failoverCalls, 1, "exhausted capacity retries trigger automatic provider failover");
});

test("buildSupervisorCard never recommends 'Got it' with generic caveats boilerplate on session-error cards", () => {
  const card = buildSupervisorCard(
    {
      id: "fq_err_1",
      kind: "session-error",
      status: "open",
      threadKey: "paseo:srv_local.ag_1",
      title: "BuildBetter MCP settings: session hit an error",
      body: "Runtime tool crash in build step",
      options: ["Got it"],
      createdAt: "2026-12-03T23:05:00.000Z"
    },
    { prefs: defaultPreferences() }
  );
  assert.doesNotMatch(card.recommendation ?? "", /Got it.*caveats above look right/i);
  assert.match(card.recommendation ?? "", /unrecovered error|switch provider|recovery/i);
});
