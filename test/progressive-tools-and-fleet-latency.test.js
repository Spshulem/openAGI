import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PROGRESSIVE_CORE_TOOL_NAMES, ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { auditOpenPrs } from "../src/fleet/pr-audit.js";

function tempDir(t, prefix = "openagi-prog-speed-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("progressive tool mode shrinks large registries to core set while search_tools + run_tool enforce all gates", async (t) => {
  const prevFlag = process.env.OPENAGI_PROGRESSIVE_TOOLS;
  process.env.OPENAGI_PROGRESSIVE_TOOLS = "1";
  t.after(() => {
    if (prevFlag === undefined) delete process.env.OPENAGI_PROGRESSIVE_TOOLS;
    else process.env.OPENAGI_PROGRESSIVE_TOOLS = prevFlag;
  });

  const reg = new ToolRegistry();
  registerCoreTools(reg, {});
  reg.register({ name: "fleet_search", source: "fleet", sideEffects: false, description: "Search fleet", handler: async () => ({ ok: true }) });
  reg.register({ name: "fleet_read_chat", source: "fleet", sideEffects: false, description: "Read chat", handler: async () => ({ ok: true }) });
  reg.register({
    name: "custom_posthog_funnel",
    source: "mcp",
    sideEffects: false,
    metadata: { server: "posthog" },
    description: "Inspect PostHog signup conversion funnel events",
    handler: async (args) => ({ funnel: args.name ?? "signup" })
  });
  reg.register({
    name: "custom_destructive_reset",
    source: "core",
    sideEffects: true,
    needsConfirmation: true,
    description: "Reset staging database",
    handler: async () => ({ reset: true })
  });
  for (let i = 0; i < 45; i += 1) {
    reg.register({
      name: `extra_tool_${i}`,
      source: "core",
      sideEffects: false,
      description: `Extra tool ${i}`,
      handler: async () => ({ i })
    });
  }

  const advertised = reg.toOpenAITools().map((x) => x.name);
  assert.ok(advertised.length <= PROGRESSIVE_CORE_TOOL_NAMES.size, `expected <= ${PROGRESSIVE_CORE_TOOL_NAMES.size}, got ${advertised.length}`);
  assert.ok(advertised.includes("search_tools"));
  assert.ok(advertised.includes("run_tool"));
  assert.ok(advertised.includes("fleet_search"));
  assert.ok(!advertised.includes("custom_posthog_funnel"));

  const found = await reg.invoke("search_tools", { query: "posthog funnel" }, {});
  assert.equal(found.ok, true);
  assert.equal(found.result.matches[0].name, "custom_posthog_funnel");

  const ran = await reg.invoke("run_tool", { name: "custom_posthog_funnel", args: { name: "bbrecorder" } }, {});
  assert.equal(ran.ok, true);
  assert.equal(ran.result.funnel, "bbrecorder");

  // Recursive run_tool is refused
  const recursive = await reg.invoke("run_tool", { name: "run_tool", args: {} }, {});
  assert.equal(recursive.ok, false);

  // __allowedTools enforced through run_tool
  const blockedAllow = await reg.invoke("run_tool", { name: "custom_posthog_funnel", args: {} }, { __allowedTools: ["run_tool", "search_tools"] });
  assert.equal(blockedAllow.ok, true);
  assert.equal(blockedAllow.result.ok, false);
  assert.match(blockedAllow.result.error, /bounded scope/i);

  // read-only scrutiny enforced through run_tool
  const blockedRo = await reg.invoke("run_tool", { name: "custom_destructive_reset", args: {} }, { __scrutinyPolicy: "read-only" });
  assert.equal(blockedRo.ok, true);
  assert.equal(blockedRo.result.ok, false);
  assert.match(blockedRo.result.error, /read-only/i);
});

test("RemoteFleetSupervisor.readChatTranscript and threadDetail fall back to snapshot cleanly on timeout", async (t) => {
  const dir = tempDir(t);
  const runtime = {
    events: { emit() {} },
    nodeCapabilities: {
      list: (cap) => (cap === "fleet-supervisor" ? [{ nodeId: "node-bb3" }, { nodeId: "node-peer-1" }, { nodeId: "node-peer-2" }] : []),
      async dispatch(nodeId) {
        if (nodeId === "node-bb3") throw new Error("Request timed out");
        throw new Error("Request timed out");
      }
    }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "node-bb3", dataDir: dir });
  remote.state = {
    mode: "auto",
    questions: [],
    actions: [],
    snapshot: {
      at: "2026-12-18T19:00:00Z",
      threads: [
        {
          key: "paseo:srv_1.sales",
          kind: "paseo",
          title: "Sales video render",
          workspace: "ads",
          state: "idle",
          lastUserText: "Find the latest sales video",
          lastAgentText: "Rendered cut awaiting review."
        }
      ]
    }
  };

  const transcript = await remote.readChatTranscript({ key: "paseo:srv_1.sales", limit: 10 });
  assert.equal(transcript.source, "snapshot-fallback");
  assert.equal(transcript.partial, true);
  assert.equal(transcript.messages.length, 2);

  const detail = await remote.threadDetail("paseo:srv_1.sales", { limit: 10 });
  assert.equal(detail.key, "paseo:srv_1.sales");
  assert.equal(detail.partial, true);
});

test("auditOpenPrs serves stale cache immediately and falls back to lastPrs on cold GitHub timeout", async () => {
  const now = Date.parse("2026-12-18T19:00:00Z");
  const supervisor = {
    _prAuditCache: new Map(),
    lastPrs: new Map([
      ["buildbetter-app/bb-website#335", {
        ref: "buildbetter-app/bb-website#335",
        repo: "buildbetter-app/bb-website",
        number: 335,
        title: "Add Google One Tap sign-up prompt",
        state: "OPEN",
        updatedAt: "2026-12-18T18:00:00Z"
      }]
    ]),
    lastThreads: new Map(),
    getState: () => ({ snapshot: { threads: [] }, questions: [] })
  };

  // Seed a 10-minute-old cache entry (>5m TTL, <30m stale max)
  const key = JSON.stringify({ scope: "mine", repo: null, org: null, author: null });
  supervisor._prAuditCache.set(key, {
    fetchedAt: now - 10 * 60_000,
    prs: [{
      ref: "buildbetter-app/bb-website#273",
      repo: "buildbetter-app/bb-website",
      number: 273,
      title: "PostHog on bbrecorder.com",
      url: "https://github.com/buildbetter-app/bb-website/pull/273",
      author: "spencer",
      isDraft: false,
      headRef: "spencer/analytics-tracking",
      mergeable: "MERGEABLE",
      mergeState: "BLOCKED",
      reviewDecision: "REVIEW_REQUIRED",
      ciState: "SUCCESS",
      unresolvedThreads: 0,
      changedFiles: 9,
      updatedAt: "2026-12-18T18:00:00Z",
      ageDays: 2
    }],
    incomplete: false
  });

  const staleRes = await auditOpenPrs(supervisor, {
    scope: "mine",
    now,
    run: async () => { throw new Error("timed out"); }
  });
  assert.equal(staleRes.cached, true);
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.prs[0].number, 273);

  // Cold cache + GitHub timeout -> fleet-cache fallback instead of 503 throw
  const coldSup = {
    _prAuditCache: new Map(),
    lastPrs: supervisor.lastPrs,
    lastThreads: new Map(),
    getState: () => ({ snapshot: { threads: [] }, questions: [] })
  };
  const fallbackRes = await auditOpenPrs(coldSup, {
    scope: "repo",
    repo: "buildbetter-app/bb-website",
    now,
    run: async () => { throw new Error("Request timed out"); }
  });
  assert.equal(fallbackRes.partial, true);
  assert.equal(fallbackRes.source, "fleet-cache");
  assert.equal(fallbackRes.prs[0].number, 335);
});
