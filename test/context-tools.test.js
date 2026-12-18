import assert from "node:assert/strict";
import test from "node:test";
import { registerContextTools } from "../src/context-tools.js";

function makeRegistry() {
  const tools = new Map();
  return {
    tools,
    register(def) { tools.set(def.name, def); },
    unregister(name) { tools.delete(name); }
  };
}

test("context_search retrieves bounded evidence without running fleet_scan", async () => {
  const registry = makeRegistry();
  let scanned = 0;
  let received = null;
  const runtime = {
    sessionIndex: { search: async (query, options) => [{ sessionId: "s1", ts: "2026-01-01T00:00:00Z", role: "user", snippet: `${query} conversation` }] },
    fleetSupervisor: {
      searchThreads: async (options) => {
        received = options;
        return { searchTier: "index", results: [{ key: "paseo:srv.a1", title: "Sales video", workspace: "bb-recorder", state: "needs-human", lastActivityAt: "2026-01-02T00:00:00Z", lastAgentText: "No upload receipt" }] };
      },
      tick: async () => { scanned += 1; },
      readChatTranscript: async ({ key, limit }) => ({ key, limit, messages: ["tail"] })
    },
    memory: { retrieve: () => [{ score: 0.9, item: { id: "m1", tier: "medium", content: "Sales video is still unverified." } }] }
  };
  registerContextTools(registry, runtime);

  const result = await registry.tools.get("context_search").handler({ query: "sales video", project: "bb-recorder", limit: 4 }, { sessionId: "chat-1", agentId: "main" });
  assert.equal(result.retrieval.mode, "index");
  assert.equal(result.retrieval.scanned, false);
  assert.equal(result.count, 1, "project filtering keeps only the matching fleet row");
  assert.equal(result.results[0].key, "paseo:srv.a1");
  assert.equal(received.deep, false);
  assert.equal(scanned, 0, "targeted retrieval never starts the full fleet scan");
});

test("context_search isolates scopes, reports source failures, and supports explicit deep retrieval", async () => {
  const registry = makeRegistry();
  let received = null;
  registerContextTools(registry, {
    sessionIndex: { search: async () => { throw new Error("index unavailable"); } },
    fleetSupervisor: {
      searchThreads: async (options) => { received = options; return { searchTier: "deep", deepFallbackUsed: true, results: [{ key: "codex:c1", title: "Result", lastUserText: "found" }] }; }
    },
    memory: { retrieve: () => [] }
  });
  const result = await registry.tools.get("context_search").handler({ query: "result", scope: "fleet", deep: true, limit: 2 });
  assert.equal(received.deep, true);
  assert.equal(result.searchTier, "deep");
  assert.equal(result.retrieval.mode, "deep");
  assert.equal(result.retrieval.scanned, true);
  assert.equal(result.errors, undefined, "unselected sources do not produce errors");
  assert.equal(result.results[0].key, "codex:c1");
});

test("context_read reads only the bounded exact session tail", async () => {
  const registry = makeRegistry();
  let args = null;
  registerContextTools(registry, {
    fleetSupervisor: { readChatTranscript: async (value) => { args = value; return { ok: true }; } }
  });
  await registry.tools.get("context_read").handler({ key: "paseo:srv.agent", limit: 99 });
  assert.deepEqual(args, { key: "paseo:srv.agent", limit: 30 });
});
