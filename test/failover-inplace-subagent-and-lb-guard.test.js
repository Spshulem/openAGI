import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { paseoThread } from "../src/fleet/sources/paseo.js";
import { failoverPaseoSessionProvider, formatFailoverExcerpt, buildFailoverPriorTail } from "../src/fleet/paseo-delivery.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { clearLoadBalancerStatusCache, readExhaustedLoadBalancerProviders } from "../src/fleet/lb-status.js";

function makeTempDir(t, prefix = "openagi-failover-inplace-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFactory(api, serverId = "srv_local") {
  return () => ({
    ...api,
    info: { serverId },
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId }, hosts: [{ serverId, enabled: true, status: "online" }] }),
      client: async () => api
    }
  });
}

test("background Paseo subagents (background:true / paseo.parent-agent-id) are watchOnly and never promoted to top-level failover chats", async (t) => {
  const nowIso = "2026-12-09T17:39:00.000Z";
  const subagent = {
    id: "ag_sub_19b6",
    status: "error",
    cwd: "/home/dev/ai-seo/bullard",
    title: "Dec 9 read-only staging checkpoint and quotes",
    provider: "claude",
    model: "claude-sonnet-5-5",
    background: true,
    labels: {
      "paseo.parent-server-id": "srv_local",
      "paseo.parent-agent-id": "ag_parent_276a"
    },
    lastError: "API Error: 400 unknown provider for model claude-sonnet-5-5",
    updatedAt: nowIso,
    requiresAttention: false
  };

  const thread = paseoThread(subagent, "srv_local", [
    { item: { type: "assistant_message", text: "[System Error] API Error: 400 unknown provider for model claude-sonnet-5-5" }, timestamp: nowIso }
  ], true);

  assert.equal(thread.watchOnly, true);
  assert.equal(thread.meta.isSubagent, true);
  assert.equal(thread.meta.paseoBackground, true);
  assert.equal(thread.meta.parentAgentId, "ag_parent_276a");

  let creates = 0;
  const api = {
    agents: {
      ref: () => ({
        current: () => subagent,
        refresh: async () => ({ agent: subagent }),
        timeline: { refetch: async () => ({ entries: [] }) }
      }),
      list: async () => ({ entries: [{ agent: subagent }] }),
      create: async () => { creates += 1; return { id: "ag_unexpected" }; }
    },
    providers: {
      waitForReady: async () => ({ entries: [
        { provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5" }] },
        { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol" }] }
      ] })
    }
  };

  const direct = await failoverPaseoSessionProvider({
    config: { paseo: { enabled: true } },
    thread,
    reason: subagent.lastError,
    factory: makeFactory(api)
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.status, "skipped");
  assert.equal(creates, 0);

  const dataDir = makeTempDir(t);
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    deps: { paseoFactory: makeFactory(api) }
  });
  t.after(() => sup.stop?.());
  sup.lastThreads.set(thread.key, thread);

  const supRes = await sup.switchPaseoProvider(thread.key, { reason: subagent.lastError });
  assert.equal(supRes.ok, false);
  assert.equal(supRes.status, "skipped");
  assert.equal(creates, 0);
});

test("same-provider model failover updates the existing Paseo session IN-PLACE with 0 new chats created and records sameProviderHops", async (t) => {
  const nowIso = "2026-12-09T17:40:00.000Z";
  const agent = {
    id: "ag_codex_live",
    status: "error",
    cwd: "/home/dev/buildbetter",
    title: "Fix staging quotes",
    provider: "codex",
    model: "gpt-6.2-sol",
    effectiveThinkingOptionId: "high",
    updatedAt: nowIso
  };
  let creates = 0;
  let appliedCfg = null;
  const sentPrompts = [];
  const ref = {
    current: () => agent,
    refresh: async () => ({ agent }),
    timeline: { refetch: async () => ({ entries: [] }) },
    applyConfig: async (cfg) => { appliedCfg = cfg; },
    send: async (text, opts) => { sentPrompts.push({ text, opts }); return { ok: true }; }
  };
  const api = {
    agents: {
      ref: () => ref,
      list: async () => ({ entries: [{ agent }] }),
      create: async () => { creates += 1; return { id: "ag_should_not_create" }; }
    },
    providers: {
      waitForReady: async () => ({ entries: [
        { provider: "codex", status: "ready", models: [
          { id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }] },
          { id: "gpt-6.2-astra", thinkingOptions: [{ id: "high" }] }
        ] },
        { provider: "antigravity", status: "ready", models: [{ id: "gemini-4-neon" }] }
      ] })
    }
  };

  const thread = {
    key: "paseo:srv_local.ag_codex_live",
    kind: "paseo",
    id: agent.id,
    title: agent.title,
    agentStatus: "error",
    lastActivityAt: nowIso,
    lastAgentAt: nowIso,
    error: { kind: "overloaded", text: "Selected model is at capacity", at: nowIso },
    meta: { serverId: "srv_local", isLocalHost: true, paseoCwd: agent.cwd, provider: "codex", model: "gpt-6.2-sol" }
  };

  const dataDir = makeTempDir(t);
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    deps: { paseoFactory: makeFactory(api) }
  });
  // These tests cover OpenAGI-owned Paseo failover (the default owner is the auto-resume plugin).
  sup.store.savePreferences({ ...sup.store.preferences(), paseoFailoverOwner: "openagi" });
  t.after(() => sup.stop?.());
  sup.lastThreads.set(thread.key, thread);

  const res = await sup.switchPaseoProvider(thread.key, { reason: "Selected model is at capacity" });
  assert.equal(res.ok, true);
  assert.equal(res.inPlace, true);
  assert.equal(res.newKey, thread.key);
  assert.equal(creates, 0, "must NOT call api.agents.create on same-provider switch when host supports in-place mutation");
  assert.equal(appliedCfg?.modelId, "gpt-6.2-astra");
  assert.equal(appliedCfg?.thinkingOptionId, "high");
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0].text, /in-place to codex\/gpt-6\.2-astra/i);
  assert.equal(sup.store.mutedUntil(thread.key), null, "in-place updated live session must NOT be muted");

  const chain = sup.store.failoverChainInfo(thread.key);
  assert.equal(chain.sameProviderHops, 1, "in-place same-provider switch counts toward sameProviderHops so a second failure crosses providers");
  assert.deepEqual([...chain.ancestors], []);
});

test("readExhaustedLoadBalancerProviders detects 0/N active accounts and failover skips exhausted providers directly in 1 hop", async (t) => {
  const homeDir = makeTempDir(t, "openagi-lb-home-");
  const authDir = path.join(homeDir, ".config", "cliproxy-native", "auth");
  const stateDir = path.join(homeDir, ".local", "state", "cliproxy-native");
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  fs.writeFileSync(path.join(authDir, "claude-a.json"), JSON.stringify({ type: "claude", email: "a@example.com", disabled: true }));
  fs.writeFileSync(path.join(authDir, "claude-b.json"), JSON.stringify({ type: "claude", email: "b@example.com", disabled: true }));
  fs.writeFileSync(path.join(authDir, "codex-a.json"), JSON.stringify({ type: "codex", email: "c@example.com", disabled: false }));
  fs.writeFileSync(path.join(stateDir, "quota-guard.json"), JSON.stringify({
    accounts: {
      "claude-a.json": { provider: "claude", disabled: true, guard_hold: { until: "2099-01-01T00:00:00Z" } },
      "claude-b.json": { provider: "claude", disabled: true, guard_hold: { until: "2099-01-01T00:00:00Z" } },
      "codex-a.json": { provider: "codex", disabled: false }
    }
  }));

  clearLoadBalancerStatusCache();
  const exhausted = await readExhaustedLoadBalancerProviders({ homeDir, forceRefresh: true });
  assert.deepEqual(exhausted, ["claude"]);

  const nowIso = "2026-12-09T17:39:29.000Z";
  const agent = {
    id: "ag_claude_dead",
    status: "error",
    cwd: "/home/dev/ai-seo/bullard",
    title: "Staging checkpoint",
    provider: "claude",
    model: "claude-sonnet-5-5",
    updatedAt: nowIso
  };
  let createdConfig = null;
  const api = {
    agents: {
      ref: () => ({
        current: () => agent,
        refresh: async () => ({ agent }),
        timeline: { refetch: async () => ({ entries: [] }) },
        applyConfig: async () => { throw new Error("must not attempt in-place switch onto exhausted claude"); },
        send: async () => { throw new Error("must not send to exhausted claude"); }
      }),
      list: async () => ({ entries: [{ agent }] }),
      create: async (input) => {
        createdConfig = input.config;
        return { id: "ag_codex_single_hop", current: () => ({ id: "ag_codex_single_hop", status: "running", ...input.config }) };
      }
    },
    providers: {
      waitForReady: async () => ({ entries: [
        { provider: "claude", status: "ready", models: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }] },
        { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }] }] }
      ] })
    }
  };

  const dataDir = makeTempDir(t);
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1", timeoutMs: 5000 } },
    deps: {
      paseoFactory: makeFactory(api),
      readExhaustedProviders: async () => readExhaustedLoadBalancerProviders({ homeDir })
    }
  });
  // These tests cover OpenAGI-owned Paseo failover (the default owner is the auto-resume plugin).
  sup.store.savePreferences({ ...sup.store.preferences(), paseoFailoverOwner: "openagi" });
  t.after(() => sup.stop?.());

  const thread = {
    key: "paseo:srv_local.ag_claude_dead",
    kind: "paseo",
    id: agent.id,
    title: agent.title,
    agentStatus: "error",
    lastActivityAt: nowIso,
    lastAgentAt: nowIso,
    error: { kind: "model-limit", text: "API Error: 400 unknown provider for model claude-sonnet-5-5", at: nowIso },
    meta: { serverId: "srv_local", isLocalHost: true, paseoCwd: agent.cwd, provider: "claude", model: "claude-sonnet-5-5" }
  };
  sup.lastThreads.set(thread.key, thread);

  const res = await sup.switchPaseoProvider(thread.key, { reason: "blocked: model-limit" });
  assert.equal(res.ok, true);
  assert.equal(createdConfig?.provider, "codex/gpt-6.2-sol", "must skip exhausted claude/claude-opus-5-5 and cross directly to codex in 1 hop");
});

test("cross-provider failover archives a dead supervisor-created intermediate clone with no human replies, but never archives a human-started chat", async () => {
  const nowIso = "2026-12-09T17:40:36.000Z";
  for (const isSupervisorClone of [true, false]) {
    let archivedCalls = 0;
    const agent = {
      id: isSupervisorClone ? "ag_sup_clone" : "ag_human_chat",
      status: "error",
      cwd: "/home/dev/ai-seo/bullard",
      title: "Staging checkpoint",
      provider: "claude",
      model: "claude-opus-5-5",
      labels: isSupervisorClone ? { "openagi.created_by": "supervisor" } : {},
      updatedAt: nowIso
    };
    const api = {
      agents: {
        ref: () => ({
          current: () => agent,
          refresh: async () => ({ agent }),
          archive: async () => { archivedCalls += 1; },
          timeline: {
            refetch: async () => ({
              entries: [
                { item: { type: "user_message", text: isSupervisorClone ? "[OpenAGI supervisor] Automatic provider failover..." : "Please check staging" } }
              ]
            })
          }
        }),
        list: async () => ({ entries: [{ agent }] }),
        create: async (input) => ({ id: "ag_codex_next", current: () => ({ id: "ag_codex_next", status: "running", ...input.config }) })
      },
      providers: {
        waitForReady: async () => ({ entries: [
          { provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5" }] },
          { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }] }] }
        ] })
      }
    };

    const res = await failoverPaseoSessionProvider({
      config: { paseo: { enabled: true } },
      thread: {
        key: `paseo:srv_local.${agent.id}`,
        kind: "paseo",
        id: agent.id,
        title: agent.title,
        error: { kind: "model-limit", text: "503 Service Unavailable: auth_unavailable: no auth available", at: nowIso },
        meta: { serverId: "srv_local", paseoCwd: agent.cwd, provider: "claude", model: "claude-opus-5-5" }
      },
      reason: "blocked: model-limit",
      factory: makeFactory(api)
    });

    assert.equal(res.ok, true);
    assert.equal(res.toProvider, "codex", "auth_unavailable in thread.error.text must cross providers even when reason says blocked: model-limit");
    assert.equal(archivedCalls, isSupervisorClone ? 1 : 0);
    assert.equal(Boolean(res.archivedSource), isSupervisorClone);
  }
});

test("failover handoff preserves full Goal/Definition of Done/title, strips supervisor nudge spam, and never clips mid-word", async () => {
  const longTitle = "Scope a BuildBetter Knowledge feature: Connect GitHub -> Convert to Knowledge Index & Code Retrieval Benchmark";
  const longGoal = "Benchmark code retrieval on the BuildBetter repo with the existing Knowledge index and implement the simplest measurable winner with complete telemetry and rollback safety.";
  const longDone = "Reproducible benchmark on a pinned BuildBetter snapshot compares current Knowledge search, PageIndex, Graphify and a permissive alternative where runnable; reports quality, latency, refresh and footprint, license and exact blockers. Verify a tested default-off feature flag and complete rollout instructions.";
  const longAssistantReply = "I have verified the candidate implementations before rerunning anything: PageIndex is MIT and builds hierarchical document trees, while Graphify is Apache-2.0 and performs local Tree-sitter extraction plus graph edges. Neither is a drop-in code parser for BuildBetter's existing page/index contracts. I am now recording the implementation plan and will benchmark both against the same synthetic code fixture before wiring the extractor into the pipeline and validating all edge cases.";

  const timelineEntries = [
    { item: { type: "user_message", text: "Compare PageIndex and Graphify on BuildBetter." } },
    { item: { type: "assistant_message", text: longAssistantReply } },
    { item: { type: "user_message", text: "[OpenAGI supervisor] continue — get this across the finish line to merge." } },
    { item: { type: "user_message", text: "[OpenAGI supervisor] continue — get this across the finish line to merge." } },
    { item: { type: "user_message", text: "[OpenAGI supervisor] continue — get this across the finish line to merge." } },
    { item: { type: "assistant_message", text: "[System Error] 503 overloaded" } }
  ];

  // 1. Supervisor nudge spam and [System Error] are stripped; full assistant reply (>420 chars) stays intact.
  const tail = buildFailoverPriorTail(timelineEntries, []);
  assert.doesNotMatch(tail, /\[OpenAGI supervisor\]/);
  assert.doesNotMatch(tail, /\[System Error\]/);
  assert.match(tail, /Compare PageIndex and Graphify on BuildBetter\./);
  assert.match(tail, /validating all edge cases\./);

  // 2. Word-boundary truncation never cuts mid-word like "default-of...".
  const clipped = formatFailoverExcerpt("Verify a tested default-off feature flag cleanly", 26);
  assert.ok(!clipped.includes("default-of"), `expected word boundary, got: ${clipped}`);
  assert.ok(clipped.endsWith("…"));

  // 3. End-to-end cross-provider failover prompt preserves full title, Goal, and Definition of Done (>260 chars).
  let createdPrompt = null;
  const agent = {
    id: "ag_claude_quota",
    status: "error",
    cwd: "/home/dev/buildbetter",
    title: longTitle,
    provider: "claude",
    model: "claude-opus-5-5",
    updatedAt: "2026-12-10T01:00:00.000Z"
  };
  const api = {
    agents: {
      ref: () => ({
        current: () => agent,
        refresh: async () => ({ agent }),
        timeline: { refetch: async () => ({ entries: timelineEntries }) }
      }),
      list: async () => ({ entries: [{ agent }] }),
      create: async (opts) => {
        createdPrompt = opts.prompt;
        return { id: "ag_codex_new" };
      }
    },
    providers: {
      waitForReady: async () => ({
        entries: [
          { provider: "claude", status: "ready", models: [{ id: "claude-opus-5-5" }] },
          { provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol" }] }
        ]
      })
    }
  };
  const res = await failoverPaseoSessionProvider({
    config: { paseo: { enabled: true } },
    thread: {
      kind: "paseo",
      id: agent.id,
      key: `paseo:srv_local.${agent.id}`,
      title: longTitle,
      error: { kind: "quota", text: "weekly quota exhausted", at: agent.updatedAt },
      meta: { serverId: "srv_local", paseoCwd: agent.cwd, provider: "claude", model: "claude-opus-5-5" }
    },
    reason: "weekly quota exhausted",
    goalContext: { goal: longGoal, doneCriteria: longDone },
    factory: makeFactory(api)
  });
  assert.equal(res.ok, true);
  assert.ok(createdPrompt.includes(longTitle), "full title should not be cut mid-word");
  assert.ok(createdPrompt.includes("Verify a tested default-off feature flag and complete rollout instructions."), "Definition of Done must not be cut off");
  assert.ok(createdPrompt.includes("validating all edge cases."), "assistant message must not be cut off at 420 chars");
  assert.doesNotMatch(createdPrompt, /Owner: \[OpenAGI supervisor\]/, "repeated supervisor nudges must not pollute priorTail");
});
