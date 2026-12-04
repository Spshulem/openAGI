import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { FleetSessionIndex, auditSessionRecord, extractTranscriptMessages } from "../src/fleet/session-index.js";
import { createFleetRoute } from "../src/fleet/routes.js";

test("auditSessionRecord builds structured job/goal/taskTypes/outcome/deliverables and redacts secrets", () => {
  const rec = auditSessionRecord({
    key: "paseo:srv_1.agent_42",
    kind: "paseo",
    id: "agent_42",
    title: "Fix mobile OAuth callback regression",
    repo: "Spshulem/openAGI",
    workspace: "openAGI",
    branch: "fix/mobile-oauth-callback",
    pr: { ref: "Spshulem/openAGI#446", title: "Fix mobile OAuth callback", state: "MERGED" },
    state: "done",
    live: false,
    archived: true,
    lastActivityAt: "2026-12-04T12:00:00.000Z",
    lastOwnerText: "Investigate why iOS OAuth callback drops tokens; token sk-1234567890abcdefghijklmnop123456 must never leak",
    lastAgentText: "Fixed callback URL parsing, added unit tests, merged Spshulem/openAGI#446 for v0.0.99"
  });

  assert.equal(rec.key, "paseo:srv_1.agent_42");
  assert.match(rec.jobToBeDone, /iOS OAuth callback/i);
  assert.doesNotMatch(rec.jobToBeDone, /sk-1234567890/);
  assert.doesNotMatch(rec.description, /sk-1234567890/);
  assert.ok(rec.taskTypes.includes("bugfix"));
  assert.ok(rec.taskTypes.includes("test") || rec.taskTypes.includes("release"));
  assert.equal(rec.status, "archived");
  assert.match(rec.outcome, /Merged Spshulem\/openAGI#446/);
  assert.ok(rec.deliverables.some((d) => d.includes("Spshulem/openAGI#446")));
  assert.ok(rec.deliverables.some((d) => d.includes("Branch fix/mobile-oauth-callback")));
  assert.ok(rec.deliverables.some((d) => d.includes("Release v0.0.99")));
});

test("FleetSessionIndex supports incremental FTS5 + semantic hybrid search without re-embedding unchanged sessions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-index-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let embedCalls = 0;
  // Deterministic semantic embedder that maps conceptual synonyms onto matching unit vectors
  // even when zero lexical tokens overlap.
  const semanticEmbedder = {
    name: "test-semantic",
    dim: 4,
    async embed(text) {
      return (await this.embedMany([text]))[0];
    },
    async embedMany(texts) {
      embedCalls += texts.length;
      return texts.map((text) => {
        const lower = String(text).toLowerCase();
        if (/billing|invoice|stripe|charge|payment/.test(lower)) return [1, 0, 0, 0];
        if (/voice|audio|microphone|realtime|speech/.test(lower)) return [0, 1, 0, 0];
        if (/k8s|eks|cluster|terraform|infra/.test(lower)) return [0, 0, 1, 0];
        return [0, 0, 0, 1];
      });
    }
  };

  const index = new FleetSessionIndex({ dir, embedder: semanticEmbedder });
  t.after(() => index.close());

  const threads = [
    {
      key: "paseo:s1.a1",
      kind: "paseo",
      title: "Stripe invoice retry handler",
      repo: "acme/app",
      branch: "fix/stripe-retry",
      pr: { ref: "acme/app#701", title: "Retry failed Stripe invoices" },
      state: "running",
      live: true,
      lastActivityAt: "2026-12-04T15:00:00.000Z",
      lastAgentText: "Added exponential backoff for failed Stripe webhook charges"
    },
    {
      key: "paseo:s1.a2",
      kind: "paseo",
      title: "Realtime microphone relay",
      repo: "acme/openagi",
      branch: "feat/hub-voice",
      pr: { ref: "acme/openagi#452", title: "Share hub voice toggle" },
      state: "idle",
      live: false,
      archived: false,
      lastActivityAt: "2026-12-04T16:00:00.000Z",
      lastAgentText: "Shared audio relay across paired Macs and phones"
    },
    {
      key: "paseo:s1.a3",
      kind: "paseo",
      title: "Legacy EKS cluster audit",
      repo: "acme/infra",
      state: "archived",
      archived: true,
      lastActivityAt: "2026-11-01T10:00:00.000Z",
      lastAgentText: "Audited terraform permissions"
    }
  ];

  const first = await index.indexThreads(threads, { embedBudget: 20 });
  assert.equal(first.scanned, 3);
  assert.equal(first.updated, 3);
  assert.equal(first.embedded, 3);
  const callsAfterFirst = embedCalls;

  // Second pass with identical threads skips all DB updates and embedding calls.
  const second = await index.indexThreads(threads, { embedBudget: 20 });
  assert.equal(second.updated, 0);
  assert.equal(second.embedded, 0);
  assert.equal(embedCalls, callsAfterFirst);

  // Pure conceptual semantic query ("payment" has zero lexical overlap with "Stripe invoice retry handler"
  // except via our semantic embedder vector!).
  const semRes = await index.searchHybrid("customer billing payment", { limit: 5 });
  assert.equal(semRes.results[0]?.key, "paseo:s1.a1");
  assert.ok(semRes.results[0].matchSignals.includes("semantic"));
  assert.equal(semRes.results[0].audit.status, "running");
  assert.ok(semRes.results[0].audit.deliverables.some((d) => d.includes("acme/app#701")));

  // Exact PR query hits high confidence immediately.
  const prRes = await index.searchHybrid("acme/openagi#452", { limit: 5 });
  assert.equal(prRes.confident, true);
  assert.equal(prRes.results[0]?.key, "paseo:s1.a2");
  assert.ok(prRes.results[0].matchSignals.includes("exact_pr"));

  // includeArchived: false hides archived sessions.
  const activeOnly = await index.searchHybrid("terraform cluster", { limit: 5, includeArchived: false });
  assert.equal(activeOnly.results.some((r) => r.key === "paseo:s1.a3"), false);
  const withArchived = await index.searchHybrid("terraform cluster", { limit: 5, includeArchived: true });
  assert.equal(withArchived.results[0]?.key, "paseo:s1.a3");
});

test("refreshLocalTranscripts indexes Codex + Claude JSONL with mtime caching and preserves existing metadata", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-transcript-cache-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-fake-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  const claudeDir = path.join(home, ".claude", "projects", "-tmp-repo");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  const codexId = "11111111-2222-3333-4444-555555555555";
  const claudeId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const codexFile = path.join(codexDir, `rollout-2026-12-04-${codexId}.jsonl`);
  const claudeFile = path.join(claudeDir, `${claudeId}.jsonl`);

  fs.writeFileSync(codexFile, [
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix nebula_quantum_cache eviction bug" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Patched LRU eviction in nebula_quantum_cache and opened org/repo#909" }] } })
  ].join("\n") + "\n");
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ type: "user", message: { content: "Investigate zephyr_oauth_pkce mobile sign-in loop" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Fixed PKCE verifier reuse on retry." }] } })
  ].join("\n") + "\n");

  const msgs = extractTranscriptMessages(fs.readFileSync(codexFile, "utf8"));
  assert.equal(msgs.length, 2);

  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());

  // Pre-seed a linked Paseo entry with rich branch metadata to ensure transcript refresh preserves it.
  await index.indexThreads([{
    key: "paseo:srv.agent1",
    kind: "paseo",
    id: "agent1",
    title: "Nebula Cache Investigation",
    branch: "fix/nebula-cache",
    repo: "org/repo",
    state: "idle"
  }]);

  const paseoByNativeId = new Map([[codexId, {
    id: "agent1", serverId: "srv", title: "Nebula Cache Investigation", provider: "codex", status: "idle", archived: false
  }]]);

  const scan1 = await index.refreshLocalTranscripts({ homeDir: home, paseoByNativeId, force: true });
  assert.equal(scan1.scanned, 2);
  assert.equal(scan1.updated, 2);
  assert.equal(scan1.skippedCached, 0);

  const stored = await index.getSession("paseo:srv.agent1");
  assert.equal(stored.branch, "fix/nebula-cache", "rich branch metadata must be preserved across transcript refresh");
  assert.ok(stored.prRefs.includes("org/repo#909"));

  // Second forced scan skips both unchanged files via (mtimeMs, size) cache.
  const scan2 = await index.refreshLocalTranscripts({ homeDir: home, paseoByNativeId, force: true });
  assert.equal(scan2.updated, 0);
  assert.equal(scan2.skippedCached, 2);

  // Both sessions are immediately searchable via FTS5 hybrid index.
  const hit1 = await index.searchHybrid("nebula_quantum_cache", { limit: 5 });
  assert.equal(hit1.results[0]?.key, "paseo:srv.agent1");
  const hit2 = await index.searchHybrid("zephyr_oauth_pkce", { limit: 5 });
  assert.equal(hit2.results[0]?.key, `claude:${claudeId}`);
});

test("FleetSupervisor.searchThreads uses fast Tier 1 index first, falls back to Tier 2 deep transcript search, and caches results for next Tier 1 hit", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-search-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const deepId = "99999999-8888-7777-6666-555555555555";
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-12-04-${deepId}.jsonl`),
    [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Diagnose hyperion_canary_rollback timeout" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Resolved hyperion_canary_rollback helm hook timeout and pushed acme/ops#512" } })
    ].join("\n") + "\n"
  );

  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());

  supervisor.recordDiscoveredThread({
    key: "paseo:srv.fast1",
    kind: "paseo",
    id: "fast1",
    title: "Shared Hub Voice Toggle PR #452",
    repo: "Spshulem/openAGI",
    branch: "antigravity/shared-hub-voice-toggle",
    pr: { ref: "Spshulem/openAGI#452", title: "Share hub voice toggle across paired devices" },
    state: "running",
    live: true,
    lastActivityAt: "2026-12-04T17:20:00.000Z",
    lastAgentText: "Implemented GET /voice/status and POST /voice/toggle"
  });

  // 1. Tier 1 fast path hits indexed session without triggering Tier 2 deep fallback.
  const tier1 = await supervisor.searchThreads({ query: "Shared Hub Voice Toggle", homeDir: home, includeDisk: true, includeRemotePaseoHosts: false });
  assert.equal(tier1.searchTier, "index");
  assert.equal(tier1.deepFallbackUsed, false);
  assert.equal(tier1.results[0]?.key, "paseo:srv.fast1");
  assert.ok(tier1.results[0]?.audit?.deliverables?.some((d) => d.includes("Spshulem/openAGI#452")));

  // 2. Query buried ONLY in a local transcript misses Tier 1 -> automatically runs Tier 2 deep fallback!
  const tier2 = await supervisor.searchThreads({ query: "hyperion_canary_rollback", homeDir: home, includeDisk: true, includeRemotePaseoHosts: false });
  assert.equal(tier2.searchTier, "deep");
  assert.equal(tier2.deepFallbackUsed, true);
  assert.equal(tier2.results[0]?.key, `codex:${deepId}`);

  // 3. Subsequent search for the exact same deep phrase now hits Tier 1 immediately (cached in SQLite FTS5 index)!
  const cachedHit = await supervisor.searchThreads({ query: "hyperion_canary_rollback", homeDir: home, includeDisk: true, includeRemotePaseoHosts: false });
  assert.equal(cachedHit.searchTier, "index");
  assert.equal(cachedHit.deepFallbackUsed, false);
  assert.equal(cachedHit.results[0]?.key, `codex:${deepId}`);

  // 4. Explicit deep: true always runs Tier 2.
  const forcedDeep = await supervisor.searchThreads({ query: "Shared Hub Voice Toggle", deep: true, homeDir: home, includeDisk: true, includeRemotePaseoHosts: false });
  assert.equal(forcedDeep.searchTier, "deep");
  assert.equal(forcedDeep.deepFallbackUsed, true);

  // 5. HTTP routes: GET /fleet/api/search/index and POST /fleet/api/search/reindex work cleanly.
  const handleRoute = createFleetRoute({ supervisor });
  const statsResp = await handleRoute("GET", "/fleet/api/search/index", new URL("http://localhost/fleet/api/search/index"), async () => ({}));
  assert.equal(statsResp.status, 200);
  assert.ok(statsResp.body.total >= 2);
  const reindexResp = await handleRoute("POST", "/fleet/api/search/reindex", new URL("http://localhost/fleet/api/search/reindex"), async () => ({}));
  assert.equal(reindexResp.status, 200);
  assert.equal(reindexResp.body.ok, true);
});
